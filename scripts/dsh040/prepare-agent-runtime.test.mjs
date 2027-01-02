import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { candidate, json, readInputs } from './check.mjs'
import { checkAgentExtras, prepareAgentRuntime } from './prepare-agent-runtime.mjs'

test('agent extras pin original npm tarballs without replacing the Web lock', async () => {
  const rows = await json(join(candidate, 'agent-extras.json'))
  const { packageLock } = await readInputs()
  checkAgentExtras(rows, packageLock)
  for (const changes of [{ name: '../other' }, { version: '0.4.1' }, { integrity: '' }, { resolved: 'file:local.tgz' }]) {
    const invalid = structuredClone(rows)
    Object.assign(invalid[0], changes)
    assert.throws(() => checkAgentExtras(invalid, packageLock))
  }
  packageLock.packages['node_modules/' + rows[1].name] = {}
  assert.throws(() => checkAgentExtras(rows, packageLock), /Refusing to replace/)
})

test('an agent assembly cannot write under the Web Runtime, including through a directory link', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-agent-scope-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const source = await mkdtemp(join(root, 'web-'))
  await symlink(source, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const parent of [source, join(root, 'alias')]) {
    await assert.rejects(prepareAgentRuntime(source, join(parent, 'out')), /outside the Web Runtime/)
  }
})

const runtime = process.env.EDUWORK_DSH040_RUNTIME
test('the agent assembly refuses to overwrite an existing target', { skip: !runtime }, async t => {
  const existing = await mkdtemp(join(tmpdir(), 'eduwork-agent-existing-'))
  t.after(() => rm(existing, { recursive: true, force: true, maxRetries: 5 }))
  const marker = join(existing, 'keep')
  await writeFile(marker, 'keep')
  await assert.rejects(prepareAgentRuntime(resolve(runtime), existing), { code: 'EEXIST' })
  assert.equal(await readFile(marker, 'utf8'), 'keep')
})
