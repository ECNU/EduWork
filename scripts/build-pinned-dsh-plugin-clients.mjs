// Build product-owned extensions only. Published plugins are immutable npm inputs.
import { createRequire } from 'node:module'
import { readFile, mkdir, writeFile, cp, copyFile, readdir } from 'node:fs/promises'
import { join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pinnedDistribution } from './pinned-distribution.mjs'
import { adaptNativePresetUI } from './native-preset-ui.mjs'
import { adaptNativeFileReferenceUI } from './native-file-reference-ui.mjs'
import { releaseIdentity } from '../dsh-host/release-policy.mjs'
import { rebuiltDshPeers } from '../dsh-host/dsh-compatibility.mjs'
import { verifyMediaTemplate } from './verify-media-template.mjs'
import { pinnedDshDirectory, verifyPinnedDshReceipt } from './pinned-dsh-contract.mjs'
import { readPublishedPackageLocks, verifyPublishedPackageInputs } from './published-package-inputs.mjs'
import { verifyPluginNotificationConsumers } from './plugin-notification-contract.mjs'
import { calendarClientLicenseBanner, installCalendarClientDependencies } from '../dsh-plugins/calendar/client-dependencies.mjs'

const { values } = parseArgs({ options: { 'dsh030-compiler': { type: 'string' }, 'dsh040-compiler': { type: 'string' }, runtime: { type: 'string' }, dependencies: { type: 'string' }, report: { type: 'string' }, output: { type: 'string' }, version: { type: 'string' } } })
if (!values.runtime || !values.dependencies || !values.report || !values.output) throw new Error('Use --runtime <candidate> --dependencies <isolated dependencies> --output <new directory> --report <path>')
const sourceRepository = fileURLToPath(new URL('../', import.meta.url))
const repository = resolve(values.output)
const pathFromSource = relative(sourceRepository, repository)
// Qualification trees are disposable build products. Keep the historical
// protection against writing into source directories, while allowing the
// project-local `dist/` workspace used by desktop builds.
const generatedRoot = resolve(sourceRepository, 'dist')
const pathFromGenerated = relative(generatedRoot, repository)
const outsideSource = pathFromSource.startsWith('..' + sep) || /^[A-Za-z]:/.test(pathFromSource)
const insideGenerated = pathFromGenerated !== '' && !pathFromGenerated.startsWith('..' + sep) && !/^[A-Za-z]:/.test(pathFromGenerated)
if (!outsideSource && !insideGenerated) throw new Error('Qualification output must stay outside the source checkout or inside dist/')
const runtime = resolve(values.runtime), dependencies = resolve(values.dependencies)
const dsh040 = values['dsh040-compiler'] !== undefined
if (dsh040 && (!values['dsh040-compiler'] || values['dsh030-compiler'] !== undefined)) throw Error('Select a single DSH compiler')
const toolchain = values['dsh040-compiler'] ?? values['dsh030-compiler']
const compiler = toolchain ? resolve(toolchain) : null
const require = createRequire(join(compiler ?? runtime, 'package.json'))
const runtimeReceipt = JSON.parse(await readFile(join(runtime, '.chatecnu-dsh-runtime.json'), 'utf8'))
let publishedLocks, identity, adaptPrivateManifest, privateSources
if (dsh040) {
  const dev = await import('./dsh040/private-inputs.mjs')
  const inputs = await dev.privateCompiler040({ runtime, compiler, dependencies, version: values.version })
  identity = inputs.identity
  publishedLocks = inputs.externalPackages
  privateSources = dev.privateSources040
  adaptPrivateManifest = dev.adaptPrivateManifest040
} else if (compiler) {
  const dev = await import('./dsh030/product-inputs.mjs')
  const { verifyRuntime } = await import('./dsh030/check.mjs')
  identity = await verifyRuntime(runtime, { desktop: true })
  publishedLocks = await dev.checkDevelopmentPlugins(runtime, dependencies)
  adaptPrivateManifest = dev.adaptPrivateManifest
  for (const [name, version] of [['esbuild', '0.28.2'], ['lightningcss', '1.33.0']]) {
    if (JSON.parse(await readFile(join(compiler, 'node_modules', name, 'package.json'), 'utf8')).version !== version) throw Error('Unexpected compiler package ' + name)
  }
} else {
  verifyPinnedDshReceipt(runtimeReceipt)
  publishedLocks = await readPublishedPackageLocks(pinnedDshDirectory)
  await verifyPublishedPackageInputs({ locks: publishedLocks, dependencies, runtime })
  await verifyPluginNotificationConsumers(join(dependencies, 'node_modules'), publishedLocks.map(lock => lock.name))
}
const productRelease = releaseIdentity(values.version ?? '0.0.0-dev.pinned.dsh', runtimeReceipt.dshVersion)
await mkdir(repository)
// The staged extensions inherit the repository license and historical notices.
// Preserve them here so assembly never substitutes a different source revision.
for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md', 'THIRD_PARTY_NOTICES.md']) {
  await copyFile(join(sourceRepository, name), join(repository, name))
}
// Copy the maintained plugin source into a disposable qualification tree.
// Candidate bundles never overwrite the default-version checked-in clients.
for (const folder of ['dsh-plugins', 'config/distributions']) {
  await cp(join(sourceRepository, folder), join(repository, folder), { recursive: true,
    filter: path => {
      const parts = relative(sourceRepository, path).split(/[\\/]/)
      if (dsh040 && parts[0] === 'dsh-plugins' && parts.length > 1 && !Object.hasOwn(privateSources, parts.slice(0, 2).join('/'))) return false
      return !parts.some(part => ['node_modules', '.git', 'test', 'tests', '.research'].includes(part))
    },
  })
}
const { build, transform } = require('esbuild')
// Every independently published plugin goes through its own npm release workflow.
const distributionPath = join(repository, 'config/distributions/generic.json')
const distribution = pinnedDistribution(JSON.parse(await readFile(distributionPath, 'utf8')))
// This page uses 0.2.1 native plugin management; do not add it to the legacy
// distribution that is still used by the old-runtime validation lane.
distribution.plugins.push({ root: 'core', source: 'dsh-plugins/client-ui-extensions', id: 'eduwork-ui-extensions', name: '@eduwork/dsh-client-ui-extensions' })
distribution.packages = distribution.packages.map(name => name === '@shlv/dsh-literature' ? '@eduwork/dsh-literature' : name)
await writeFile(distributionPath, JSON.stringify(distribution, null, 2) + '\n')
// The legacy npm 0.1.5 assembly retains its adapter; this pinned native Runtime
// uses the upstream opener for artifact RPCs as well as SessionController.
await copyFile(join(repository, 'dsh-plugins/artifact-preview-native/lib/reveal-upstream.js'),
  join(repository, 'dsh-plugins/artifact-preview-native/lib/reveal.js'))
