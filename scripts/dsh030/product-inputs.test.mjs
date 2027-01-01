import assert from 'node:assert/strict'
import { join } from 'node:path'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { copyPlugins } from './prepare-product.mjs'
import test from 'node:test'
import { candidate } from './check.mjs'
import { developmentIdentity, adaptPrivateManifest, checkExtras, expectedWindowsPlugins, extrasFile, json, pluginNames, productRuntimeManifest } from './product-inputs.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { pinnedDistribution } from '../pinned-distribution.mjs'

const baseline = await json(join(candidate, 'LOCK.json'))
const lock = await json(join(candidate, baseline.runtime.npm.packageLock))
const extras = await json(extrasFile)
const identity = {
  distribution: 'eduwork-rc2-dev', kind: 'eduwork-web', version: '0.4.16-dev.20261216.1',
  dshVersion: baseline.packageVersion, dshCommit: baseline.commit, sourceAlpha: true, developmentOnly: true,
  automaticUpdates: false, published: false, pluginMode: 'development', runtimeMode: 'npm',
}

const desktop = process.env.EDUWORK_DSH030_DESKTOP_RUNTIME
test('the product anchor adds only shipped DSH options alongside product packages', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'eduwork-options-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  const version = baseline.packageVersion
  const option = '@deepseek-ai/dsh-experimental-forge-bundle'
  const install = async (name, fields) => {
    const dir = join(runtime, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version, ...fields }))
    return dir
  }
  const original = { dependencies: { '@deepseek-ai/dsh': version } }
  const anchor = join(runtime, 'package.json')
  await writeFile(anchor, JSON.stringify(original))
  const catalog = await install('@deepseek-ai/dsh-official-bundles', { main: 'index.mjs' })
  await writeFile(join(catalog, 'index.mjs'), `export const OPTIONAL_BUNDLES = ['${option}']`)
  await install('@deepseek-ai/dsh', { dependencies: { [option]: version, unrelated: '1.0.0' } })
  await install('@eduwork/test', { version: '1.2.3' })
  const bundle = { dsh: { bundle: { patch: './cordis.patch.yml' } } }
  await install(option, bundle)
  const build = () => productRuntimeManifest(runtime, ['@eduwork/test'])
  assert.deepEqual((await build()).dependencies, {
    ...original.dependencies, [option]: version, '@eduwork/test': '1.2.3',
  })
  assert.deepEqual(await json(anchor), original)
  await install(option, { ...bundle, version: '0.0.0' })
  await assert.rejects(build, /Unexpected official bundle version/)
  await install(option, {})
  await assert.rejects(build, /Missing official bundle patch/)
})

test('0.3 candidates keep the existing development profile across Runtime upgrades', { skip: !desktop }, async () => {
  const next = await developmentIdentity(desktop, identity.version)
  assert.equal(next.distribution, 'eduwork-rc2-dev')
  assert.equal(next.dshVersion, baseline.packageVersion)
  assert.equal(next.dshCommit, baseline.commit)
})

test('a published assembly cannot bypass file verification by switching to source mode', async t => {
  const product = await mkdtemp(join(tmpdir(), 'eduwork-plugin-receipt-'))
  t.after(() => rm(product, { recursive: true, force: true }))
  const externalPackages = pluginNames.map(name => ({ name, source: 'development' }))
  const check = fields => expectedWindowsPlugins(product, { ...identity, externalPackages, ...fields })
  assert.equal(await check(), undefined)
  await assert.rejects(check({ publishedPackageFiles: {} }))
  await mkdir(join(product, 'd'))
  await writeFile(join(product, 'd', '.eduwork-plugin-install-lock.json'), '{}')
  await assert.rejects(check(), /cannot carry a published plugin lock/)
  externalPackages[0].source = 'npm'
  await assert.rejects(check(), /Missing published plugin receipt/)
  await assert.rejects(check({ publishedPackageFiles: {}, pluginInstallLockSHA256: '0'.repeat(64) }), /Unexpected packaged plugin lock/)
})

