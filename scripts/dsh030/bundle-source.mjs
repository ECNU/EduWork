// rc.3 resolves bundle patches installation-first but executes direct profile
// dependencies first. Keep one resolver for startup, settings and the plugin
// manager. Remove this adaptation when upstream gives them the same precedence.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const bootEntry = 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'
export const bundlePatch = Object.freeze({
  id: 'eduwork-optional-bundle-source-v1', package: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.3',
  file: 'lib/index.js', beforeSHA256: '97f6fdd5beb6eaa9765ed113c090ce3385f23e0891748ea167237cd9799efbfe',
  afterSHA256: '2283638e5e470ad0a7ecd14ac99c0718b1217ccc24e9da2a7809ef140711eaea',
})

const digest = input => createHash('sha256').update(input).digest('hex')
const signature = 'function resolveBundleDir(binName, packageName, installAnchor, profileDir) {'
// Only an installed, direct dependency retained by writeNativeProfile can win.
// The optional list belongs to the product, never to the mutable user profile.
const selection = `
  const assembly = join(dirname(installAnchor), "..", "assembly.json");
  const local = join(profileDir, "node_modules", packageName);
  if (!packageName.startsWith("@deepseek-ai/") && packageName !== "@eduwork/generated-profile"
      && existsSync(join(local, "package.json")) && existsSync(assembly)) {
    const installation = readPackageManifest(installAnchor);
    if (installation.name === "eduwork-product-runtime" && Object.hasOwn(installation.dependencies ?? {}, packageName)) {
      const product = readPackageManifest(assembly);
      const profile = { dir: profileDir };
      if (product.kind === "eduwork-web" && Array.isArray(product.optionalBundles) && product.optionalBundles.includes(packageName)
          && installedProfilePackageNames(profile, readOptionalProfileManifest(profile)).includes(packageName)) return local;
    }
  }`

export function adaptBundleSource(bytes) {
  assert.equal(digest(bytes), bundlePatch.beforeSHA256, 'Unexpected DSH app-boot source')
  const source = bytes.toString('utf8')
  assert.equal(source.split(signature).length, 2, 'Expected one bundle resolver')
  const result = source.replace(signature, signature + selection)
  assert.equal(digest(result), bundlePatch.afterSHA256, 'Unexpected desktop bundle adaptation')
  return result
}

export function verifyBundleSource(bytes, patches) {
  const desktop = patches?.find(patch => patch.id === bundlePatch.id)
  if (desktop) assert.deepEqual(desktop, bundlePatch, 'Unexpected desktop patch receipt')
  assert.equal(digest(bytes), desktop ? bundlePatch.afterSHA256 : bundlePatch.beforeSHA256, 'Unexpected app-boot bytes')
  return Boolean(desktop)
}
