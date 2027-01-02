import { readFile, writeFile, mkdir, lstat, readlink, symlink, unlink, realpath, rename, open } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep, dirname, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { prepareProductPresets } from './product-presets.mjs'
import { prepareNativeResources } from './native-resources.mjs'
import { loadUserConfig } from './user-config.mjs'
import { loadMediaProviders } from './media-config.mjs'
import { loadEnterpriseModelUpdates } from './enterprise-model-updates.mjs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { bundledConfigurationPlugins } from './configuration-plugin-options.mjs'
import { writeNativeProfile, legacyPresetPatches, nativePresetPatches } from './native-profile.mjs'
import { isDsh030Runtime, isDsh040Runtime, mediaEnvironmentRelativePath, qualifiedDesktopBaseline } from './dsh-compatibility.mjs'
import { productRuntimeLayout, productRuntimeRelativePath, RUNTIME_LAYOUT_ASAR_DSH } from './runtime-layout.mjs'

const json = async path => JSON.parse(await readFile(path, 'utf8'))
const same = (a, b) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)
function inside(root, target) { const path = relative(root, target); return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) }
async function canonical(path) {
  path = resolve(path)
  try { return await realpath(path) }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    return join(await canonical(dirname(path)), basename(path))
  }
}
// Receipts may retain a short Windows path after a move. Compare the existing
// ancestor's identity even when the previous module directory is now absent.
const sameTarget = async (a, b) => typeof a === 'string' && typeof b === 'string' && same(await canonical(a), await canonical(b))
export async function atomicJSON(path, value, mode) {
  const temporary = path + '.' + randomUUID() + '.pending'
  // Flush the complete replacement before publishing its name.
  const handle = await open(temporary, 'wx', mode)
  try {
    try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync() }
    finally { await handle.close() }
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}
function mergeConfig(base = {}, extra = {}) {
  const result = { ...base }
  for (const [key, value] of Object.entries(extra)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid desktop configuration field')
    result[key] = value && typeof value === 'object' && !Array.isArray(value) ? mergeConfig(base[key], value) : value
  }
  return result
}

export async function checkDesktopHomeOwner({ home, shell, distribution }) {
  const ownerFile = join(home, '.eduwork-desktop-home.json')
  const owner = await json(ownerFile).catch(error => {
    if (error.code === 'ENOENT') return undefined
    if (error instanceof SyntaxError) throw Object.assign(new Error(`数据目录归属标记已损坏，无法确认所属发行版。请保留原目录并联系维护人员修复。\n标记文件：${ownerFile}`), { code: 'EDUWORK_HOME_MARKER_INVALID' })
    throw error
  })
  if (owner !== undefined && (owner?.schemaVersion !== 1 || owner?.shell !== shell || owner?.distribution !== distribution)) throw new Error('This data directory belongs to another desktop edition')
  return owner
}

