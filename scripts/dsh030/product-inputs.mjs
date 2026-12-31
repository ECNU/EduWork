// Shared inputs for the rc.5 desktop assemblies. Never augment the Web lock.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, dirname, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { candidate, verifyRuntime } from './check.mjs'
import { patchRemotionRendererRuntime, remotionRendererPatch } from '../patch-remotion-renderer-runtime.mjs'
import { readPublishedPackageLocks, verifyPublishedPackageInputs, publishedPackageFiles } from '../published-package-inputs.mjs'
import { runtimeFileExclusion } from '../lib/runtime-file-policy.mjs'
import { verifyPluginNotificationConsumers } from '../plugin-notification-contract.mjs'
import { productPackages } from '../packages/catalog.mjs'
import { dsh030Distribution, privateDesktopPeers, isDsh030Development } from '../../dsh-host/dsh-compatibility.mjs'

export const json = async path => JSON.parse(await readFile(path, 'utf8'))
export const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex')
export const extrasFile = join(candidate, 'desktop-extras.json')
export const pluginNames = productPackages.map(row => row.name)

// Desktop uses the product manifest as its installation anchor. DSH discovers
// shipped options from direct dependencies, independently of the enabled profile.
export async function productRuntimeManifest(runtime, productNames) {
  const anchor = join(runtime, 'package.json')
  const manifest = await json(anchor)
  const modules = join(runtime, 'node_modules')
  const cli = await json(join(modules, '@deepseek-ai/dsh/package.json'))
  const { OPTIONAL_BUNDLES } = await import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-official-bundles')))
  assert(OPTIONAL_BUNDLES.length > 0, 'Missing official DSH optional bundles')
  for (const name of OPTIONAL_BUNDLES) {
    const pkg = await json(join(modules, name, 'package.json'))
    assert.equal(pkg.name, name)
    assert.equal(cli.dependencies[name], cli.version, 'Expected a pinned DSH dependency: ' + name)
    assert.equal(pkg.version, cli.version, 'Unexpected official bundle version: ' + name)
    assert(pkg.dsh?.bundle?.patch, 'Missing official bundle patch: ' + name)
    manifest.dependencies[name] = pkg.version
  }
  for (const name of productNames) {
    manifest.dependencies[name] = (await json(join(modules, name, 'package.json'))).version
  }
  return { ...manifest, name: 'eduwork-product-runtime', private: true }
}

const expected = [
  '@deepseek-ai/dsh-browser-use', '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-runtime', '@deepseek-ai/dsh-subagent-acp',
  '@deepseek-ai/dsh-subagent-codex', '@openai/codex', '@playwright/mcp', 'playwright', 'playwright-core', 'pnpm', 'typescript',
]

export function checkExtras(rows, runtimeLock) {
  assert.deepEqual(rows.map(row => row.name).sort(), [...expected].sort(), 'Unexpected desktop dependencies')
  for (const { name, version, integrity, resolved } of rows) {
    assert(!Object.hasOwn(runtimeLock.packages, 'node_modules/' + name), 'Cannot replace a Runtime dependency')
    if (name.startsWith('@deepseek-ai/')) assert.equal(version, '0.3.0-rc.5')
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/)
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
    assert.equal(resolved, 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz')
  }
}

