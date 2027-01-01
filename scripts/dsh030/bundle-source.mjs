// rc.5 resolves bundle patches installation-first but can execute a different
// profile copy. Remove this adaptation when upstream unifies both selections.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const bootEntry = 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'
export const bundlePatch = Object.freeze({
  id: 'eduwork-optional-bundle-source-v2', package: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.5',
  file: 'lib/index.js', beforeSHA256: '97f6fdd5beb6eaa9765ed113c090ce3385f23e0891748ea167237cd9799efbfe',
  afterSHA256: '8889ac46dc7cdf86e63a002706f75c9fce21313d88009932f3d13451bbe92083',
})

const digest = input => createHash('sha256').update(input).digest('hex')
const signature = 'function resolveBundleDir(binName, packageName, installAnchor, profileDir) {'
const route = `if (name === void 0 || layer.kind !== "profile" || !resolution.profile.includes(parent)) return void 0;
\t\tconst bundleDir = resolution.bundlePlugins.get(name);`

// The optional list belongs to the product, never to the mutable user profile.
// Windows packs d as app.asar/dsh, leaving assembly.json outside the archive.
const selection = `function isEduWorkOptionalBundle(installAnchor, packageName) {
  if (packageName.startsWith("@deepseek-ai/") || packageName === "@eduwork/generated-profile") return false;
  if (basename(installAnchor) !== "package.json") return false;
  const runtime = dirname(installAnchor);
  const parent = dirname(runtime);
  const asar = basename(runtime) === "dsh" && basename(parent) === "app.asar";
  if (!asar && basename(runtime) !== "d") return false;
  const assembly = join(asar ? dirname(parent) : parent, "assembly.json");
  if (!existsSync(assembly)) return false;
  const installation = readPackageManifest(installAnchor);
  if (installation.name !== "eduwork-product-runtime" || !Object.hasOwn(installation.dependencies ?? {}, packageName)) return false;
  const product = readPackageManifest(assembly);
  return product.kind === "eduwork-web" && Array.isArray(product.optionalBundles) && product.optionalBundles.includes(packageName);
}
${signature}
  const local = join(profileDir, "node_modules", packageName);
  if (existsSync(join(local, "package.json")) && isEduWorkOptionalBundle(installAnchor, packageName)) {
    const profile = { dir: profileDir };
    if (installedProfilePackageNames(profile, readOptionalProfileManifest(profile)).includes(packageName)) return local;
  }`

// rc.5 binds dependencies inserted by a bundle, but not the bundle's own row.
// Boot imports from the profile directory and schema discovery from cordis.yml.
// Reuse the upstream bundle route for both, leaving nested imports alone.
const binding = `if (name === void 0 || layer.kind !== "profile") return void 0;
  const root = resolution.profile.includes(parent);
  let bundleDir = root ? resolution.bundlePlugins.get(name) : void 0;
  if (bundleDir === void 0 && (root || resolution.profile.some(dir => parent === dir + "cordis.yml"))
      && !resolution.localPackageNames.has(name)) {
    const target = resolution.entries.get(name);
    if (target?.scope === "installation" && target.declarer
        && target.declarer === resolution.entries.get("eduwork-product-runtime")?.declarer
        && isEduWorkOptionalBundle(target.declarer, name))
      bundleDir = dirname(target.declarer);
  }`

export function adaptBundleSource(bytes) {
  assert.equal(digest(bytes), bundlePatch.beforeSHA256, 'Unexpected DSH app-boot source')
  const source = bytes.toString('utf8')
  assert.equal(source.split(signature).length, 2, 'Expected one bundle resolver')
  assert.equal(source.split(route).length, 2, 'Expected one bundle plugin route')
  const result = source.replace(signature, selection).replace(route, binding)
  assert.equal(digest(result), bundlePatch.afterSHA256, 'Unexpected desktop bundle adaptation')
  return result
}

export function verifyBundleSource(bytes, patches) {
  const desktop = patches?.find(patch => patch.id === bundlePatch.id)
  if (desktop) assert.deepEqual(desktop, bundlePatch, 'Unexpected desktop patch receipt')
  assert.equal(digest(bytes), desktop ? bundlePatch.afterSHA256 : bundlePatch.beforeSHA256, 'Unexpected app-boot bytes')
  return Boolean(desktop)
}