const { transform: transformCSS } = require('lightningcss')
const sharedRoot = join(dependencies, 'node_modules/@eduwork/dsh-artifact-services')
const shared = JSON.parse(await readFile(join(sharedRoot, 'package.json'), 'utf8'))
const sharedAliases = Object.fromEntries(Object.entries(shared.exports).map(([key, path]) => [shared.name + (key === '.' ? '' : key.slice(1)), join(sharedRoot, path)]))
const report = { scope: dsh040 ? 'development-only 0.4 product extensions' : 'product-owned extension bundles; published plugins are not rebuilt', dshVersion: runtimeReceipt.dshVersion, productRelease, packages: [], externalPackages: publishedLocks }
report.mediaTemplate = await verifyMediaTemplate(sharedRoot)
// These are separately rebuilt, private candidate artifacts. Their DSH peers
// describe this target, not the default-version npm builds in the source tree.
// Do not rewrite third-party manifests or grant compatibility exemptions.
report.manifests = []
async function prepareCandidateManifests(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await prepareCandidateManifests(path)
    else if (entry.name === 'package.json') {
      const manifest = JSON.parse(await readFile(path, 'utf8'))
      if (dsh040) {
        const source = relative(repository, directory).split(sep).join('/')
        if (!Object.hasOwn(privateSources, source) || privateSources[source] !== manifest.name) throw Error('Unexpected private plugin ' + source)
      } else if (!/^@(eduwork|chatecnu-work)\//.test(manifest.name ?? '')) continue
      const originalPeers = { ...manifest.peerDependencies }
      if (compiler) adaptPrivateManifest(manifest, identity)
      else manifest.peerDependencies = rebuiltDshPeers(manifest, runtimeReceipt.dshVersion)
      manifest.private = true
      if (!compiler && manifest.name === '@eduwork/workbench-native') {
        manifest.dsh.client.inject = manifest.dsh.client.inject
          .flatMap(name => name === '@deepseek-ai/dsh-client-ui-settings-plugins'
            ? ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-session'] : [name])
      }
      await writeFile(path, JSON.stringify(manifest, null, 2) + '\n')
      report.manifests.push({ name: manifest.name, originalPeers, targetPeers: manifest.peerDependencies ?? {} })
    }
  }
}
await prepareCandidateManifests(join(repository, 'dsh-plugins'))
if (dsh040 && report.manifests.length !== Object.keys(privateSources).length) throw Error('Incomplete private plugin inputs')
const clients = []
// The 0.4 Installed workspace owns navigation and detail slots. Keep the
// legacy tab out of that bundle, and the section API out of the 0.3 client.
clients.push(['dsh-plugins/client-ui-extensions',
  runtimeReceipt.dshVersion.startsWith('0.4.') ? 'src/client040.js' : 'src/client.js'])
clients.push(['dsh-plugins/user-guide', 'src/client.ts'])
if (distribution.plugins.some(plugin => plugin.root === 'core' && plugin.source === 'dsh-plugins/calendar')) {
  clients.push(['dsh-plugins/calendar', 'src/client.ts'])
}
for (const folder of ['client-ui-branding', 'client-ui-component-inventory', 'activity-insights-native', 'workbench-native', 'client-ui-media-artifacts', 'notifications', 'browser-upstream']) {
  clients.push([`dsh-plugins/${folder}`, ['workbench-native', 'notifications', 'browser-upstream'].includes(folder) ? 'src/client.ts' : folder === 'client-ui-media-artifacts' ? 'src/client/native.js' : 'src/client/index.ts'])
}
const localAliases = { ...sharedAliases }
for (const folder of ['skill-manager-native', 'skill-settings-native', 'component-inventory-native', 'plugin-manager-native', 'artifact-preview-native']) {
  if (dsh040 && folder === 'plugin-manager-native') continue
  const root = join(repository, 'dsh-plugins', folder)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  for (const [key, path] of Object.entries(manifest.exports ?? {})) {
    if (typeof path === 'string') localAliases[manifest.name + (key === '.' ? '' : key.slice(1))] = join(root, path)
  }
}
for (const [folder, entry] of clients) {
  const root = join(repository, folder)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await mkdir(join(root, 'lib'), { recursive: true })
  const calendarBuildDeps = folder === 'dsh-plugins/calendar' ? join(root, 'build-deps') : undefined
  if (calendarBuildDeps) await installCalendarClientDependencies(calendarBuildDeps)
  const licenseBanner = calendarBuildDeps ? await calendarClientLicenseBanner(calendarBuildDeps) : ''
  const result = await build({
    absWorkingDir: root, entryPoints: [entry], outfile: 'lib/client.js', bundle: true,
    platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic', minify: true, metafile: true,
    nodePaths: [join(runtime, 'node_modules'), join(dependencies, 'node_modules'), ...(calendarBuildDeps ? [join(calendarBuildDeps, 'node_modules')] : [])],
    loader: calendarBuildDeps ? { '.css': 'text' } : undefined,
    external: ['react', 'react/*', 'react-dom', 'react-dom/*', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-slots', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit'],
    define: { 'process.env.NODE_ENV': '"production"', __EDUWORK_PINNED_DSH__: 'true' },
    alias: localAliases,
    // ModuleLoader fetches one JS artifact. Embed module CSS just as the
    // official compiler does, with stable per-plugin class names.
    plugins: [{ name: 'native-module-css', setup(builder) {
      builder.onLoad({ filter: /\.module\.css$/ }, async ({ path }) => {
        const id = manifest.name + '/' + relative(root, path).split(sep).join('/')
        const css = transformCSS({ filename: id, code: await readFile(path), cssModules: true, minify: true })
        const entries = Object.entries(css.exports)
        // Lightning CSS may return its class map in a different order per process.
        if (dsh040) entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        const classes = Object.fromEntries(entries.map(([key, value]) => [key, [value.name, ...value.composes.map(item => item.name)].join(' ')]))
        return { loader: 'js', contents: `const id=${JSON.stringify(id)}, css=${JSON.stringify(css.code.toString())};
          if(typeof document!=='undefined'){let tag=document.querySelector('style[data-plugin-css='+JSON.stringify(id)+']');if(!tag){tag=document.createElement('style');tag.dataset.pluginCss=id;document.head.append(tag)}tag.textContent=css}
          export default ${JSON.stringify(classes)};` }
      })
    } }],
    banner: { js: `${licenseBanner}window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;` },
    footer: { js: `const original = module.exports; return { ...original, async apply(...args) { try { return await original.apply(...args); } catch (error) { console.error(${JSON.stringify(manifest.name)}, error?.stack || String(error)); throw error; } } }; } });` },
  })
  report.packages.push({ name: manifest.name, output: join(root, 'lib/client.js'), inputs: Object.keys(result.metafile.inputs).length })
  console.log(`Built ${manifest.name}`)
}
// Rebase the three product UI derivatives onto the exact candidate artifacts.
// The old controller implementations must not leak into the new client.
for (const [folder, upstream] of [
  ['client-ui-conversation-brand', 'ui-conversation'],
  ['client-ui-agent-preset-product', 'ui-agent-preset'],
  ['client-ui-skill-live', 'ui-skill'],
]) {
  const root = join(repository, 'dsh-plugins', folder)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const upstreamName = `@deepseek-ai/dsh-client-${upstream}`
  const upstreamRoot = join(runtime, 'node_modules', upstreamName)
  const sourceManifest = JSON.parse(await readFile(join(upstreamRoot, 'package.json'), 'utf8'))
  if (sourceManifest.version !== runtimeReceipt.dshVersion) throw new Error(`Unqualified client: ${upstreamName}`)
  let client = await readFile(join(upstreamRoot, 'lib/client.js'), 'utf8')
  if (!client.includes(upstreamName)) throw new Error(`Client identity is missing: ${upstreamName}`)
  // rc.2 publishes compact client bundles. Normalize only the three existing
  // product derivatives before applying their reviewed presentation changes.
  // The installed upstream packages and independent npm plugins stay intact.
  client = (await transform(client, { loader: 'js', target: 'es2022', minify: false,
    supported: { 'template-literal': false }, charset: 'utf8', legalComments: 'inline' })).code
  client = client.replaceAll(upstreamName, manifest.name)
  const replaceOnce = (from, to) => {
    if (client.split(from).length !== 2) throw new Error(`Candidate UI anchor changed: ${upstreamName}: ${from}`)
    client = client.replace(from, to)
  }
  if (upstream === 'ui-conversation') {
    client = adaptNativeFileReferenceUI(client, { dsh040 })
    const badge = productRelease.badge
    replaceOnce('"hero.headline": "探索未至之境"', '"hero.headline": "今天想一起完成什么？"')
    replaceOnce('"hero.headline": "Into the Unknown"', '"hero.headline": "What shall we accomplish today?"')
    replaceOnce('"hero.preview": "预览版"', '"hero.preview": ' + JSON.stringify(badge.zh))
    replaceOnce('"hero.preview": "Preview"', '"hero.preview": ' + JSON.stringify(badge.en))
  }
  if (upstream === 'ui-skill') {
    replaceOnce('ctx.on("connection/reset", clearAll);', 'ctx.on("connection/reset", clearAll);\nctx.remote.$on("settings/document-updated", clearAll);')
  }
  if (upstream === 'ui-agent-preset') client = adaptNativePresetUI(client, { dsh040 })
  await mkdir(join(root, 'lib'), { recursive: true })
  await writeFile(join(root, 'lib/client.js'), client)
  await copyFile(join(upstreamRoot, 'lib/index.js'), join(root, 'lib/index.js'))
  report.packages.push({ name: manifest.name, upstream: upstreamName, version: sourceManifest.version })
}
await writeFile(resolve(values.report), JSON.stringify(report, null, 2) + '\n')