// Use the integrity-aware extractor in the pinned Windows Node distribution.
// This never runs lifecycle scripts or installs an optional platform executable.
export async function installExtras(runtime) {
  const modules = join(runtime, 'node_modules')
  const lock = await json(join(runtime, '.chatecnu-dsh-npm-install-lock.json'))
  const extras = await json(extrasFile)
  checkExtras(extras, lock)
  const npm = createRequire(join(dirname(process.execPath), process.platform === 'win32' ? '.' : '../lib', 'node_modules/npm/package.json'))
  const pacote = npm('pacote')
  for (const { name } of extras) {
    const entry = await stat(join(modules, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    assert(!entry, 'Use a clean desktop Runtime without ' + name)
  }
  for (const { name, version, resolved, integrity } of extras) {
    const path = join(modules, name)
    await pacote.extract(resolved, path, { integrity, ignoreScripts: true, preferOffline: true, cache: process.env.npm_config_cache })
    const manifest = await json(join(path, 'package.json'))
    assert.equal(manifest.name, name)
    assert.equal(manifest.version, version)
    if (name === 'pnpm') {
      assert.equal(manifest.bin.pnpm, 'bin/pnpm.mjs')
      assert((await lstat(join(path, manifest.bin.pnpm))).isFile(), 'Missing desktop plugin installer')
    }
  }
  const { satisfies } = createRequire(join(runtime, 'package.json'))('semver')
  for (const { name } of extras) {
    const m = await json(join(modules, name, 'package.json'))
    for (const [dep, range] of Object.entries({ ...m.dependencies, ...m.peerDependencies })) {
      if (m.peerDependenciesMeta?.[dep]?.optional || m.optionalDependencies?.[dep]) continue
      const installed = await json(join(modules, dep, 'package.json'))
      assert(satisfies(installed.version, range), name + ' requires ' + dep + ' ' + range)
    }
  }
  return extras
}

export function adaptPrivateManifest(manifest, identity) {
  manifest.peerDependencies = privateDesktopPeers(manifest, identity)
  manifest.private = true
  const retired = '@deepseek-ai/dsh-client-ui-settings-plugins'
  if (manifest.dsh?.client?.inject?.includes(retired)) {
    const workbench = manifest.name === '@eduwork/workbench-native'
    assert(workbench || manifest.name === '@chatecnu-work/dsh-client-ui-component-inventory', 'Unexpected retired settings injection')
    const replacement = workbench
      ? ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-session'] : []
    manifest.dsh.client.inject = manifest.dsh.client.inject.flatMap(dep => dep === retired ? replacement : [dep])
    delete manifest.peerDependencies[retired]
  }
}

export async function developmentIdentity(runtime, version) {
  const receipt = await verifyRuntime(runtime, { desktop: true })
  const identity = {
    schemaVersion: 1, kind: 'eduwork-web', version, distribution: dsh030Distribution,
    dshVersion: receipt.dshVersion, dshCommit: receipt.dshCommit, developmentOnly: true,
    published: false, sourceAlpha: true, automaticUpdates: false, pluginMode: 'development', runtimeMode: 'npm',
  }
  assert(isDsh030Development(identity), 'Expected an isolated rc.5 development identity')
  return identity
}

// npm may rename bundled .gitignore files to .npmignore on extraction.
// Pin the installed paths and bytes separately from the registry tarball SRI.
export async function verifyInstalledPlugins(locks, modules) {
  const files = await publishedPackageFiles(locks, modules)
  for (const lock of locks) {
    const contents = files[lock.name]
    const entries = Object.keys(contents).sort().map(path => [path, contents[path]])
    assert.equal(createHash('sha256').update(JSON.stringify(entries)).digest('hex'), lock.installedFilesSHA256,
      'Changed installed npm files: ' + lock.name)
  }
  return files
}

// Project the verified npm inputs through the same pruning policy as the Windows shell.
// The output must still contain every retained file with its original bytes.
export function windowsPluginFiles(files, platform = 'win32-x64') {
  return Object.fromEntries(Object.entries(files).map(([name, contents]) => [
    name, Object.fromEntries(Object.entries(contents).filter(([path]) =>
      !runtimeFileExclusion('d/node_modules/' + name + '/' + path, platform))),
  ]))
}

// Match the published-package fields of the normal assembler, without
// promoting an isolated desktop to a publishable product.
export async function publishedPluginReceipt(d, externalPackages) {
  assert.deepEqual(externalPackages.map(p => p.name).sort(), [...pluginNames].sort(), 'Unexpected desktop plugin set')
  const locks = await readPublishedPackageLocks(candidate)
  assert.deepEqual(locks.map(p => p.name), [...pluginNames].sort(), 'Incomplete published package locks')
  const pluginInstallLockSHA256 = await digest(join(d, '.eduwork-plugin-install-lock.json'))
  assert.equal(pluginInstallLockSHA256,
    await digest(join(candidate, 'source-probe/package-lock.json')), 'Unexpected packaged plugin lock')
  const files = await verifyInstalledPlugins(locks, join(d, 'node_modules'))
  for (const lock of locks) {
    assert.deepEqual(externalPackages.find(p => p.name === lock.name), {
      ...lock, source: 'npm', manifestSHA256: files[lock.name]['package.json'],
    }, 'Unexpected packaged plugin receipt: ' + lock.name)
  }
  return { publishedPackageFiles: files, pluginInstallLockSHA256 }
}

export async function expectedWindowsPlugins(product, identity, platform) {
  const d = join(product, 'd')
  const { externalPackages, publishedPackageFiles, pluginInstallLockSHA256 } = identity
  if (externalPackages.every(p => p.source === 'development')) {
    assert.deepEqual(externalPackages.map(p => p.name).sort(), [...pluginNames].sort(), 'Unexpected desktop plugin set')
    assert.equal(publishedPackageFiles, undefined)
    assert.equal(pluginInstallLockSHA256, undefined)
    const lock = await lstat(join(d, '.eduwork-plugin-install-lock.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    assert(!lock, 'Source plugins cannot carry a published plugin lock')
    return
  }
  assert(publishedPackageFiles && pluginInstallLockSHA256, 'Missing published plugin receipt')
  const expected = await publishedPluginReceipt(d, externalPackages)
  assert.equal(pluginInstallLockSHA256, expected.pluginInstallLockSHA256, 'Stale plugin install lock receipt')
  assert.deepEqual(publishedPackageFiles, expected.publishedPackageFiles, 'Stale published plugin file receipt')
  return windowsPluginFiles(expected.publishedPackageFiles, platform)
}

async function checkPublishedInputs(runtime, dependencies) {
  const locks = await readPublishedPackageLocks(candidate)
  assert.deepEqual(locks.map(p => p.name), [...pluginNames].sort(), 'Expected the complete published plugin set')
  await verifyPublishedPackageInputs({ locks, dependencies, runtime })
  const modules = join(dependencies, 'node_modules')
  await verifyPluginNotificationConsumers(modules, pluginNames)
  await verifyInstalledPlugins(locks, modules)
  return new Map(locks.map(p => [p.name, p]))
}

export async function checkDevelopmentPlugins(runtime, dependencies) {
  const root = await json(join(dependencies, 'package.json'))
  const fromSource = root.name === 'eduwork-dsh030-desktop-plugin-dependencies'
  const inputs = join(candidate, fromSource ? 'desktop-plugins' : 'source-probe')
  for (const file of ['package.json', 'package-lock.json']) {
    assert.equal(await digest(join(dependencies, file)), await digest(join(inputs, file)), 'Unexpected plugin input: ' + file)
  }
  const published = fromSource ? null : await checkPublishedInputs(runtime, dependencies)
  const entry = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
  const { evaluatePluginCompatibility } = await import(pathToFileURL(entry))
  return Promise.all(productPackages.map(async ({ name, directory }) => {
    const dir = join(dependencies, 'node_modules', name)
    const manifest = await json(join(dir, 'package.json'))
    const lock = published?.get(name)
    assert.equal(manifest.name, name)
    if (!lock) {
      const source = await json(new URL('../../' + directory + '/package.json', import.meta.url))
      for (const key of ['version', 'dependencies', 'optionalDependencies', 'peerDependencies', 'main', 'exports', 'type', 'dsh']) {
        assert.deepEqual(manifest[key], source[key], 'Unexpected ' + key + ' for ' + name)
      }
    }
    assert(!evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.5'), 'Incompatible plugin ' + name)
    if (manifest.main) assert((await stat(join(dir, manifest.main))).isFile(), 'Missing plugin entry ' + name)
    const manifestSHA256 = await digest(join(dir, 'package.json'))
    return lock ? { ...lock, source: 'npm', manifestSHA256 } : { name, version: manifest.version, source: 'development', manifestSHA256 }
  }))
}

// The development product keeps third-party plugin dependencies under @eduwork.
// Check resolution from the same owner as Studio before trusting a patch receipt.
const rendererOutputs = {
  'dist/port-config.js': '9529d43936f1e2bcc2ed2422cc085ccf2dcdf768689f98e6eb38dcc9c06fac8c',
  'dist/get-port.js': '1113e0292ee61bcaee88cf3cb45fca54f31ae72850dc8b27fbde25e42c401838',
}

function rendererModules(modules) {
  // Node resolves macOS /var to /private/var. Canonicalize the product root
  // only, so links under d/node_modules cannot redirect the expected path.
  const product = dirname(dirname(modules))
  const owner = join(realpathSync(product), relative(product, modules), '@eduwork')
  const dependencies = join(owner, 'node_modules')
  const fromStudio = createRequire(join(owner, 'dsh-artifact-services/lib/runtime.js'))
  const name = remotionRendererPatch.package
  assert.equal(fromStudio.resolve(name), join(dependencies, name, 'dist/index.js'), 'Unexpected Studio renderer')
  return dependencies
}

export async function verifyDevelopmentRenderer(modules, receipts) {
  const { id, package: name, version, files } = remotionRendererPatch
  const root = join(rendererModules(modules), name)
  const manifest = await json(join(root, 'package.json'))
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, version)
  const expected = Object.entries(files).map(([file, beforeSHA256]) => ({
    id, package: name, version, file, beforeSHA256, afterSHA256: rendererOutputs[file],
  }))
  assert.deepEqual(receipts, expected, 'Unexpected development renderer receipt')
  for (const { file, afterSHA256 } of expected) {
    assert.equal(await digest(join(root, file)), afterSHA256, 'Unexpected development renderer file ' + file)
  }
}

export async function prepareDevelopmentRenderer(modules) {
  const receipts = await patchRemotionRendererRuntime(rendererModules(modules))
  await verifyDevelopmentRenderer(modules, receipts)
  return receipts
}
