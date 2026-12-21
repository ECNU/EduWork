// Assemble locked npm plugins with the product-owned desktop extensions.
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { copyProductTree as cp } from './portable-product-links.mjs'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { installProductHost } from '../dsh-host/install-product-host.mjs'
import { verifyMediaTemplate } from './verify-media-template.mjs'
import { copySourceSkills } from './copy-source-skills.mjs'
import { loadDistributionBundleLayers, mergeDistributionConfigPatches } from './distribution-config-patches.mjs'
import { patchRemotionBundlerRuntime } from './patch-remotion-bundler-runtime.mjs'
import { patchPermissionIconsRuntime } from './patch-permission-icons-runtime.mjs'
import { patchChatUserContentRuntime } from './patch-chat-user-content-runtime.mjs'
import { verifyRuntime } from './dsh030/check.mjs'
import { copyPlugins } from './dsh030/prepare-product.mjs'
import { adaptPrivateManifest, checkDevelopmentPlugins, installExtras, prepareDevelopmentRenderer, verifyInstalledPlugins } from './dsh030/product-inputs.mjs'
import { readPublishedPackageLocks, verifyPublishedPackageFiles } from './published-package-inputs.mjs'
import { pinnedDshDirectory, verifyPinnedDshReceipt } from './pinned-dsh-contract.mjs'
import { selectOptionalProductBundles, productOptionalBundlePolicy } from './optional-product-bundles.mjs'

const { values } = parseArgs({ options: Object.fromEntries(['runtime', 'source', 'dependencies', 'host', 'output', 'edition'].map(key => [key, { type: 'string' }])) })
if (['runtime', 'source', 'dependencies', 'host', 'output'].some(key => !values[key])) throw new Error('Use --runtime --source --dependencies --host --output with separate qualification directories')
const repository = fileURLToPath(new URL('../', import.meta.url))
const paths = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, resolve(value)]))
const inside = (root, child) => { const path = relative(root, child); return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) }
// Desktop builds keep disposable qualification products under the repository's
// ignored `dist/` directory. Permit that generated workspace while preserving
// the separation check for every actual source or input tree.
const generatedRoot = resolve(repository, 'dist')
const generatedOutput = paths.output !== generatedRoot && inside(generatedRoot, paths.output)
for (const source of [repository, paths.runtime, paths.source, paths.dependencies, paths.host, paths.edition].filter(Boolean)) {
  if (source === repository && generatedOutput) continue
  if (inside(source, paths.output) || inside(paths.output, source)) throw new Error('Source qualification output must be separate from every input')
}
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const receipt = await json(join(paths.runtime, '.chatecnu-dsh-runtime.json'))
verifyPinnedDshReceipt(receipt)
const distribution = await json(join(paths.source, 'config/distributions/generic.json'))
const sourceMediaTemplate = await verifyMediaTemplate(join(paths.dependencies, 'node_modules/@eduwork/dsh-artifact-services'))
const allPublishedLocks = await readPublishedPackageLocks(pinnedDshDirectory)
await verifyRuntime(paths.runtime, { desktop: true })
const packages = await checkDevelopmentPlugins(paths.runtime, paths.dependencies)
if (!packages.every(p => p.source === 'npm')) throw Error('Desktop assembly requires locked npm plugins')
const pluginInstallLock = await readFile(join(paths.dependencies, 'package-lock.json'))
const edition = paths.edition ? await json(join(paths.edition, 'edition/distribution.json')) : {}
const policy = productOptionalBundlePolicy(allPublishedLocks, { ...distribution.extensionDefaults, ...edition.extensionDefaults })
const { locks: publishedLocks, optionalBundles, disabledByDefaultBundles, excludedOptionalBundles } = selectOptionalProductBundles({
  locks: allPublishedLocks, ...policy,
  excluded: edition.excludedOptionalBundles, dependencyLock: JSON.parse(pluginInstallLock),
})
const publishedFiles = await verifyInstalledPlugins(publishedLocks, join(paths.dependencies, 'node_modules'))
const externalPackages = packages.filter(p => !excludedOptionalBundles.includes(p.name))
await mkdir(paths.output)
console.log('Copying candidate Runtime into the isolated source product')
await cp(paths.runtime, join(paths.output, 'd'), { recursive: true })
await writeFile(join(paths.output, 'd/.eduwork-plugin-install-lock.json'), pluginInstallLock)
const modules = join(paths.output, 'd/node_modules')
// Settings navigation icons use the official settings.section.icon Slot since rc.1.
const extraRuntimePackages = await installExtras(join(paths.output, 'd'))
const omittedPackages = await copyPlugins(paths.dependencies, modules, externalPackages, { omitUnused: true })
const runtimePatches = [
  ...await prepareDevelopmentRenderer(modules),
  ...await patchRemotionBundlerRuntime(join(modules, '@eduwork/node_modules')),
  await patchChatUserContentRuntime(modules),
  await patchPermissionIconsRuntime(modules),
]
const exists = async path => access(path).then(() => true, () => false)
// Published packages were copied from the locked npm dependencies above.
// Never rebuild or overwrite them with workspace source.
const sourceFolders = [...distribution.plugins.map(row => row.source), 'dsh-plugins/skill-control-native']
const sourcePackages = []
for (const folder of new Set(sourceFolders)) {
  const source = join(paths.source, folder), manifest = await json(join(source, 'package.json'))
  const expected = await json(join(repository, folder, 'package.json'))
  adaptPrivateManifest(expected, receipt)
  if (!isDeepStrictEqual(expected, manifest)) throw Error('Unexpected product client manifest ' + folder)
  if (await exists(join(modules, manifest.name))) throw new Error(`Refusing to replace an existing Runtime package: ${manifest.name}`)
  await cp(source, join(modules, manifest.name), { recursive: true })
  sourcePackages.push(manifest.name)
}
const mediaTemplate = await verifyMediaTemplate(join(modules, '@eduwork/dsh-artifact-services'))
if (mediaTemplate.sha256 !== sourceMediaTemplate.sha256) throw new Error('Assembled media template differs from the published package')
await cp(join(repository, 'config/desktop'), join(paths.output, 'resources/desktop'), { recursive: true })
// This assembler does not consume generic.resources. Carry the source license
// scope alongside the product without changing any locked npm package bytes.
const productLicenses = join(paths.output, 'resources/licenses/EduWork')
await mkdir(productLicenses, { recursive: true })
for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md', 'THIRD_PARTY_NOTICES.md']) {
  await cp(join(paths.source, name), join(productLicenses, name))
}
await copySourceSkills({ repository, packages: modules, skills: distribution.skills, output: join(paths.output, 'skills') })
const insert = [
  { id: 'eduwork-artifact-services', name: '@eduwork/dsh-artifact-services/dsh', config: { skills: false, images: { enabled: false } } },
  { id: 'eduwork-knowledge-studio', name: '@eduwork/dsh-knowledge-studio', config: { skills: false } },
  { id: 'enterprise-oidc', name: '@eduwork/dsh-oidc', config: { backend: 'desktop', allowEmptyProfiles: true, profilePathEnv: 'EDUWORK_OIDC_PROFILE' } },
  ...distribution.plugins.map(row => ({ id: row.id, name: row.name, config: row.source === 'dsh-plugins/brand-settings-native' ? distribution.brand : row.config ?? {} })),
]
const exclusions = ['session-log-deepseek', 'deepseek-account', 'account-controller', 'ui-settings-account', 'plugin-package-inventory-deepseek'].map(id => ({ id, disabled: true }))
// Provision the native settings entry once. The relay connection itself remains
// off in remote-access's published patch until the user explicitly enables it.
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@eduwork/dsh-memory', '@eduwork/dsh-academic-calendar', ...optionalBundles]
const require = createRequire(join(paths.output, 'd/package.json'))
const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
const lowerLayers = await loadDistributionBundleLayers(join(paths.output, 'd'), bundles, boot)
const composition = [...mergeDistributionConfigPatches([{ insert }], distribution.patches, boot.composeEntries, lowerLayers),
  { id: 'ui-cua', config: { enabled: false } }, ...exclusions]
