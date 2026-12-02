import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { auditDistribution, sourceFileSet } from '../scripts/audit-eduwork-distribution.mjs'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, 'fixtures', 'audit-stack-probe.mjs')

// A generated tree large enough to overflow the old spread aggregate, written
// in one directory so the per-file cost stays the only cost. Opt in because a
// faithful reproduction needs well over a hundred thousand files.
const stress = process.env.EDUWORK_AUDIT_STRESS === '1' ? test : test.skip

async function bundle(root, directories, filesPerDirectory) {
  let count = 0
  for (let directory = 0; directory < directories; directory += 1) {
    const target = join(root, 'vendor-big', `package-${directory}`)
    await mkdir(target, { recursive: true })
    for (let file = 0; file < filesPerDirectory; file += 1) {
      await writeFile(join(target, `entry-${file}.txt`), 'synthetic\n')
      count += 1
    }
  }
  return count
}

// The stack limit is where the old aggregate blew up, not the reported size.
test('source audit survives an aggregate past the argument limit', async () => {
  const { stdout } = await run(process.execPath, ['--stack-size=100', probe, '7000'], { timeout: 120000 })
  const result = JSON.parse(stdout)
  assert.equal(result.spreadFails, true, 'the probe no longer reproduces the over-limit aggregate')
  assert.equal(result.reported, result.files)
  assert.deepEqual(result.errors, [])
})

stress('source audit walks a full-size generated tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-audit-stress-'))
  try {
    const written = await bundle(root, 400, 400)
    const report = auditDistribution({ root })
    assert.equal(report.files, written)
    assert.deepEqual(report.errors, [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('source audit prunes generated directories instead of reporting them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-audit-generated-'))
  try {
    await writeFile(join(root, 'kept.mjs'), 'export const kept = true\n')
    for (const generated of ['node_modules', 'dist', 'logs']) {
      await mkdir(join(root, generated, 'nested'), { recursive: true })
      await writeFile(join(root, generated, 'nested', 'artifact.txt'), 'generated\n')
    }
    const report = auditDistribution({ root })
    assert.equal(report.files, 1)
    assert.deepEqual(report.skipped, ['dist', 'logs', 'node_modules'])
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('source audit still reports a real violation inside a kept directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-audit-violation-'))
  try {
    await mkdir(join(root, 'src'), { recursive: true })
    const privatePath = ['/Users', '/example/private/tree'].join('')
    await writeFile(join(root, 'src', 'leak.mjs'), `export const leak = "${privatePath}"\n`)
    const report = auditDistribution({ root })
    assert.ok(report.errors.some(error => error.includes('developer-specific absolute path')), JSON.stringify(report.errors))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('calendar fixtures and private side-chat bundles do not change the frozen source receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-audit-render-'))
  try {
    await writeFile(join(root, 'entry.mjs'), 'export const kept = true\n')
    const files = sourceFileSet(root)
    await writeFile(join(root, 'source-receipt.json'), JSON.stringify({
      schemaVersion: 1, edition: 'generic', files,
      fileSetSHA256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    }))
    const renderRoot = join(root, 'dsh-plugins', 'calendar', 'test', '.render')
    await mkdir(renderRoot, { recursive: true })
    const sideChatBundle = join(root, 'packages', 'dsh-side-chat', 'lib')
    await mkdir(sideChatBundle, { recursive: true })
    const verymathBundle = join(root, 'packages', 'dsh-verymath', 'lib')
    await mkdir(verymathBundle, { recursive: true })
    for (const runtime of ['runtime-one', 'runtime-two']) {
      await writeFile(join(renderRoot, 'calendar-panel.cjs'), `module.exports = '${runtime}'\n`)
      await writeFile(join(sideChatBundle, 'client.js'), `globalThis.fixture = '${runtime}'\n`)
      await writeFile(join(verymathBundle, 'index.js'), `export const fixture = '${runtime}'\n`)
      assert.deepEqual(sourceFileSet(root), files)
      const report = auditDistribution({ root, verifyReceipt: true })
      assert.deepEqual(report.errors, [])
      assert.ok(report.skipped.includes('dsh-plugins/calendar/test/.render'))
      assert.ok(report.skipped.includes('packages/dsh-side-chat/lib'))
      assert.ok(report.skipped.includes('packages/dsh-verymath/lib'))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('source audit accepts hash-verified VeryMath upstream snapshots and rejects altered or secret-bearing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-audit-verymath-'))
  try {
    const skillDir = join(root, 'packages/dsh-verymath/skills/Example/logs')
    await mkdir(skillDir, { recursive: true })
    const logPath = join(skillDir, 'run.log')
    const docPath = join(root, 'packages/dsh-verymath/skills/Example/SKILL.md')
    const logContent = `upstream fixture ${['/Users', '/upstream-author/example'].join('')}\n`
    const docContent = `Endpoint example: ${['https://chat.', 'ecnu.edu.cn/v1'].join('')}\n`
    await writeFile(logPath, logContent)
    await writeFile(docPath, docContent)
    const entryFor = (path, content) => ({
      path,
      size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })
    await writeFile(join(root, 'packages/dsh-verymath/UPSTREAM.json'), JSON.stringify({
      schemaVersion: 1,
      patches: [],
      sources: [{
        repository: 'VeryMath/Example',
        commit: 'a'.repeat(40),
        files: [entryFor('logs/run.log', logContent), entryFor('SKILL.md', docContent)],
      }],
    }))
    const clean = auditDistribution({ root })
    assert.deepEqual(clean.errors, [])
    assert.ok(!clean.skipped.includes('packages/dsh-verymath/skills/Example/logs'))
    assert.ok(sourceFileSet(root).some(item => item.path === 'packages/dsh-verymath/skills/Example/logs/run.log'))

    // Altering an inventoried file invalidates its hash exemption and triggers the audit rules.
    await writeFile(docPath, docContent + 'tampered\n')
    const tampered = auditDistribution({ root })
    assert.ok(tampered.errors.some(error => error.includes('institution service/distribution endpoint')), JSON.stringify(tampered.errors))

    // Live credentials remain forbidden even inside a hash-matched upstream entry.
    const secretContent = `token = "${['sk-', '1234567890abcdefghijklmnop'].join('')}"\n`
    await writeFile(docPath, secretContent)
    await writeFile(join(root, 'packages/dsh-verymath/UPSTREAM.json'), JSON.stringify({
      schemaVersion: 1,
      patches: [],
      sources: [{
        repository: 'VeryMath/Example',
        commit: 'a'.repeat(40),
        files: [entryFor('logs/run.log', logContent), entryFor('SKILL.md', secretContent)],
      }],
    }))
    const secretReport = auditDistribution({ root })
    assert.ok(secretReport.errors.some(error => error.includes('API credential')), JSON.stringify(secretReport.errors))
  } finally { await rm(root, { recursive: true, force: true }) }
})
