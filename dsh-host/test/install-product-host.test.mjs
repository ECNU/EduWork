import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import test from 'node:test'
import { installProductHost } from '../install-product-host.mjs'
import { rebuiltDshPeers, rebuiltDshPeerRange, isDsh040PublicInput, isDsh040NpmDesktop,
  isDsh030NpmDesktop, qualifiedDesktopBaseline, editionPluginPeers, mediaEnvironmentRelativePath } from '../dsh-compatibility.mjs'
import lock from '../../third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json' with { type: 'json' }
import { finalizeDesktopPlugins } from '../../scripts/dsh030/desktop-payload.mjs'

const pkg = { name: '@eduwork/dsh-fixture', version: '0.1.0-dev.20270102.1',
  installedFilesSHA256: 'e'.repeat(64), tarballSHA256: 'd'.repeat(64), commit: 'c'.repeat(40),
  npm: { integrity: 'sha512-' + Buffer.alloc(64).toString('base64') },
  publicationStatus: 'published', source: 'npm', manifestSHA256: 'f'.repeat(64) }
const staged = { kind: 'eduwork-web', distribution: 'eduwork', runtimeMode: 'npm', pluginMode: 'npm', published: false,
  dshVersion: lock.packageVersion, dshCommit: lock.commit, packageLockSHA256: lock.runtime.npm.packageLockSHA256,
  pluginInstallLockSHA256: 'a'.repeat(64), externalPackages: [pkg],
  publishedPackageFiles: { [pkg.name]: { 'package.json': pkg.manifestSHA256 } } }
const desktopHost = { upstreamCommit: lock.commit, protocolVersion: 4, files: { 'desktop-host/lib/index.js': 'b'.repeat(64) } }
const preview = { ...staged, desktopHost, version: '0.5.3-dev.20270102.1', sourceAlpha: true, sourceRelease: false,
  automaticUpdates: true, releaseChannel: 'development' }

test('0.4 npm Host requires a qualified public preview, separate from source trials and the 0.3 edition path', () => {
  assert(isDsh040PublicInput(staged))
  assert.equal(qualifiedDesktopBaseline(staged), undefined)
  assert(isDsh040NpmDesktop(preview))
  assert.equal(isDsh030NpmDesktop(preview), false)
  assert.equal(qualifiedDesktopBaseline(preview).commit, lock.commit)
  assert.equal(mediaEnvironmentRelativePath(preview), 'd/node_modules/@eduwork')
  assert.throws(() => editionPluginPeers({ name: '@campus/sample' }, preview))
  for (const change of [
    { dshCommit: 'a'.repeat(40) }, { dshVersion: '0.4.0-rc.3' }, { packageLockSHA256: 'b'.repeat(64) },
    { desktopHost: undefined }, { desktopHost: { ...desktopHost, protocolVersion: 3 } },
    { externalPackages: [{ ...pkg, npm: undefined }] },
    { pluginInstallLockSHA256: undefined }, { publishedPackageFiles: {} }, { externalPackages: [] },
    { externalPackages: [{ ...pkg, manifestSHA256: 'e'.repeat(64) }] },
    { externalPackages: [{ ...pkg, source: 'development' }] },
    { externalPackages: [{ ...pkg, version: '^0.1.0' }] },
    { distribution: 'eduwork-dsh040-dev' }, { distribution: 'campus', editionCommit: 'b'.repeat(40) },
    { editionCommit: 'e'.repeat(40) }, { developmentOnly: true }, { pluginMode: 'source' }, { runtimeMode: 'source' },
    { published: true }, { automaticUpdates: false }, { version: '0.5.3' }, { version: '0.5.3-rc.1' },
    { releaseChannel: 'stable' }, { sourceRelease: true }, { sourceAlpha: false },
  ]) assert.equal(qualifiedDesktopBaseline({ ...preview, ...change }), undefined, JSON.stringify(change))
})

