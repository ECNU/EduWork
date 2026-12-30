import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, mkdir, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { developmentPluginPeers, editionPluginPeers, qualifiedDesktopBaseline, rebuiltDshPeers, isDsh030NpmDesktop } from '../../dsh-host/dsh-compatibility.mjs'
import { verifyWindowsNode, effectiveSourceAlpha, portableMigrationConfiguration } from '../../dsh-electron/scripts/assemble-windows.mjs'
import { pinnedNodeVersion } from '../lib/node-runtime-contract.mjs'
import { fileCardPrimitivesBinding } from '../native-file-reference-ui.mjs'
import { candidate } from './check.mjs'
import { digest } from './product-inputs.mjs'
import { join } from 'node:path'

const lock = JSON.parse(await readFile(join(candidate, 'LOCK.json'), 'utf8'))
const identity = {
  distribution: 'eduwork-rc2-dev', kind: 'eduwork-web', version: '0.0.0-dev.20261215.1',
  runtimeMode: 'npm', pluginMode: 'development', sourceAlpha: true, published: false,
  automaticUpdates: false, developmentOnly: true, dshVersion: lock.packageVersion, dshCommit: lock.commit,
}
const nodeVersion = 'v' + lock.node.version
const host = { nodeVersion, upstreamCommit: lock.commit, upstreamVersion: lock.packageVersion }
const args = { identity, dsh030: true, nodeVersion, receipt: { host }, dataLayout: 'portable' }

test('the isolated Windows desktop does not gain migration or updates with the shared Node pin', async () => {
  assert.equal(qualifiedDesktopBaseline(identity).commit, lock.commit)
  await verifyWindowsNode(args)
  assert.equal(effectiveSourceAlpha(identity), true)
  assert.deepEqual(portableMigrationConfiguration({ identity, dataLayout: 'portable', portableMigration: true }), {})
  for (const change of [
    { dsh030: false }, { dataLayout: 'installed' }, { portableMigration: true },
    { installedUpdateURL: 'https://example.test' }, { updateManifestURL: 'https://example.test' },
    { nodeVersion: 'v0.0.0' }, { receipt: { host: { ...host, nodeVersion: 'v0.0.0' } } },
    { receipt: { host: { ...host, upstreamCommit: '0'.repeat(40) } } },
  ]) await assert.rejects(verifyWindowsNode({ ...args, ...change }))
})

test('normal rc.5 desktop requires a release identity, an ordinary shell and locked npm inputs', async () => {
  const receipt = { host, dshVersion: lock.packageVersion, dshCommit: lock.commit,
    desktopToolsLockSHA256: await digest(join(candidate, 'desktop-probe/package-lock.json')) }
  const staged = { distribution: 'eduwork', kind: 'eduwork-web', pluginMode: 'npm', runtimeMode: 'npm',
    dshVersion: lock.packageVersion, dshCommit: lock.commit, published: false,
    pluginInstallLockSHA256: 'a'.repeat(64), externalPackages: [{ source: 'npm' }] }
  const verify = (identity, shell = receipt) => verifyWindowsNode({ identity, receipt: shell, nodeVersion })
  await assert.rejects(verify(staged))
  for (const stable of [true, false]) {
    const release = { ...staged, version: stable ? '0.5.0' : '0.5.0-dev.20261221.1', automaticUpdates: true,
      sourceAlpha: !stable, sourceRelease: stable, releaseChannel: stable ? 'stable' : 'development' }
    assert.equal(qualifiedDesktopBaseline(release).commit, lock.commit)
    assert.equal(isDsh030NpmDesktop(release), true)
    await verify(release)
    const edition = { ...release, distribution: 'demo-campus', editionCommit: 'e'.repeat(40) }
    assert.equal(isDsh030NpmDesktop(edition), true)
    assert.equal(qualifiedDesktopBaseline(edition)?.commit, lock.commit)
    await verify(edition)
    assert.deepEqual(portableMigrationConfiguration({ identity: edition, dataLayout: 'portable' }), {})
    for (const delta of [
      { editionCommit: undefined }, { editionCommit: 'invalid' }, { distribution: '../other' },
      { distribution: 'eduwork' }, { distribution: identity.distribution }, { developmentOnly: true }, { runtimeMode: 'source' },
      { pluginMode: 'development' }, { externalPackages: [{ source: 'development' }] },
      { pluginInstallLockSHA256: undefined }, { automaticUpdates: false }, { sourceRelease: !stable },
      { dshCommit: 'a'.repeat(40) },
    ]) {
      const invalid = { ...edition, ...delta }
      assert.equal(qualifiedDesktopBaseline(invalid), undefined)
      await assert.rejects(verify(invalid))
    }
    for (const delta of [{ developmentOnly: true }, { distribution: identity.distribution }, { pluginMode: 'development' },
      { dshCommit: 'b'.repeat(40) }, { sourceAlpha: stable }, { automaticUpdates: false },
      { pluginInstallLockSHA256: undefined }, { externalPackages: [{ source: 'development' }] }]) {
      assert.equal(qualifiedDesktopBaseline({ ...release, ...delta }), undefined)
      await assert.rejects(verify({ ...release, ...delta }))
    }
    for (const delta of [{ developmentOnly: true }, { desktopToolsLockSHA256: 'b'.repeat(64) },
      { host: { ...host, upstreamCommit: 'b'.repeat(40) } }]) await assert.rejects(verify(release, { ...receipt, ...delta }))
  }
})

