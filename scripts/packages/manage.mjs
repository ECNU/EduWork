import { readFile, mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { candidate, checkPlugin } from '../dsh030/check.mjs'
import { packages, groups, runtimeChecks, selectPackage } from './catalog.mjs'
import { selectChanges } from '../ci-changes.mjs'
import { npm } from './npm.mjs'
import { inspectArchive } from './archive.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const [action, id, argument] = process.argv.slice(2)
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
if (action === 'list') {
  console.log(JSON.stringify(packages, null, 2))
} else if (action === 'changed' || action === 'product-changed') {
  const selection = selectChanges(root, process.env, id)
  const selected = action === 'product-changed' ? selection.build : selection.groups
  const output = action === 'product-changed' ? 'build' : 'groups'
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${output}=${JSON.stringify(selected)}\n`)
  console.log(JSON.stringify(selection, null, 2))
} else if (['install', 'check', 'pack'].includes(action)) {
  const selected = selectPackage(id)
  const cwd = join(root, selectPackage(selected.group).directory)
  if (action === 'install') npm(['ci'], { cwd, stdio: 'inherit' })
  if (action === 'check') {
    const scripts = {
      'dsh-external-agents': ['check'],
      'dsh-decision': ['check'],
      'dsh-auto-approval': ['check'],
      'dsh-calendar': ['test'],
      'dsh-calendar-subscriptions': ['test'],
      'dsh-academic-calendar': ['test'],
      'dsh-annotation': ['check'],
      'dsh-side-chat': ['check'],
      'dsh-message-edit': ['check'],
      'dsh-desktop-pet': ['check'],
      'dsh-literature': ['check'],
      'dsh-oidc': ['check'],
      'dsh-mail': ['check'],
      'dsh-memory': ['build', 'test'],
      'dsh-knowledge-studio': ['typecheck', 'build', 'test', 'audit'],
      'dsh-remote-access': ['check'],
      'dsh-verymath': ['check'],
      'dsh-diagram': ['check'],
      'dsh-webapp-pool': ['check'],
    }
    if (argument && argument !== '--prepare-runtime') throw new Error('Use check <package> [--prepare-runtime]')
    const variable = runtimeChecks.get(selected.group)
    const prepare = argument === '--prepare-runtime' && variable
    const temporary = prepare ? await mkdtemp(join(tmpdir(), 'eduwork-package-')) : undefined
    const env = { ...process.env }
    try {
      if (temporary) {
        const runtime = join(temporary, 'runtime')
        execFileSync(process.execPath, [join(root, 'dsh-desktop/scripts/prepare-dsh-runtime.mjs'),
          '--source', 'npm', '--lock', join(candidate, 'LOCK.json'), '--output', runtime], { stdio: 'inherit' })
        const manifest = await checkPlugin(runtime, cwd)
        console.log('Checked', manifest.name, 'against DSH', JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8')).version)
        env[variable] = runtime
      }
      for (const script of scripts[selected.group]) npm(['run', script], { cwd, env, stdio: 'inherit' })
    } finally {
      if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  if (action === 'pack') {
    const output = resolve(root, argument || `dist/npm-packages/${id}`)
    await mkdir(output, { recursive: true })
    const manifest = JSON.parse(await readFile(join(root, selected.directory, 'package.json'), 'utf8'))
    // Build/check is a separate explicit step. Publication uses these exact, inspected bytes.
    const [packed] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', output], { cwd: join(root, selected.directory) }))
    const bytes = await readFile(join(output, packed.filename))
    const inspected = inspectArchive(bytes, selected, manifest.version)
    const receipt = { schemaVersion: 1, id, name: manifest.name, version: manifest.version, directory: selected.directory, sourceCommit: git(['rev-parse', 'HEAD']), sourceDirty: Boolean(git(['status', '--porcelain', '--untracked-files=normal'])), filename: packed.filename, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), files: inspected.files }
    await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
    console.log(JSON.stringify({ ...receipt, files: receipt.files.length }, null, 2))
  }
} else {
  throw new Error(`Usage: node scripts/packages/manage.mjs list | changed [base] | install|check|pack <${groups.join('|')}|dsh-artifact-services> [output]`)
}
