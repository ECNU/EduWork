// This development lock is independent of the desktop distribution and its patches.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { validateNpmRuntimeLock } from '../../dsh-desktop/scripts/prepare-dsh-runtime.mjs'
import { inspectPeers } from './peers.mjs'

export const candidate = fileURLToPath(new URL('../../third_party/dsh/candidate-v0.4.0-rc.2/', import.meta.url))
export const json = async path => JSON.parse(await readFile(path, 'utf8'))
export const bootModule = runtime => import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')))

export async function readInputs() {
  const lock = await json(join(candidate, 'LOCK.json'))
  const manifest = await json(join(candidate, lock.runtime.npm.manifest))
  const packageLockBytes = await readFile(join(candidate, lock.runtime.npm.packageLock))
  const packageLock = JSON.parse(packageLockBytes)
  validateNpmRuntimeLock({ lock, manifest, packageLock, packageLockBytes })
  assert.deepEqual(packageLock.packages[''].dependencies, manifest.dependencies)
  assert.equal(packageLock.packages['node_modules/@deepseek-ai/dsh'].integrity, lock.runtime.npm.dshIntegrity)
  return { lock, manifest, packageLock }
}

export async function verifyRuntime(runtime) {
  const { lock, manifest, packageLock } = await readInputs()
  const receipt = await json(join(runtime, '.chatecnu-dsh-runtime.json'))
  assert.equal(receipt.source, 'npm-lock')
  assert.equal(receipt.platform, process.platform)
  assert.equal(receipt.arch, process.arch)
  assert.equal(receipt.dshVersion, lock.packageVersion)
  assert.equal(receipt.dshCommit, lock.commit)
  assert.deepEqual(receipt.compatibilityPatches, [], 'Expected an unpatched npm Web Runtime')
  assert.equal(receipt.packageLockSHA256, lock.runtime.npm.packageLockSHA256, 'Stale Runtime receipt')
  const bytes = await readFile(join(runtime, '.chatecnu-dsh-npm-install-lock.json'))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.packageLockSHA256, 'Wrong installation lock')
  const modules = join(runtime, 'node_modules')
  for (const name of new Set([...Object.keys(manifest.dependencies), '@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-llm-pi-ai',
    '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/cordis', '@deepseek-ai/schemastery'])) {
    const pkg = await json(join(modules, name, 'package.json'))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, packageLock.packages['node_modules/' + name].version, 'Unexpected version of ' + name)
  }
  const boot = await readFile(join(modules, '@deepseek-ai/dsh-app-boot/lib/index.js'))
  assert.equal(createHash('sha256').update(boot).digest('hex'), lock.runtime.npm.appBootSHA256,
    'Unexpected app-boot code, use an unmodified npm Runtime')
  // pi-ai is import-only. Reject any nested installation that shadows the root pin.
  for (const dir of ['@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai']) {
    await assert.rejects(lstat(join(modules, dir, 'node_modules/@earendil-works/pi-ai')), { code: 'ENOENT' })
  }
  return receipt
}

export async function inspectPlugin(runtime, manifest) {
  assert(typeof manifest.name === 'string' && manifest.name.trim(), 'Missing plugin name')
  assert(typeof manifest.version === 'string' && manifest.version.trim(), 'Missing plugin version')
  const { evaluatePluginCompatibility } = await bootModule(runtime)
  const issue = evaluatePluginCompatibility(manifest, {})
  const peers = await inspectPeers(runtime, manifest)
  const hasRequirement = Object.hasOwn(manifest.engines ?? {}, 'dsh') ||
    peers.some(peer => /^@deepseek-ai\/dsh(?:-|$)/.test(peer.name))
  return {
    name: manifest.name, version: manifest.version,
    admission: issue ? 'incompatible' : hasRequirement ? 'satisfied' : 'undeclared',
    requirements: issue?.requirements ?? {}, peers,
  }
}

export async function checkPlugin(runtime, directory) {
  await verifyRuntime(runtime)
  const manifest = await json(join(directory, 'package.json'))
  const result = await inspectPlugin(runtime, manifest)
  assert.notEqual(result.admission, 'incompatible', manifest.name + ' is incompatible: ' + JSON.stringify(result.requirements))
  const failed = result.peers.filter(p => p.status === 'missing' || p.status === 'mismatch')
  assert.deepEqual(failed, [], 'Unsatisfied peers for ' + manifest.name + ': ' + JSON.stringify(failed))
  return manifest
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, plugin: { type: 'string' } } })
  assert(values.runtime?.trim() && (values.plugin === undefined || values.plugin.trim()), 'Use --runtime <directory> [--plugin <directory>]')
  const runtime = resolve(values.runtime)
  const { dshVersion, dshCommit, packageLockSHA256, platform, arch } = await verifyRuntime(runtime)
  const result = { dshVersion, dshCommit, packageLockSHA256, platform, arch }
  if (values.plugin) result.plugin = await inspectPlugin(runtime, await checkPlugin(runtime, resolve(values.plugin)))
  console.log(JSON.stringify(result, null, 2))
}