export async function prepareProductProfile({ product, home, shell, pluginConfig = {}, patches = [], enterpriseProfile, userConfig, configurationOwnership = 'user', managedContent = {}, platform = process.platform }) {
  if(!['user','publisher'].includes(configurationOwnership))throw new Error('Unknown desktop configuration ownership')
  product = await canonical(product); home = await canonical(home)
  if (!['electron', 'wails'].includes(shell)) throw new Error('Unknown desktop shell')
  // Assembly refuses to overwrite current. Runtime paths may legitimately live
  // there after an explicit promotion; data must still remain outside product.
  if (inside(product, home) || inside(home, product)) throw new Error('Desktop requires isolated product and data directories')
  const identity = await json(join(product, 'assembly.json'))
  const baseline = qualifiedDesktopBaseline(identity)
  if (!baseline) throw new Error('Desktop product does not match the qualified DSH baseline')
  const { native } = baseline
  if (native && shell !== 'electron') throw new Error('The native DSH product supports Electron only')
  const runtimeLayout = productRuntimeLayout(identity)
  if (!native && runtimeLayout === RUNTIME_LAYOUT_ASAR_DSH) throw new Error('ASAR runtime layout requires native DSH profile mode')
  const runtimeRel = productRuntimeRelativePath(identity)
  const runtimeDir = join(product, runtimeRel)
  if (!/^[a-z0-9-]+$/u.test(identity.distribution)) throw new Error('Invalid distribution identity')
  const user = userConfig ? loadUserConfig(userConfig) : undefined
  if (user) {
    pluginConfig = mergeConfig(pluginConfig, user.pluginConfig)
    if (user.organizations.length) {
      try {
        const req = createRequire(join(runtimeDir, 'package.json'))
        const { loadEnterpriseProfiles } = await import(pathToFileURL(req.resolve('@eduwork/dsh-oidc/profile')).href)
        // Validate profiles before starting the Host. No credentials are read.
        loadEnterpriseProfiles({ profiles: user.organizations }, {})
        if (shell === 'wails') user.organizations = await loadEnterpriseModelUpdates(product, user.organizations)
        loadEnterpriseProfiles({ profiles: user.organizations }, {})
      } catch (error) { throw new Error(`请检查配置文件 ${user.source.path}\n${error.message}`, { cause: error }) }
    }
    pluginConfig = mergeConfig(pluginConfig, {
      'eduwork-brand-settings': { product: user.product },
      'enterprise-oidc': { profiles: user.organizations, allowEmptyProfiles: true, manageProductBrand: false, configFile: user.source,
        ...(!enterpriseProfile ? { profilePathEnv: 'EDUWORK_NO_IMPLICIT_ENTERPRISE_PROFILE' } : {}) },
    })
  }
  // Shared provider configuration is independent of the desktop shell/edition.
  const media = await loadMediaProviders(product, shell === 'electron' && user ? { ...user, media: user.media ?? { providers: [] } } : user)
  pluginConfig = mergeConfig(pluginConfig, { 'eduwork-media-openai': media,
    'eduwork-artifact-services': { images: { enabled: media.providers.some(provider => provider.images?.enabled) } } })
  const resources = await prepareNativeResources({ product })
  pluginConfig = mergeConfig(resources.pluginConfig, pluginConfig)
  const owner = await checkDesktopHomeOwner({ home, shell, distribution: identity.distribution })
  await mkdir(home, { recursive: true })
  if (owner === undefined) await atomicJSON(join(home, '.eduwork-desktop-home.json'), { schemaVersion: 1, shell, distribution: identity.distribution })
  const profile = await canonical(join(home, 'profiles', native ? 'desktop-017' : 'desktop'))
  const target = await canonical(join(runtimeDir, 'node_modules'))
  if (!inside(home, profile) || !inside(product, target)) throw new Error('Desktop profile or modules link escapes its owned directory')
  const link = join(profile, 'node_modules')
  const receiptFile = join(profile, '.eduwork-module-link.json')
  const pendingFile = join(profile, '.eduwork-module-link.pending.json')
  await mkdir(profile, { recursive: true })
  if (!native) {
  const entry = await lstat(link).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  let receipt = await json(receiptFile).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  const pending = await json(pendingFile).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  let previous
  if (entry) {
    if (!entry.isSymbolicLink()) throw new Error('Desktop profile contains an unmanaged module directory')
    previous = await readlink(link)
    const committed = receipt?.schemaVersion === 1 && await sameTarget(previous, receipt.target)
    const interrupted = pending?.schemaVersion === 1 && await sameTarget(previous, pending.target)
      && (pending.previous === null || (receipt?.schemaVersion === 1 && await sameTarget(pending.previous, receipt.target)))
    if (!committed && !interrupted) throw new Error('Desktop profile contains an unmanaged module link')
    if (!committed && interrupted) {
      // Commit the already authenticated intermediate target before recording
      // another move. Repeated interruptions cannot lose ownership of it.
      receipt = { schemaVersion: 1, target: previous }
      await atomicJSON(receiptFile, receipt)
    }
  }
  // Record intent before unlink/create. A process interrupted after creating
  // the new junction can safely recognize it on the next launch.
  await atomicJSON(pendingFile, { schemaVersion: 1, previous: receipt?.target ?? null, target })
  if (entry) {
    if (!await sameTarget(previous, target)) await unlink(link)
  }
  if (!entry || !await sameTarget(await readlink(link).catch(error => { if (error.code === 'ENOENT') return null; throw error }), target)) await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  await atomicJSON(receiptFile, { schemaVersion: 1, target })
  await unlink(pendingFile)
  }
  const composition = await json(join(product, 'composition.json'))
  const installed = new Set(composition.flatMap(row => (row.insert ?? []).map(plugin => plugin.id)))
  const bundleRows = []
  for (const [id, name] of Object.entries(bundledConfigurationPlugins)) if (identity.bundles?.includes(name)
    || (name === '@shlv/dsh-literature' && identity.bundles?.includes('@eduwork/dsh-literature'))) {
    installed.add(id)
    if (pluginConfig[id]) bundleRows.push({ id, config: pluginConfig[id] })
  }
  // Remote access comes from its own npm bundle, with the product or installed by the user, and its
  // entry from that bundle's patch, so the organization's relay is a row of its own. The user still
  // switches remote access on; a bundle installed while the app runs gets the relay after a restart.
  if (user?.remoteAccess) bundleRows.push({ id: 'eduwork-remote-access', name: '@eduwork/dsh-remote-access', config: { organization: user.remoteAccess } })
  for (const id of Object.keys(user?.pluginConfig ?? {})) {
    if (!installed.has(id)) throw new Error(`请检查配置文件 ${user.source.path}\nplugins.${id} 不属于此发行版已安装的插件`)
  }
  for (const row of composition) {
    for (const plugin of row.insert || []) {
      if (pluginConfig[plugin.id]) plugin.config = mergeConfig(plugin.config, pluginConfig[plugin.id])
      if (plugin.id === 'enterprise-oidc') plugin.config = { ...plugin.config, backend: 'desktop' }
    }
    if (row.id === 'session-query-sqlite') row.config = { ...row.config, path: join(home, 'session-query-memory.sqlite3') }
  }
  const desktop = [
    ...shell === 'electron' ? [
      { id: 'directory-picker', disabled: true },
      // Legacy desktop Hosts also insert these explicit entries beside auto.
      { id: 'directory-picker-native', disabled: true },
      { id: 'ui-directory-picker-native', disabled: true },
      { insert: [
        { id: 'eduwork-directory-picker', name: '@eduwork/desktop-services/lib/directory-picker.js' },
        { id: 'eduwork-directory-flow', name: '@deepseek-ai/dsh-client-ui-directory-picker-native' },
        // The disabled auto backend also owns the workspace entry points.
        ...isDsh030Runtime(identity) || isDsh040Runtime(identity) ? [{ id: 'eduwork-directory-outlets', name: '@eduwork/desktop-directory-flow' }] : [],
        // Diagnoses actual Windows sandbox grant failures without scanning workspaces.
        ...platform === 'win32' ? [{ id: 'eduwork-workspace-access', name: '@eduwork/desktop-services/lib/workspace-access.js' }] : [],
      ] },
    ] : [],
    { id: 'credentials', disabled: true },
    { insert: [
      ...baseline.upstreamReveal ? [] : [{ id: 'eduwork-native-reveal', name: '@chatecnu-work/dsh-artifact-preview-native/session-controller' }],
      { id: 'eduwork-native-credentials', name: '@chatecnu-work/dsh-credentials-native' },
      { id: 'eduwork-desktop-boundary', name: '@chatecnu-work/dsh-desktop-boundary' },
      { id: 'eduwork-desktop-services', name: '@eduwork/desktop-services', config: { notifications: user?.notifications ?? {} } },
    ] },
    // The pet window belongs to the Electron shell; this plugin keeps its settings.
    ...native ? [{ insert: [{ id: 'eduwork-desktop-pet', name: '@eduwork/dsh-desktop-pet', config: user?.pet ?? {} }] }] : [],
  ]
  if (native) {
    const yaml = await import(pathToFileURL(createRequire(join(runtimeDir, 'package.json')).resolve('yaml')).href)
    const parse = text => yaml.parse(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __jsExpr: value }) }] })
    const legacyPresets = await legacyPresetPatches(home, parse)
    const nativePresets = await nativePresetPatches(runtimeDir, parse)
    // Upstream now owns both the SessionController opener and its platform fixes.
    if (baseline.upstreamReveal) desktop.push({ id: 'eduwork-native-reveal', disabled: true })
    // Native volatile settings read plugin configuration, not the legacy env.
    // These deployment defaults remain below preferences saved by the UI.
    const limits = [{ id: 'eduwork-concurrency', config: { maxConcurrentRequests: user?.features?.maxConcurrentRequests ?? 3 } }]
    if (baseline.configurableSubagents) limits.push({ id: 'subagent', config: { maxActiveSubagents: user?.features?.maxActiveSubagents ?? 2 } })
    await writeNativeProfile({ profile, home, installation: runtimeDir, bundles: identity.bundles, optionalBundles: identity.optionalBundles, disabledByDefaultBundles: identity.disabledByDefaultBundles, patches: [...nativePresets, ...composition, ...bundleRows, ...desktop, ...limits, ...legacyPresets, ...patches], parse, yaml, migrateSchedule: baseline.migrateSchedule === true, builtinSchedule: baseline.builtinSchedule === true })
  } else {
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'eduwork-desktop-profile', private: true, type: 'module', dsh: { profile: { bundles: identity.bundles } } }, null, 2) + '\n')
    await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([...composition, ...bundleRows, ...desktop, ...patches], null, 2) + '\n')
  }
  const environment = {
    DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    DSH_BUNDLED_SKILL_DIR: managedContent.skillRoot ?? join(product, 'skills'),
    EDUWORK_ACADEMIC_CALENDARS_FILE: managedContent.academicCalendarsFile ?? '',
    ...native ? {} : await prepareProductPresets({ product, home }),
    EDUWORK_PRODUCT_ROOT: product, EDUWORK_DESKTOP_SHELL: shell,
    DSH_MEDIA_NODE_ENV: join(product, mediaEnvironmentRelativePath(identity)),
  }
  if (enterpriseProfile) {
    environment.EDUWORK_OIDC_PROFILE = resolve(enterpriseProfile)
    environment.DSH_OIDC_ENTERPRISE_PROFILE = resolve(enterpriseProfile)
  }
  Object.assign(environment, resources.environment)
  if (user?.features?.visionFallback !== undefined) environment.EDUWORK_VISION_FALLBACK = String(user.features.visionFallback)
  environment.EDUWORK_MAX_CONCURRENT_REQUESTS = String(user?.features?.maxConcurrentRequests ?? 3)
  return { profile, environment, identity, ...(user ? { desktop: { productName: user.product.name || identity.brand?.product?.name || 'EduWork', closeAction: user.closeAction, configFile: user.source } } : {}) }
}