test('0.4 release preparation refuses incomplete inputs before writing to the product', async t => {
  const product = await mkdtemp(join(tmpdir(), 'eduwork-preview-040-'))
  t.after(() => rm(product, { recursive: true, force: true }))
  const assembly = JSON.stringify({ ...staged, desktopHost })
  await writeFile(join(product, 'assembly.json'), assembly)
  const script = resolve(import.meta.dirname, '../../scripts/prepare-pinned-dsh-product.mjs')
  const runtimeLock = resolve(import.meta.dirname, '../../third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json')
  for (const [args, expected] of [
    [['--version', '0.5.3'], /locked public 0.4 dev/],
    [['--version', preview.version, '--edition', product], /locked public 0.4 dev/],
    [['--version', preview.version], /requires remote access/],
  ]) {
    const result = spawnSync(process.execPath, [script, '--product', product, '--runtime-lock', runtimeLock, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.error?.message)
    assert.match(result.stderr, expected)
    assert.equal(await readFile(join(product, 'assembly.json'), 'utf8'), assembly)
    assert.deepEqual(await readdir(product), ['assembly.json'])
  }
})

test('0.4 finalized desktop starts from the retained receipts but cannot replace the unpruned Host input', async t => {
  const product = await mkdtemp(join(tmpdir(), 'eduwork-host-summary-'))
  t.after(() => rm(product, { recursive: true, force: true }))
  const dir = join(product, 'd/node_modules', pkg.name)
  await mkdir(dir, { recursive: true })
  const bytes = JSON.stringify({ name: pkg.name, version: pkg.version })
  await writeFile(join(dir, 'package.json'), bytes)
  const entry = { ...pkg, manifestSHA256: createHash('sha256').update(bytes).digest('hex') }
  const input = { ...preview, externalPackages: [entry], publishedPackageFiles: { [pkg.name]: { 'package.json': entry.manifestSHA256 } } }
  assert(isDsh040PublicInput(input))
  await finalizeDesktopPlugins(product, input, input.publishedPackageFiles)
  const summary = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  assert.equal(summary.publishedPackageFiles, undefined)
  assert.equal(isDsh040PublicInput(summary), false)
  assert.equal(qualifiedDesktopBaseline(summary).commit, lock.commit)
  for (const change of [
    { desktopHost: undefined }, { desktopHost: { ...summary.desktopHost, upstreamCommit: 'a'.repeat(40) } },
    { publishedPackageFiles: {} }, { externalPackages: [{ ...entry, installedFilesSHA256: undefined }] },
    { externalPackages: [{ ...entry, npm: {} }] }, { pluginInstallLockSHA256: undefined },
  ]) assert.equal(qualifiedDesktopBaseline({ ...summary, ...change }), undefined)
})

test('0.4 Host installation rejects trial inputs and a stale plugin lock before copying any code', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-host-040-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const product = join(root, 'product'), adapter = join(root, 'adapter')
  await mkdir(join(product, 'd'), { recursive: true })
  await mkdir(adapter)
  await writeFile(join(adapter, 'receipt.json'), JSON.stringify({ upstreamVersion: staged.dshVersion, upstreamCommit: staged.dshCommit }))
  await writeFile(join(product, 'd/.eduwork-plugin-install-lock.json'), '{}')
  const install = async identity => {
    await writeFile(join(product, 'assembly.json'), JSON.stringify(identity))
    return installProductHost({ product, adapter })
  }
  await assert.rejects(install({ ...staged, developmentOnly: true }), /locked 0.4 npm inputs/)
  await assert.rejects(install(staged), /plugin installation lock/)
  const installLocked = async dependencies => {
    const bytes = JSON.stringify({ packages: { '': { dependencies } } })
    await writeFile(join(product, 'd/.eduwork-plugin-install-lock.json'), bytes)
    return install({ ...staged, pluginInstallLockSHA256: createHash('sha256').update(bytes).digest('hex') })
  }
  for (const deps of [{}, { [pkg.name]: '0.0.1' }, { [pkg.name]: pkg.version, '@eduwork/dsh-extra': '0.2.0' }]) {
    await assert.rejects(installLocked(deps), /lock and external packages differ/)
  }
  // Only the exact inventory reaches the next check, the Runtime receipt.
  await assert.rejects(installLocked({ [pkg.name]: pkg.version, debug: '4.4.3' }), /\.chatecnu-dsh-runtime\.json/)
  assert.deepEqual(await readdir(join(product, 'd')), ['.eduwork-plugin-install-lock.json'])
})

for (const dshVersion of ['0.1.5-rc.1', '0.2.0-rc.2']) test(`desktop preparation and Host installation agree on ${dshVersion} peers without relaxing code checks`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-host-projection-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const product = join(root, 'product'), adapter = join(root, 'adapter')
  const identity = { dshVersion, dshCommit: 'fixture-upstream' }
  await mkdir(product); await mkdir(join(adapter, 'desktop-host/lib'), { recursive: true })
  await writeFile(join(product, 'assembly.json'), JSON.stringify(identity))
  const hostCode = 'export const fixture = true\n'
  await writeFile(join(adapter, 'desktop-host/lib/index.js'), hostCode)
  await writeFile(join(adapter, 'receipt.json'), JSON.stringify({ upstreamVersion: identity.dshVersion,
    upstreamCommit: identity.dshCommit, protocolVersion: 3,
    outputs: { 'desktop-host/lib/index.js': createHash('sha256').update(hostCode).digest('hex') } }))
  // Emulate the manifest emitted by prepare-desktop-product.ps1, which runs first.
  const source = resolve(import.meta.dirname, '../../dsh-plugins/credentials-native')
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  manifest.peerDependencies = rebuiltDshPeers(manifest, identity.dshVersion)
  const plugin = join(product, 'd/node_modules', manifest.name)
  await mkdir(plugin, { recursive: true })
  await writeFile(join(plugin, 'package.json'), JSON.stringify(manifest, null, 2).replaceAll('\n', '\r\n') + '\r\n')
  await installProductHost({ product, adapter })
  await installProductHost({ product, adapter })
  const installed = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'))
  assert.equal(installed.peerDependencies['@deepseek-ai/dsh-credentials'], dshVersion.startsWith('0.2.') ? rebuiltDshPeerRange : dshVersion)
  assert.equal(installed.peerDependencies['@deepseek-ai/cordis'], manifest.peerDependencies['@deepseek-ai/cordis'])
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ ...manifest, main: 'lib/other.js' }))
  await assert.rejects(installProductHost({ product, adapter }), /another native adapter.*package\.json/)
  await writeFile(join(plugin, 'package.json'), JSON.stringify(manifest))
  await writeFile(join(plugin, 'lib/index.js'), 'export const altered = true\n')
  await assert.rejects(installProductHost({ product, adapter }), /another native adapter.*lib\/index\.js/)
})
