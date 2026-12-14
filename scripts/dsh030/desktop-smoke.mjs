// Exercise the actual shell modules in Electron, without preparing a release
// distribution, attaching an existing profile or enabling an update service.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { prepareNative } from '../../dsh-host/prepare-native.mjs'
import { candidate, verifyRuntime } from './check.mjs'

const keys = ['runtime', 'upstream', 'desktop-tools', 'electron', 'output']
const { values } = parseArgs({ options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) })
for (const key of keys) assert.ok(values[key]?.trim(), 'Missing --' + key)
const root = resolve(values.output), runtime = resolve(values.runtime), tools = resolve(values['desktop-tools'])
const electron = resolve(values.electron), upstream = resolve(values.upstream)
const { dshVersion, dshCommit, packageLockSHA256 } = await verifyRuntime(runtime)
const lock = JSON.parse(await readFile(join(candidate, 'desktop-probe/package-lock.json'), 'utf8'))
const version = lock.packages['node_modules/electron'].version
const repository = fileURLToPath(new URL('../../', import.meta.url))
const host = join(root, 'host'), shell = join(root, 'shell'), profile = join(root, 'home/profiles/desktop')
const modules = join(runtime, 'node_modules'), scope = join(modules, '@deepseek-ai')
const product = join(root, 'product'), d = join(product, 'd'), local = join(d, 'node_modules/@deepseek-ai')
const documents = join(root, 'documents')
const link = (from, to) => symlink(from, to, process.platform === 'win32' ? 'junction' : 'dir')

await mkdir(root)
const receipt = await prepareNative({ upstream, output: host, dsh030: true })
assert.equal(receipt.upstreamCommit, dshCommit)
assert.equal(receipt.upstreamVersion, dshVersion)
execFileSync(process.execPath, [join(repository, 'dsh-electron/scripts/build-shell.mjs'),
  '--pinned-dsh-source', '--dsh030', '--runtime', runtime, '--desktop-tools', tools,
  '--upstream', upstream, '--host', host, '--output', shell], { stdio: 'inherit' })

// Reuse the immutable npm tree as a parent search path. Only the generated
// private Host and the shell's frontend link live in the synthetic product.
await mkdir(local, { recursive: true })
for (const [path, digest] of Object.entries(receipt.outputs)) {
  if (!path.startsWith('desktop-host/')) continue
  const bytes = await readFile(join(host, path))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest)
  const dest = join(local, 'dsh-desktop-host', path.slice('desktop-host/'.length))
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, bytes)
}
await link(modules, join(product, 'node_modules'))
await link(join(scope, 'dsh-web-frontend'), join(local, 'dsh-web-frontend'))
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
await writeFile(join(d, 'package.json'), JSON.stringify({ name: 'eduwork-desktop-probe', private: true,
  version: '0.0.0', dependencies: Object.fromEntries(bundles.map(name => [name, dshVersion])) }))
const { initProfile, readProfileManifest, writeProfileManifest } = await import(pathToFileURL(join(scope, 'dsh-app-boot/lib/index.js')))
await mkdir(documents)
const probeName = 'eduwork-desktop-source-probe'
const probe = join(profile, 'node_modules', probeName)
initProfile(profile, [...bundles, probeName])
await mkdir(probe, { recursive: true })
await copyFile(join(import.meta.dirname, 'desktop-source-probe.mjs'), join(probe, 'index.mjs'))
await writeFile(join(probe, 'package.json'), JSON.stringify({ name: probeName, version: '1.0.0', main: './index.mjs',
  engines: { dsh: dshVersion }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
await writeFile(join(probe, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: probeName, name: probeName }] }]))
const manifest = readProfileManifest('desktop-smoke', profile)
manifest.dependencies[probeName] = '1.0.0'
writeProfileManifest(profile, manifest)
await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
  { id: 'workspace-controller', config: { documentsDirectory: documents } },
  { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
]))

const { build } = createRequire(join(tools, 'package.json'))('esbuild')
await build({
  entryPoints: [join(import.meta.dirname, 'desktop-fixture.mjs')], outfile: join(root, 'main.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'es2024', external: ['electron'],
  nodePaths: [join(tools, 'node_modules'), modules],
  alias: {
    'probe-window': join(shell, 'src/main.ts'),
    'probe-host': join(shell, 'src/eduwork-host-process.mjs'),
    'probe-bridge': join(shell, 'src/native-desktop-bridge.mjs'),
  },
})
await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'eduwork-desktop-smoke', version: '0.0.0', main: 'main.cjs' }))
const system = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'LANG']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]))
const env = { ...system, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  TMP: root, TEMP: root, TMPDIR: root, DSH_HOME: join(root, 'home'), DSH_TELEMETRY_DISABLED: '1',
  DEEPSEEK_BASE_URL: 'http://127.0.0.1:1/v1', NO_PROXY: '127.0.0.1,localhost',
  EDUWORK_PRODUCT_ROOT: product, EDUWORK_PROBE_NODE: process.execPath, EDUWORK_PROBE_ROOT: root,
  EDUWORK_PROBE_ELECTRON: version }

const results = []
for (const phase of ['cold', 'restart']) {
  const child = spawn(electron, ['--user-data-dir=' + join(root, 'browser'), root], {
    cwd: root, env: { ...env, EDUWORK_PROBE_PHASE: phase }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let tail = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { tail = (tail + chunk).slice(-4096) })
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  if (code !== 0) throw new Error(phase + ' Electron failed: ' + tail.replace(/(token=|dsh-desktop-session=)\S+/giu, '$1[redacted]'))
  const result = JSON.parse(await readFile(join(root, phase + '.json'), 'utf8'))
  assert.equal(result.phase, phase)
  assert.equal(result.graceful, true)
  const facts = JSON.parse(await readFile(join(root, phase + '-sources.json'), 'utf8'))
  assert.equal(facts.version, dshVersion)
  assert.ok(facts.pid > 0 && facts.pid !== child.pid)
  assert.equal(facts.node, process.version)
  assert.equal(facts.host, await realpath(join(local, 'dsh-desktop-host/lib/index.js')))
  assert.equal(facts.boot, await realpath(join(scope, 'dsh-app-boot/lib/index.js')))
  assert.equal(facts.profileBoot, await realpath(join(scope, 'dsh/lib/profile-boot.js')))
  assert.deepEqual(facts.bundles, [...bundles, probeName])
  const entries = JSON.parse(await readFile(join(root, phase + '-inventory.json'), 'utf8'))
  for (const name of result.required) {
    const entry = entries.find(row => row.moduleName === name && row.enabled && row.fiberPhase === 'active')
    assert.ok(entry, 'Inactive or missing Desktop package: ' + name)
    const pkg = facts.sources.find(row => row.entryId === entry.entryId && row.name === name)
    assert.equal(pkg?.version, name === probeName ? '1.0.0' : dshVersion, 'Unexpected Desktop version: ' + name)
    assert.equal(pkg.manifest, await realpath(join(name === probeName ? probe : join(modules, name), 'package.json')))
  }
  results.push({ ...result, hostPid: facts.pid, loadedVersion: facts.version, sourceCheck: true })
}
const report = { dshVersion, dshCommit, packageLockSHA256, runtime, host: join(local, 'dsh-desktop-host/lib/index.js'), results }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
