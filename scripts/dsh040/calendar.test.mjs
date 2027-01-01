// The academic bundle owns six entries across three packages. Run each launch
// in its own process so the restart cannot reuse services or in-memory data.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolatedEnvironment } from '../lib/dsh-web-smoke.mjs'
import { bootModule, checkPlugin, json, verifyRuntime } from './check.mjs'

const runtime = process.env.EDUWORK_DSH040_RUNTIME
const options = { skip: !runtime && 'Set EDUWORK_DSH040_RUNTIME to the isolated npm Runtime' }
const bundle = '@eduwork/dsh-academic-calendar'
const sources = {
  '@eduwork/dsh-calendar': 'dsh-plugins/calendar',
  '@eduwork/dsh-calendar-subscriptions': 'dsh-plugins/calendar-subscriptions',
  [bundle]: 'packages/dsh-academic-calendar',
}

test('the calendar bundle loads all six local entries, respects disabling and reads persisted events after restart', options, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-calendar-web-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(root, 'dsh')
  const profile = join(home, 'profiles/web')
  const documents = join(root, 'documents')
  await mkdir(documents)
  const target = resolve(runtime)
  await verifyRuntime(target)
  const boot = await bootModule(target)
  const { PROFILE_TEMPLATES } = await import(pathToFileURL(join(target, 'node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js')))
  boot.initProfile(profile, [...PROFILE_TEMPLATES.web.bundles, bundle])
  const manifest = boot.readProfileManifest('calendar', profile)
  // Keep source siblings together. No dev node_modules or published copies
  // may shadow these plugins. Supply peer dependencies from the chosen Runtime.
  await symlink(join(target, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const [name, relative] of Object.entries(sources)) {
    const source = fileURLToPath(new URL('../../' + relative, import.meta.url))
    const pkg = await checkPlugin(target, source)
    assert.equal(pkg.name, name)
    const directory = join(profile, 'node_modules', name)
    await mkdir(directory, { recursive: true })
    const files = ['package.json', 'lib', 'skills']
    if (name === bundle) files.push('cordis.patch.yml')
    for (const file of files) {
      await cp(join(source, file), join(directory, file), { recursive: true })
    }
    manifest.dependencies[name] = pkg.version
  }
  boot.writeProfileManifest(profile, manifest)
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'ui-cua', config: { enabled: false } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
  ]))
  const script = fileURLToPath(new URL('calendar-profile.mjs', import.meta.url))
  for (const phase of ['create', 'disabled', 'reopen']) {
    const result = spawnSync(process.execPath, [script, target, phase], {
      cwd: root, env: isolatedEnvironment(root, home), encoding: 'utf8', windowsHide: true,
      timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
    })
    if (result.error) throw result.error
    const diagnostics = result.stderr.replace(/token=\S+/gu, 'token=[redacted]').slice(-3000)
    assert.equal(result.status, 0, phase + ': ' + diagnostics)
    const receipt = await json(join(home, phase + '.json'))
    assert.equal(receipt.phase, phase)
    t.diagnostic(JSON.stringify(receipt))
  }
})
