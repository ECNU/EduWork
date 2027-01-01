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
import { writeNativeProfile } from '../../dsh-host/native-profile.mjs'
import { prepareNative } from '../../dsh-host/prepare-native.mjs'
import { candidate as candidate030, verifyRuntime } from './check.mjs'
import { candidate040, verifyDesktopRuntime040 } from '../dsh040/desktop-inputs.mjs'

const keys = ['runtime', 'upstream', 'desktop-tools', 'electron', 'output']
const { values } = parseArgs({ options: {
  ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])), dsh040: { type: 'boolean' },
} })
const candidate = values.dsh040 ? candidate040 : candidate030
for (const key of keys) assert.ok(values[key]?.trim(), 'Missing --' + key)
const root = resolve(values.output), runtime = resolve(values.runtime), tools = resolve(values['desktop-tools'])
const electron = resolve(values.electron), upstream = resolve(values.upstream)
const { dshVersion, dshCommit, packageLockSHA256, compatibilityPatches } = values.dsh040
  ? await verifyDesktopRuntime040(runtime) : await verifyRuntime(runtime, { desktop: true })
const lock = JSON.parse(await readFile(join(candidate, 'desktop-probe/package-lock.json'), 'utf8'))
const version = lock.packages['node_modules/electron'].version
const repository = fileURLToPath(new URL('../../', import.meta.url))
const host = join(root, 'host'), shell = join(root, 'shell'), profile = join(root, 'home/profiles/desktop')
const modules = join(runtime, 'node_modules'), scope = join(modules, '@deepseek-ai')
const product = join(root, 'product'), d = join(product, 'd'), local = join(d, 'node_modules/@deepseek-ai')
const documents = join(root, 'documents')
const link = (from, to) => symlink(from, to, process.platform === 'win32' ? 'junction' : 'dir')

await mkdir(root)
const receipt = await prepareNative({ upstream, output: host, dsh030: !values.dsh040, dsh040: values.dsh040 })
assert.equal(receipt.upstreamCommit, dshCommit)
assert.equal(receipt.upstreamVersion, dshVersion)
execFileSync(process.execPath, [join(repository, 'dsh-electron/scripts/build-shell.mjs'),
  '--pinned-dsh-source', values.dsh040 ? '--dsh040' : '--dsh030', '--runtime', runtime, '--desktop-tools', tools,
  '--upstream', upstream, '--host', host, '--output', shell], { stdio: 'inherit' })

// Reuse the immutable npm tree as a parent search path. The synthetic product
// contains the generated Host, a frontend link and two optional test bundles.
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
const probeName = 'eduwork-desktop-source-probe', optionName = 'eduwork-desktop-option'
const shipped = join(d, 'node_modules')
const { readProfileManifest, writeProfileManifest } = await import(pathToFileURL(join(scope, 'dsh-app-boot/lib/index.js')))
await mkdir(documents)
const database = join(root, 'home', 'memory.sqlite3')
const spec = join(d, 'memory-spec.mjs')
await copyFile(join(repository, 'packages/dsh-memory/src/host/spec.js'), spec)
await writeFile(join(d, 'package.json'), JSON.stringify({ name: 'eduwork-product-runtime', private: true,
  version: '0.0.0', dependencies: { ...Object.fromEntries(bundles.map(name => [name, dshVersion])),
    '@deepseek-ai/dsh-storage-sqlite': dshVersion,
    [probeName]: '1.0.0', [optionName]: '1.0.0' } }))

