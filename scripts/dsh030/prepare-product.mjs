// Assemble an isolated desktop with source-built or published plugins. Never enable updates here.
import assert from 'node:assert/strict'
import { cp, lstat, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, relative, sep, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { omittedEdges } from '../omit-runtime-packages.mjs'
import { installProductHost } from '../../dsh-host/install-product-host.mjs'
import { copySourceSkills } from '../copy-source-skills.mjs'
import { loadDistributionBundleLayers, mergeDistributionConfigPatches } from '../distribution-config-patches.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { verifyMediaTemplate } from '../verify-media-template.mjs'
import { adaptPrivateManifest, checkDevelopmentPlugins, developmentIdentity, digest, installExtras, json, prepareDevelopmentRenderer, publishedPluginReceipt } from './product-inputs.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const write = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n')
const outside = (root, path) => {
  const rel = relative(root, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

// Copy only runtime dependencies reachable from the supplied plugin builds.
// Retain their original Node resolution order. Never flatten them onto the Host.
export async function copyPlugins(dependencies, modules, plugins, { omitUnused = false } = {}) {
  const omitted = new Map()
  const source = join(dependencies, 'node_modules')
  const target = join(modules, '@eduwork')
  const destinations = new Map()
  const seen = new Set()
  const { satisfies } = createRequire(join(modules, '../package.json'))('semver')
  async function copyPackage(dir) {
    if (seen.has(dir)) return
    seen.add(dir)
    const manifest = await json(join(dir, 'package.json'))
    const rel = relative(source, dir)
    const dest = rel.startsWith('@eduwork' + sep) ? join(modules, rel) : join(target, 'node_modules', rel)
    assert(!destinations.has(dest), 'Overlapping staged inputs for ' + manifest.name)
    destinations.set(dest, dir)
    await cp(dir, dest, { recursive: true, force: false, errorOnExist: true, filter: async file => {
      if (relative(dir, file).split(sep).some(part => ['node_modules', '.git', '.env', '.npmrc'].includes(part))) return false
      assert(!(await lstat(file)).isSymbolicLink(), 'Linked plugin inputs are not supported')
      return true
    } })
    for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      // A plugin may pin a different version of another bundled plugin (e.g. auto-approval).
      // Resolve that private copy before consulting the product-level version.
      assert.match(name, /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i)
      let found = false
      for (let root = dir; !outside(source, root); root = dirname(root)) {
        const path = root === source ? join(root, name) : join(root, 'node_modules', name)
        const pkg = await json(join(path, 'package.json')).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (!pkg) continue
        assert(satisfies(pkg.version, range), 'Incompatible plugin dependency ' + name)
        if (omitUnused && omittedEdges[manifest.name]?.includes(name)) {
          omitted.set(path, name + '@' + pkg.version)
        } else {
          await copyPackage(path)
        }
        found = true
        break
      }
      if (found || manifest.optionalDependencies?.[name]) continue
      assert(!name.startsWith('@eduwork/'), 'Missing independent dependency ' + name)
      const host = await json(join(modules, name, 'package.json'))
      assert(satisfies(host.version, range), 'Incompatible Runtime dependency ' + name)
    }
  }
  for (const { name } of plugins) await copyPackage(join(dependencies, 'node_modules', name))
  // A package required by a different edge remains part of the product.
  return [...new Set([...omitted].filter(([dir]) => !seen.has(dir)).map(([, label]) => label))].sort()
}

export async function prepare({ runtime, dependencies, clients, host, output, version }) {
  assert(outside(repository, output), 'Use an output directory outside the repository')
  for (const input of [runtime, dependencies, clients, host]) assert(outside(input, output), 'Output overlaps an input')
  const dev = await developmentIdentity(runtime, version)
  const externalPackages = await checkDevelopmentPlugins(runtime, dependencies)
  const published = externalPackages.every(p => p.source === 'npm')
  const distribution = await json(join(clients, 'config/distributions/generic.json'))
  assert(distribution.plugins.some(p => p.id === 'eduwork-browser' && p.name === '@eduwork/dsh-browser-upstream'))
  const { optionalBundles, disabledByDefaultBundles } = productOptionalBundlePolicy(externalPackages, distribution.extensionDefaults)
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@eduwork/dsh-memory', '@eduwork/dsh-academic-calendar', ...optionalBundles]
  const d = join(output, 'd'), modules = join(d, 'node_modules')
  await mkdir(output)
  await cp(runtime, d, { recursive: true, filter: path => !relative(runtime, path).split(sep).includes('.bin') })
  const extraRuntimePackages = await installExtras(d)
  await copyPlugins(dependencies, modules, externalPackages)
  if (published) await cp(join(dependencies, 'package-lock.json'), join(d, '.eduwork-plugin-install-lock.json'))
  const runtimePatches = await prepareDevelopmentRenderer(modules)
  const sourcePackages = []
  for (const folder of new Set([...distribution.plugins.map(row => row.source), 'dsh-plugins/skill-control-native'])) {
    assert.match(folder, /^dsh-plugins\/[a-z0-9-]+$/)
    const dir = join(clients, folder)
    const manifest = await json(join(dir, 'package.json'))
    assert.match(manifest.name, /^@(eduwork|chatecnu-work)\/[a-z0-9-]+$/)
    assert(manifest.private, 'Use the private desktop client build')
    const expected = await json(join(repository, folder, 'package.json'))
    adaptPrivateManifest(expected, dev)
    assert.deepEqual(manifest, expected, 'Unexpected client manifest ' + folder)
    await cp(dir, join(modules, manifest.name), { recursive: true, force: false, errorOnExist: true })
    sourcePackages.push(manifest.name)
  }
  const mediaTemplate = await verifyMediaTemplate(join(modules, '@eduwork/dsh-artifact-services'))
  await cp(join(repository, 'config/desktop'), join(output, 'resources/desktop'), { recursive: true })
  for (const name of ['LICENSE', 'LICENSE-MIT', 'LICENSING.md', 'THIRD_PARTY_NOTICES.md']) {
    await cp(join(repository, name), join(output, 'resources/licenses/EduWork', name))
  }
  await copySourceSkills({ repository, packages: modules, skills: distribution.skills, output: join(output, 'skills') })
  const insert = [
    { id: 'eduwork-artifact-services', name: '@eduwork/dsh-artifact-services/dsh', config: { skills: false, images: { enabled: false } } },
    { id: 'eduwork-knowledge-studio', name: '@eduwork/dsh-knowledge-studio', config: { skills: false } },
    { id: 'enterprise-oidc', name: '@eduwork/dsh-oidc', config: { backend: 'desktop', allowEmptyProfiles: true, profilePathEnv: 'EDUWORK_OIDC_PROFILE' } },
    ...distribution.plugins.map(row => ({ id: row.id, name: row.name, config: row.source === 'dsh-plugins/brand-settings-native' ? distribution.brand : row.config ?? {} })),
  ]
  const exclusions = ['session-log-deepseek', 'deepseek-account', 'account-controller', 'ui-settings-account', 'plugin-package-inventory-deepseek'].map(id => ({ id, disabled: true }))
  const boot = await import(pathToFileURL(createRequire(join(d, 'package.json')).resolve('@deepseek-ai/dsh-app-boot')))
  const lower = await loadDistributionBundleLayers(d, bundles, boot)
  // rc.4 defaults Computer Use on. Keep the desktop opt-in via the upstream settings entry.
  const composition = [
    ...mergeDistributionConfigPatches([{ insert }], distribution.patches, boot.composeEntries, lower),
    { id: 'ui-cua', config: { enabled: false } },
    ...exclusions,
  ]
  await write(join(output, 'composition.json'), composition)
  await write(join(output, 'assembly.json'), { ...dev, brand: distribution.brand, capabilities: distribution.capabilities,
    bundles, optionalBundles, disabledByDefaultBundles, sourcePackages, externalPackages, mediaTemplate, runtimePatches,
    omittedPackages: [], nativeResources: 'not-bundled' })
  await installProductHost({ product: output, adapter: host })
  const assembly = await json(join(output, 'assembly.json'))
  const { desktopHost } = assembly
  const manifest = await json(join(d, 'package.json'))
  for (const name of [...sourcePackages, ...externalPackages.map(p => p.name), ...extraRuntimePackages.map(p => p.name), ...Object.keys(desktopHost.nativePlugins)]) {
    manifest.dependencies[name] = (await json(join(modules, name, 'package.json'))).version
  }
  await write(join(d, 'package.json'), { ...manifest, name: 'eduwork-product-runtime', private: true })
  if (published) {
    const publishedInputs = await publishedPluginReceipt(d, externalPackages)
    await write(join(output, 'assembly.json'), { ...assembly, ...publishedInputs })
  }
  const receipt = { developmentOnly: true, dsh: dev.dshVersion, sourceFileSetSHA256: (await json(join(repository, 'source-receipt.json'))).fileSetSHA256,
    packageLockSHA256: await digest(join(d, '.chatecnu-dsh-npm-install-lock.json')), plugins: externalPackages,
    extraRuntimePackages, sourcePackages, disabledByDefaultBundles, runtimePatches, updates: false,
    notBundled: ['Office Python environment', '@openai/codex-win32-x64'] }
  await write(join(output, 'development-receipt.json'), receipt)
  console.log('Prepared', dev.dshVersion, externalPackages.length, published ? 'npm plugins and' : 'source plugins and', sourcePackages.length, 'private extensions')
}

if (import.meta.main) {
  const keys = ['runtime', 'dependencies', 'clients', 'host', 'output', 'version']
  const { values } = parseArgs({ options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) })
  for (const key of keys) {
    assert(values[key]?.trim(), 'Missing --' + key)
    if (key !== 'version') values[key] = resolve(values[key])
  }
  await prepare(values)
}
