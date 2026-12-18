// Development-only inputs for the Windows rc.4 assembly. Never augment the Web lock.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { candidate, verifyRuntime } from './check.mjs'
import { patchRemotionRendererRuntime, remotionRendererPatch } from '../patch-remotion-renderer-runtime.mjs'
import { packages } from '../packages/catalog.mjs'
import { dsh030Distribution, developmentPluginPeers, isDsh030Development } from '../../dsh-host/dsh-compatibility.mjs'

export const json = async path => JSON.parse(await readFile(path, 'utf8'))
export const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex')
export const extrasFile = join(candidate, 'desktop-extras.json')
export const pluginNames = packages.map(row => row.name)
const expected = [
  '@deepseek-ai/dsh-browser-use', '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp',
  '@deepseek-ai/dsh-experimental-browser-use-runtime', '@deepseek-ai/dsh-subagent-acp',
  '@deepseek-ai/dsh-subagent-codex', '@openai/codex', '@playwright/mcp', 'playwright', 'playwright-core',
]

export function checkExtras(rows, runtimeLock) {
  assert.deepEqual(rows.map(row => row.name).sort(), [...expected].sort(), 'Unexpected desktop dependencies')
  for (const { name, version, integrity, resolved } of rows) {
    assert(!Object.hasOwn(runtimeLock.packages, 'node_modules/' + name), 'Cannot replace a Runtime dependency')
    if (name.startsWith('@deepseek-ai/')) assert.equal(version, '0.3.0-rc.4')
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
  const npm = createRequire(join(dirname(process.execPath), 'node_modules/npm/package.json'))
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
  manifest.peerDependencies = developmentPluginPeers(manifest, identity)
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
  assert(isDsh030Development(identity), 'Expected an isolated rc.4 development identity')
  return identity
}

export async function checkDevelopmentPlugins(runtime, dependencies) {
  const entry = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
  const { evaluatePluginCompatibility } = await import(pathToFileURL(entry))
  return Promise.all(packages.map(async ({ name, directory }) => {
    const dir = join(dependencies, 'node_modules', name)
    const manifest = await json(join(dir, 'package.json'))
    const source = await json(new URL('../../' + directory + '/package.json', import.meta.url))
    assert.equal(manifest.name, name)
    assert.equal(manifest.version, source.version, 'Unexpected version for ' + name)
    for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'main', 'exports', 'type', 'dsh']) {
      assert.deepEqual(manifest[key], source[key], 'Unexpected ' + key + ' for ' + name)
    }
    assert(!evaluatePluginCompatibility(manifest, {}, '0.3.0-rc.4'), 'Incompatible plugin ' + name)
    if (manifest.main) assert((await stat(join(dir, manifest.main))).isFile(), 'Missing plugin entry ' + name)
    return { name, version: manifest.version, source: 'development', manifestSHA256: await digest(join(dir, 'package.json')) }
  }))
}

// The development product keeps third-party plugin dependencies under @eduwork.
// Check resolution from the same owner as Studio before trusting a patch receipt.
const rendererOutputs = {
  'dist/port-config.js': '9529d43936f1e2bcc2ed2422cc085ccf2dcdf768689f98e6eb38dcc9c06fac8c',
  'dist/get-port.js': '1113e0292ee61bcaee88cf3cb45fca54f31ae72850dc8b27fbde25e42c401838',
}

function rendererModules(modules) {
  const owner = join(modules, '@eduwork')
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