const identity = { schemaVersion: 1, kind: 'eduwork-web', version: '0.0.0-dev.pinned.dsh', distribution: distribution.id,
  brand: distribution.brand, capabilities: distribution.capabilities, dshVersion: receipt.dshVersion, dshCommit: receipt.dshCommit,
  runtimeMode: 'npm', runtimePatches, pluginMode: 'npm', published: false,
  bundles, optionalBundles, disabledByDefaultBundles, ...(excludedOptionalBundles.length ? { excludedOptionalBundles } : {}),
  sourcePackages, externalPackages, extraRuntimePackages, publishedPackageFiles: publishedFiles,
  pluginInstallLockSHA256: createHash('sha256').update(pluginInstallLock).digest('hex'),
  omittedPackages, nativeResources: 'not-bundled', mediaTemplate,
}
await writeFile(join(paths.output, 'assembly.json'), JSON.stringify(identity, null, 2) + '\n')
await writeFile(join(paths.output, 'composition.json'), JSON.stringify(composition, null, 2) + '\n')
await installProductHost({ product: paths.output, adapter: paths.host })
const runtimeManifestPath = join(paths.output, 'd/package.json')
const runtimeManifest = await json(runtimeManifestPath)
const installed = await json(join(paths.output, 'assembly.json'))
for (const name of [...sourcePackages, ...extraRuntimePackages.map(p => p.name), ...publishedLocks.map(lock => lock.name), ...Object.keys(installed.desktopHost.nativePlugins)]) {
  const manifest = await json(join(modules, name, 'package.json'))
  runtimeManifest.dependencies[name] = manifest.version
}
runtimeManifest.name = 'eduwork-product-runtime'
runtimeManifest.private = true
await writeFile(runtimeManifestPath, JSON.stringify(runtimeManifest, null, 2) + '\n')
await verifyPublishedPackageFiles(publishedFiles, modules)
console.log('Product prepared from locked npm plugins and product extensions. No release was published.')