test('edition peers use the exact npm baseline and leave published and non-DSH peers alone', () => {
  const staged = { distribution: 'eduwork', kind: 'eduwork-web', pluginMode: 'npm', runtimeMode: 'npm',
    dshVersion: lock.packageVersion, dshCommit: lock.commit, published: false,
    pluginInstallLockSHA256: 'a'.repeat(64), externalPackages: [{ name: '@eduwork/example', source: 'npm' }] }
  const plugin = { name: '@demo-campus/example', peerDependencies: {
    '@deepseek-ai/dsh': 'old', '@deepseek-ai/dsh-tools': 'old', '@deepseek-ai/cordis': 'old',
    '@deepseek-ai/schemastery': 'old', react: '^18',
  } }
  const original = structuredClone(plugin)
  assert.deepEqual(editionPluginPeers(plugin, staged), {
    '@deepseek-ai/dsh': lock.packageVersion, '@deepseek-ai/dsh-tools': lock.packageVersion,
    '@deepseek-ai/cordis': '4.2.1', '@deepseek-ai/schemastery': '3.20.1', react: '^18',
  })
  assert.deepEqual(plugin, original)
  assert.throws(() => editionPluginPeers(plugin, identity))
  assert.throws(() => editionPluginPeers(plugin, { ...staged, dshCommit: 'a'.repeat(40) }))
  for (const name of ['@deepseek-ai/dsh-tools', '@eduwork/example', 'other', '@demo-campus/..']) {
    assert.throws(() => editionPluginPeers({ ...plugin, name }, staged))
  }
})

test('development identity requires all opt-ins and the exact released upstream revision', async () => {
  for (const change of [
    { distribution: 'eduwork' }, { distribution: 'eduwork-rc3-dev' }, { kind: 'other' }, { version: '1.0.0' }, { published: true },
    { automaticUpdates: true }, { sourceAlpha: false }, { developmentOnly: false },
    { pluginMode: 'npm' }, { runtimeMode: 'source' }, { dshVersion: '0.3.0-rc.1' }, { dshVersion: '0.3.0-rc.2' }, { dshVersion: '0.3.0-rc.3' }, { dshCommit: 'f'.repeat(40) },
  ]) {
    const invalid = { ...identity, ...change }
    assert.equal(qualifiedDesktopBaseline(invalid), undefined)
    await assert.rejects(verifyWindowsNode({ ...args, identity: invalid }))
  }
})

test('default Node and plugin checks stay strict', async () => {
  const normal = { identity: {}, nodeVersion: pinnedNodeVersion, receipt: { host: { nodeVersion: pinnedNodeVersion } } }
  await verifyWindowsNode(normal)
  await assert.rejects(verifyWindowsNode({ ...normal, nodeVersion: 'v0.0.0' }))
  const name = '@deepseek-ai/dsh-api-remotes'
  const plugin = { name: '@eduwork/desktop-services', peerDependencies: { [name]: '0.1.0', react: '^18' } }
  assert.deepEqual(developmentPluginPeers(plugin, identity), { [name]: lock.packageVersion, react: '^18' })
  assert.throws(() => rebuiltDshPeers(plugin, lock.packageVersion))
  assert.throws(() => developmentPluginPeers({ ...plugin, name }, identity))
  assert.throws(() => developmentPluginPeers(plugin, { ...identity, published: true }))
  assert.equal(plugin.peerDependencies[name], '0.1.0')
})

test('file cards resolve the exact primitives import on both browser clients', () => {
  const legacy = 'let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");'
  const candidate = 'let _deepseek_ai_dsh_client_ui_primitives_client = require2("@deepseek-ai/dsh-client-ui-primitives/client");'
  assert.equal(fileCardPrimitivesBinding(legacy), '_deepseek_ai_dsh_client_ui_primitives')
  assert.equal(fileCardPrimitivesBinding(candidate), '_deepseek_ai_dsh_client_ui_primitives_client')
  for (const bad of ['', legacy + candidate, candidate.replace('/client"', '"'), candidate.replace('_primitives_client', '_renamed')]) {
    assert.throws(() => fileCardPrimitivesBinding(bad), /primitives import changed/)
  }
})

test('Windows node.cmd wrapper forwards Electron Node mode across spaced install paths', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork node bin '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const binDir = join(root, 'resources', 'runtime', 'bin')
  await mkdir(binDir, { recursive: true })
  const shim = join(binDir, 'node.cmd')
  await copyFile(join(candidate, '../../../dsh-electron/scripts/node-bin/node.cmd'), shim)
  await copyFile(process.execPath, join(root, 'EduWork-Electron.exe'))
  const probe = 'process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE, args: process.argv.slice(1) }))'
  for (const [label, extraEnv] of [
    ['explicit DSH_DESKTOP_NODE_EXECUTABLE', { DSH_DESKTOP_NODE_EXECUTABLE: join(root, 'EduWork-Electron.exe') }],
    ['relative fallback without DSH_DESKTOP_NODE_EXECUTABLE', { DSH_DESKTOP_NODE_EXECUTABLE: undefined }],
  ]) {
    const env = { ...process.env, ...extraEnv }
    if (extraEnv.DSH_DESKTOP_NODE_EXECUTABLE === undefined) delete env.DSH_DESKTOP_NODE_EXECUTABLE
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'call', shim, '-e', probe, 'hello world'], {
      encoding: 'utf8',
      windowsHide: true,
      env,
    })
    assert.equal(result.status, 0, `${label}: ${result.stderr}`)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.runAsNode, '1', label)
    assert.deepEqual(parsed.args, ['hello world'], label)
  }
})