async function installTestBundle(directory, name, version) {
  await mkdir(directory, { recursive: true })
  if (name === probeName) await copyFile(join(import.meta.dirname, 'desktop-source-probe.mjs'), join(directory, 'index.mjs'))
  else await writeFile(join(directory, 'index.mjs'), 'export function apply() {}')
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, main: './index.mjs',
    engines: { dsh: dshVersion }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  // Keep the in-box and manual patches distinguishable from the executing module.
  const id = version === '2.0.0' ? name + '-v2' : name
  const entry = { id, name, config: { patchVersion: version } }
  await writeFile(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [entry] }]))
}
await installTestBundle(join(shipped, probeName), probeName, '1.0.0')
await installTestBundle(join(shipped, optionName), optionName, '1.0.0')
const manual = join(profile, 'node_modules/.pnpm', probeName + '@2.0.0/node_modules', probeName)
const profileOptions = { profile, home: join(root, 'home'), installation: d,
  bundles: [...bundles, optionName, probeName], optionalBundles: [optionName, probeName],
  patches: [
    { id: 'storage-domain', config: { backend: 'json', routes: { local_memory: 'sqlite' } } },
    { insert: [{ id: 'local-memory-sqlite', name: '@deepseek-ai/dsh-storage-sqlite', config: { path: database } }] },
    { id: 'ui-cua', config: { enabled: false } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
  ] }

await writeFile(join(product, 'assembly.json'), JSON.stringify({
  kind: 'eduwork-web', optionalBundles: profileOptions.optionalBundles,
}))

const { build } = createRequire(join(tools, 'package.json'))('esbuild')
await build({
  entryPoints: [join(import.meta.dirname, 'desktop-fixture.mjs')], outfile: join(root, 'main.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'es2024', external: ['electron'],
  // The fixture runs as CommonJS. The shared texture loader needs its bundle URL for createRequire.
  banner: { js: "const probeModuleURL = require('node:url').pathToFileURL(__filename).href" },
  define: { 'import.meta.url': 'probeModuleURL' },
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
for (const phase of ['cold', 'restart', 'orphan']) {
  if (phase === 'restart') {
    // The user turned off one optional bundle and installed a newer copy
    // of the other. Match pnpm's link layout without touching a real profile.
    const manifest = readProfileManifest('desktop-smoke', profile)
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => name !== optionName)
    manifest.dependencies = { ...manifest.dependencies, [probeName]: '2.0.0' }
    await installTestBundle(manual, probeName, '2.0.0')
    await link(manual, join(profile, 'node_modules', probeName))
    writeProfileManifest(profile, manifest)
    // A second, valid setting detects a silently skipped legacy patch.
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
      { id: 'agent-loop', config: { agents: [{ id: 'legacy' }], maxParallelToolCalls: 3 } },
    ]))
  } else if (phase === 'orphan') {
    // Remove only the install record. An orphaned pnpm link must not supply code.
    const manifest = readProfileManifest('desktop-smoke', profile)
    assert.equal(manifest.dependencies[probeName], '2.0.0')
    delete manifest.dependencies[probeName]
    writeProfileManifest(profile, manifest)
  }
  await writeNativeProfile(profileOptions)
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
  assert.equal(facts.memoryPolicy, phase === 'cold' ? 'written' : 'restored')
  assert.ok(facts.pid > 0 && facts.pid !== child.pid)
  assert.equal(facts.node, process.version)
  assert.equal(facts.host, await realpath(join(local, 'dsh-desktop-host/lib/index.js')))
  assert.equal(facts.boot, await realpath(join(scope, 'dsh-app-boot/lib/index.js')))
  assert.equal(facts.profileBoot, await realpath(join(scope, 'dsh/lib/profile-boot.js')))
  const optional = phase === 'cold' ? [optionName] : []
  assert.deepEqual(facts.bundles, [...bundles, ...optional, probeName, '@eduwork/generated-profile'])
  if (phase !== 'cold') {
    assert.deepEqual(facts.agentLoop, { limit: 3, hasLegacyField: false, runningAgents: 0 })
  }
  const entries = JSON.parse(await readFile(join(root, phase + '-inventory.json'), 'utf8'))
  if (phase === 'orphan') {
    assert.equal(await realpath(join(profile, 'node_modules', probeName)), await realpath(manual))
    assert.equal(readProfileManifest('desktop-smoke', profile).dependencies?.[probeName], undefined)
  }
  const installed = phase === 'restart'
  const probe = installed ? manual : join(shipped, probeName)
  const probeVersion = installed ? '2.0.0' : '1.0.0'
  assert.equal(facts.probe, await realpath(join(probe, 'index.mjs')))
  const expectedId = installed ? probeName + '-v2' : probeName
  assert.equal(facts.patchVersion, probeVersion, 'Bundle and module versions differ')
  assert.deepEqual(facts.reloadedEntries, [expectedId], 'Settings reloaded another bundle')
  assert.equal(entries.find(row => row.moduleName === probeName)?.entryId, 'include:' + expectedId)
  assert.equal(entries.filter(row => row.moduleName === probeName).length, 1)
  assert.equal(entries.filter(row => row.moduleName === optionName).length, optional.length)
  for (const name of [...result.required, ...optional]) {
    const entry = entries.find(row => row.moduleName === name && row.enabled && row.fiberPhase === 'active')
    assert.ok(entry, 'Inactive or missing Desktop package: ' + name)
    const pkg = facts.sources.find(row => row.entryId === entry.entryId && row.name === name)
    const directory = name === probeName ? probe : join(name === optionName ? shipped : modules, name)
    const expectedVersion = name === probeName ? probeVersion : name === optionName ? '1.0.0' : dshVersion
    assert.equal(pkg?.version, expectedVersion, 'Unexpected Desktop version: ' + name)
    assert.equal(pkg.manifest, await realpath(join(directory, 'package.json')))
  }
  results.push({ ...result, probeVersion, patchVersion: facts.patchVersion, reloadedEntries: facts.reloadedEntries,
    optionActive: optional.length > 0, memoryPolicy: facts.memoryPolicy,
    hostPid: facts.pid, agentLoop: facts.agentLoop, loadedVersion: facts.version, sourceCheck: true })
}
// Reopen the file after Host exit. A silent route to the default JSON
// backend could otherwise pass the in-Host checks.
const { memoryDomain } = await import(pathToFileURL(spec))
const { descriptorOf } = await import(pathToFileURL(join(scope, 'dsh-storage-domain/lib/index.js')))
const { SqliteStorageBackend } = await import(pathToFileURL(join(scope, 'dsh-storage-sqlite/lib/index.js')))
const backend = new SqliteStorageBackend({ path: database, journalMode: 'wal' })
try {
  const unit = await backend.kv.open(descriptorOf(memoryDomain))
  try {
    const { tables } = await unit.loadAll()
    assert.equal(tables.session_policies['synthetic-desktop']?.use_memories, false)
  } finally {
    await unit.close()
  }
} finally {
  await backend.close()
}
const report = { dshVersion, dshCommit, packageLockSHA256, compatibilityPatches, sqliteReopened: true, runtime, host: join(local, 'dsh-desktop-host/lib/index.js'), results }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
