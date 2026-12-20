// The development lane never resolves the Runtime from the product distribution or the user's profile.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { bootEntry, bundlePatch, verifyBundleSource } from './bundle-source.mjs'
import { sessionSearchRc4 } from '../patch-session-search-runtime.mjs'
import { entryCustomizationRc4 } from '../patch-entry-customization-runtime.mjs'
import { clientModuleMetadataRc4 } from '../patch-client-module-metadata-runtime.mjs'

const desktopFixes = [
  { ...sessionSearchRc4, afterSHA256: '990130346c22a79ea5dbab4249af006318411bb484b90f4215a5e9090f5c30cb' },
  { ...clientModuleMetadataRc4, afterSHA256: '3bb5717a176e5902239cf3faae2468a00aaad7b62bb597d79225b848924dba41' },
  { ...entryCustomizationRc4, afterSHA256: '0be5285212e61ea1a2a125b05bbeb352823cb4c6b90a0d04bb51e26e58c427f7' },
]

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const candidatePath = 'third_party/dsh/candidate-v0.3.0-rc.4'
export const candidate = fileURLToPath(new URL('../../' + candidatePath + '/', import.meta.url))

export async function verifyRuntime(runtime, { desktop = false } = {}) {
  const lock = await json(join(candidate, 'LOCK.json'))
  const receipt = await json(join(runtime, '.chatecnu-dsh-runtime.json'))
  assert.equal(receipt.source, 'npm-lock', 'Expected an isolated npm Runtime')
  assert.equal(receipt.dshCommit, lock.commit, 'Unexpected Runtime source revision')
  assert.equal(receipt.dshVersion, lock.packageVersion, 'Unexpected Runtime version')
  assert.equal(receipt.platform, process.platform)
  assert.equal(receipt.arch, process.arch)
  const npm = lock.runtime.npm
  assert.equal(receipt.packageLockSHA256, npm.packageLockSHA256, 'Stale Runtime receipt')
  const bytes = await readFile(join(runtime, '.chatecnu-dsh-npm-install-lock.json'))
  assert.equal(sha256(bytes), npm.packageLockSHA256, 'Unexpected installed dependency lock')
  const { packages } = JSON.parse(bytes)
  assert.equal(packages['node_modules/@deepseek-ai/dsh'].integrity, npm.dshIntegrity)
  assert.equal(packages[''].dependencies['@deepseek-ai/dsh-storage-sqlite'], lock.packageVersion,
    'Expected the pinned Memory SQLite backend')
  for (const name of ['dsh', 'dsh-app-boot', 'dsh-web-app', 'dsh-storage-sqlite']) {
    const pkg = await json(join(runtime, 'node_modules/@deepseek-ai', name, 'package.json'))
    assert.equal(pkg.name, '@deepseek-ai/' + name)
    assert.equal(pkg.version, lock.packageVersion, 'Unexpected version for ' + name)
  }
  const adapted = verifyBundleSource(await readFile(join(runtime, bootEntry)), receipt.compatibilityPatches)
  assert.equal(adapted, desktop, desktop ? 'Use prepare-desktop-runtime.mjs for this check' : 'Expected the original Web Runtime')
  assert.deepEqual(receipt.compatibilityPatches, desktop ? [bundlePatch, ...desktopFixes] : [], 'Unexpected Runtime patches')
  for (const fix of desktopFixes) {
    const root = join(runtime, 'node_modules', fix.package)
    const manifest = await json(join(root, 'package.json'))
    assert.equal(manifest.name, fix.package)
    assert.equal(manifest.version, fix.version)
    assert.equal(sha256(await readFile(join(root, fix.file))), desktop ? fix.afterSHA256 : fix.beforeSHA256,
      'Unexpected Runtime bytes for ' + fix.package)
  }
  return receipt
}

export async function checkPlugin(runtime, directory) {
  const receipt = await verifyRuntime(runtime)
  const manifest = await json(join(directory, 'package.json'))
  assert.ok(typeof manifest.name === 'string' && manifest.name.trim(), 'Missing plugin name')
  assert.ok(typeof manifest.version === 'string' && manifest.version.trim(), 'Missing plugin version')
  const boot = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
  const { evaluatePluginCompatibility } = await import(pathToFileURL(boot).href)
  const mismatch = evaluatePluginCompatibility(manifest, {}, receipt.dshVersion)
  if (mismatch) {
    throw new Error(manifest.name + ' is incompatible with DSH ' + receipt.dshVersion + ': ' + JSON.stringify(mismatch.requirements))
  }
  return manifest
}

export function declaresDshRequirement(manifest) {
  return Object.hasOwn(manifest.engines ?? {}, 'dsh') ||
    Object.keys(manifest.peerDependencies ?? {}).some(name => /^@deepseek-ai\/dsh(?:-|$)/.test(name))
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, plugin: { type: 'string' } } })
  if (!values.runtime?.trim() || (values.plugin !== undefined && !values.plugin.trim())) {
    throw new Error('Use --runtime <prepared directory> [--plugin <package directory>]')
  }
  const runtime = resolve(values.runtime)
  const { dshVersion, dshCommit, packageLockSHA256 } = await verifyRuntime(runtime)
  const result = { dshVersion, dshCommit, packageLockSHA256 }
  if (values.plugin) {
    const manifest = await checkPlugin(runtime, resolve(values.plugin))
    result.plugin = { name: manifest.name, version: manifest.version,
      dshRequirement: declaresDshRequirement(manifest) ? 'satisfied' : 'undeclared' }
  }
  console.log(JSON.stringify(result, null, 2))
}