test('desktop extras are additive, pinned and include the actual browser provider', () => {
  checkExtras(extras, lock)
  assert.equal(extras.find(row => row.name === '@playwright/mcp').version, '0.0.80')
  assert.equal(extras.find(row => row.name === 'pnpm').version, baseline.pnpmVersion)
  assert.throws(() => checkExtras(extras.filter(row => row.name !== 'pnpm'), lock))
  for (const key of ['version', 'integrity', 'resolved', 'name']) {
    const changed = structuredClone(extras)
    changed[0][key] += 'x'
    assert.throws(() => checkExtras(changed, lock))
  }
  assert.throws(() => checkExtras(extras.slice(1), lock))
  assert.throws(() => checkExtras([...extras, extras[0]], lock))
  assert.throws(() => checkExtras(extras, { packages: { ['node_modules/' + extras[0].name]: {} } }))
})

test('only the two known private clients can replace the retired plugin settings injection', () => {
  const retired = '@deepseek-ai/dsh-client-ui-settings-plugins'
  const input = name => ({ name, peerDependencies: { [retired]: '0.1.2-rc.1' }, dsh: { client: { inject: ['kept', retired] } } })
  for (const name of ['@eduwork/workbench-native', '@chatecnu-work/dsh-client-ui-component-inventory']) {
    const manifest = input(name)
    adaptPrivateManifest(manifest, identity)
    assert(!Object.hasOwn(manifest.peerDependencies, retired))
    assert.equal(manifest.private, true)
    const deps = manifest.dsh.client.inject
    assert.equal(deps[0], 'kept')
    assert(!deps.includes(retired))
    assert.equal(deps.length, name === '@eduwork/workbench-native' ? 4 : 1)
    for (const dep of deps.slice(1)) assert(lock.packages['node_modules/' + dep])
    assert.throws(() => adaptPrivateManifest(input(name), { ...identity, published: true }))
  }
  assert.throws(() => adaptPrivateManifest(input('@eduwork/unknown'), identity))
})

test('independent plugins include remote access and the browser is a separate built-in extension', async () => {
  const dist = pinnedDistribution(await json(new URL('../../config/distributions/generic.json', import.meta.url)))
  const policy = productOptionalBundlePolicy(pluginNames.map(name => ({ name })), dist.extensionDefaults)
  assert(policy.optionalBundles.includes('@eduwork/dsh-remote-access'))
  assert(policy.disabledByDefaultBundles.includes('@eduwork/dsh-auto-approval'))
  assert(!pluginNames.includes('@eduwork/dsh-browser-upstream'))
  assert(dist.plugins.some(row => row.id === 'eduwork-browser' && row.name === '@eduwork/dsh-browser-upstream'))
  assert(dist.patches.some(patch => patch.insert?.some(row => row.id === 'eduwork-browser-use')))
})

test('staging preserves nested versions, skips stale packages and rejects incompatible install trees', {
  skip: !process.env.EDUWORK_TEST_RUNTIME,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-plugins-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'input'), modules = join(root, 'product/node_modules')
  const put = async (path, name, version, dependencies = {}) => {
    const dir = join(input, 'node_modules', path)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version, dependencies }))
  }
  const service = '@eduwork/decision', consumer = '@eduwork/approval'
  const nested = consumer + '/node_modules/' + service
  await put(service, service, '0.1.2')
  await put(consumer, consumer, '1.0.0', { [service]: '0.1.1', formatting: '^1.0.0' })
  await put(nested, service, '0.1.1')
  await put('formatting', 'formatting', '1.1.0')
  await put('unused', 'unused', '1.0.0')
  await cp(join(process.env.EDUWORK_TEST_RUNTIME, 'node_modules/semver'), join(modules, 'semver'), { recursive: true })
  const plugins = [{ name: service }, { name: consumer }]
  await copyPlugins(input, modules, plugins)
  const version = async path => (await json(join(modules, path, 'package.json'))).version
  assert.equal(await version(service), '0.1.2')
  assert.equal(await version(nested), '0.1.1')
  assert.equal(await version('@eduwork/node_modules/formatting'), '1.1.0')
  await assert.rejects(version('@eduwork/node_modules/unused'), { code: 'ENOENT' })
  await put(nested, service, '0.1.2')
  const other = join(root, 'other/node_modules')
  await cp(join(modules, 'semver'), join(other, 'semver'), { recursive: true })
  await assert.rejects(copyPlugins(input, other, plugins), /Incompatible plugin dependency/)
})
