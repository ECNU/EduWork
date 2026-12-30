import { readFile, readdir, lstat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { loadUserConfig, parseUserConfig } from './user-config.mjs'
import { compareVersions, contentUpdateSource, digest, verifiedManifest, validateBundle, historicalConfiguration, incompatible } from './content-update-protocol.mjs'
import { ConfigurationFile, readConfiguration, configurationFingerprints } from './configuration-file.mjs'
import { updateEnterpriseModels } from './enterprise-model-updates.mjs'
import { isContentFileError } from './content-updates.mjs'

/** Only publisher-owned editions can opt in. The descriptor is part of the app. */
export async function readPublisherBootstrap({ ownership, product, platform = process.platform }) {
  if (ownership !== 'publisher') return null
  if (!['win32', 'darwin', 'linux'].includes(platform)) throw Error('不支持的发行配置平台')
  let bytes, descriptorPath
  for (const name of [`publisher-bootstrap.${platform}.json`, 'publisher-bootstrap.json']) {
    descriptorPath = join(product, 'resources/desktop', name)
    try { bytes = await readFile(descriptorPath); break }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  if (!bytes) return null
  if (bytes.length > 16384) throw Error('发行引导配置过大')
  const descriptor = JSON.parse(bytes.toString('utf8'))
  if (!descriptor || Object.keys(descriptor).some(k => !['schemaVersion', 'updates', 'contentUpdates', 'migrateFrom', 'configurationOnlySources'].includes(k))) throw Error('发行引导配置只能包含更新渠道与验签信息')
  // Migration authorizes old feed locations, never new credentials or a key change.
  const { migrateFrom = [], configurationOnlySources = [], ...configuration } = descriptor
  if (!Array.isArray(migrateFrom) || migrateFrom.length > 16 || migrateFrom.some(value => {
    try { const url = new URL(value); return typeof value !== 'string' || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href.replace(/\/$/, '') !== value }
    catch { return true }
  })) throw Error('migrateFrom 必须是有效的 HTTPS 配置源地址数组')
  const trusted = parseUserConfig(descriptorPath, JSON.stringify(configuration)), source = trusted.contentUpdates
  if (!source?.configuration || (source.bundled.configuration ?? 0) !== 0) throw Error('首次下载配置必须启用 configuration，内置配置修订号必须为 0')
  if (migrateFrom.includes(source.baseURL) || migrateFrom.includes(source.skillsBaseURL)) throw Error('migrateFrom 不能包含当前配置源或 Skills 更新源')
  if (!Array.isArray(configurationOnlySources) || configurationOnlySources.length > migrateFrom.length || configurationOnlySources.some(url => !migrateFrom.includes(url))) throw Error('configurationOnlySources 只能包含已声明迁移的配置源')
  // A packaging channel is chosen by desktop settings, not by a shared descriptor.
  if (trusted.updates.defaultPolicy) throw Error('默认渠道须在打包时指定，不能写入发行引导配置')
  return { ...trusted, migrateFrom, configurationOnlySources }
}

// The record can trigger a check, never select a source or authorize content.
async function upgradeRefresh(logs, version, launch) {
  if (!logs || (launch && (launch.kind !== 'electron-update-v1' || launch.version !== version))) return
  try {
    const path = join(logs, 'desktop-start.json')
    const info = await lstat(path)
    if (!info.isFile() || info.size > 16384) return
    const prior = JSON.parse(await readFile(path, 'utf8'))
    if (prior?.shell !== 'electron' || typeof prior.productVersion !== 'string') return
    if (compareVersions(version, prior.productVersion) > 0) return { upgrade: true }
    if (version === prior.productVersion && prior.contentRetry) return { retry: prior.contentRetry }
  } catch (error) {
    // A portable update can have a verified handoff but no old log.
    if (error.code === 'ENOENT' && launch) return { upgrade: true }
  }
}

export async function publisherBootstrap({ ownership, product, distribution, version, configPath, dataRoot, logs, launch, identity = {}, legacyConfigPath, migrateLegacy = true, deferSkillsSource = false }) {
  if (ownership !== 'publisher') return null
  const trusted = await readPublisherBootstrap({ ownership, product })
  const file = await new ConfigurationFile(configPath, dataRoot).open()
  const source = trusted?.contentUpdates
  const scopeOf = source => digest(JSON.stringify([distribution, source.publisher, source.baseURL, source.publicKey]))
  const targetScope = source ? scopeOf(source) : null
  const split = Boolean(source?.skillsBaseURL)
  const previousSource = value => migrateLegacy && source && (split ? !value?.skillsBaseURL : value?.configuration !== false) &&
    value?.publisher === source.publisher && value?.publicKey === source.publicKey && value?.baseURL !== source.baseURL && trusted.migrateFrom.includes(value.baseURL)
  const { skillsBaseURL, ...legacy } = source ?? {}
  const defer = split && deferSkillsSource
  // A rolling update may have to start an older parser. Use the new feeds
  // now and add the new field on the next regular launch.
  const diskSource = defer ? { ...legacy, skills: false } : source
  const migratedSource = old => split ? diskSource : {
    ...source,
    skills: source.skills && (old.skills === true || trusted.configurationOnlySources.includes(old.baseURL)),
  }
  const markRequired = () => { file.state.requiredConfigurationScope = targetScope }
  let migratedFrom
  if (!file.state.initialized) {
    // A cache without source metadata predates the split, including a cache
    // at the current URL. Verify its signed defaults under the old contract.
    const sources = source ? [source.baseURL, ...trusted.migrateFrom].map(baseURL =>
      ({ ...legacy, baseURL, skills: !skillsBaseURL && source.skills })) : []
    const caches = sources.map(source => ({ source, scope: scopeOf(source), path: join(dataRoot, 'publisher-bootstrap', scopeOf(source), 'eduwork.jsonc') }))
    const current = await readConfiguration(configPath)
    const seed = await readConfiguration(legacyConfigPath ?? join(product, 'resources/desktop/eduwork.jsonc'))
    if (!seed && !current) throw Error('缺少初始配置，请创建 config/eduwork.jsonc')
    const folder = dirname(configPath), cleanup = []
    const names = (await readdir(folder).catch(error => { if (error.code === 'ENOENT') return []; throw error }))
      .map(name => ({ name, version: /^eduwork\.(.+)\.jsonc$/.exec(name)?.[1] }))
      .filter(item => { try { return item.version && compareVersions(item.version, version) <= 0 } catch { return false } })
      .sort((a, b) => compareVersions(b.version, a.version))
    let baseline, baselineSource
    for (const path of migrateLegacy ? [...caches.map(item => item.path), ...names.map(item => join(folder, item.name))] : []) {
      const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (!info?.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) continue
      // A damaged obsolete cache can be ignored. An invalid editable active
      // file above is reported to its owner, never silently replaced.
      const candidate = await readConfiguration(path).catch(() => null)
      if (!candidate) continue
      const cache = caches.find(item => item.path === path)
      cleanup.push(cache ? { kind: 'bootstrap', scope: cache.scope, hash: digest(candidate.text) }
        : { kind: 'version', name: path.slice(folder.length + 1), hash: digest(candidate.text) })
      if (!baseline && candidate.value.organizations?.length) {
        baseline = candidate.value
        const existing = skillsBaseURL && (!cache || cache.scope === targetScope) ? current?.value.contentUpdates : undefined
        baselineSource = baseline.contentUpdates ?? existing ?? cache?.source
        migratedFrom = path
      }
    }
    let value = baseline ? { ...seed?.value, ...baseline, ...(trusted ? { updates: trusted.updates, contentUpdates: baselineSource ?? diskSource } : {}) }
      : { ...seed?.value, ...current?.value,
          updates: Object.keys(current?.value.updates ?? {}).length ? current.value.updates : trusted?.updates ?? seed?.value.updates ?? {},
          ...(current?.value.contentUpdates || source ? { contentUpdates: current?.value.contentUpdates ?? diskSource } : {}) }
    let defaults = null
    if (baseline) {
      // Materialize the old *effective* configuration, not the stale root file.
      const oldSource = baselineSource ?? source
      const scope = oldSource ? scopeOf(oldSource) : null
      const state = scope ? await readFile(join(dataRoot, 'content-updates', scope, 'state.json'), 'utf8').then(JSON.parse)
        .catch(error => { if (error.code !== 'ENOENT') throw error; return {} })
        : {}
      const key = state.active?.configuration
      if (key && /^[1-9]\d*-[a-f0-9]{64}$/.test(key)) {
        const directory = join(dataRoot, 'content-updates', scope, key)
        const envelope = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
        const manifest = verifiedManifest(envelope, oldSource)
        if (key !== `${manifest.revision}-${manifest.bundle.sha256}`) throw Error('旧配置内容身份不一致')
        const environment = { version, dshVersion: identity.dshVersion,
          capabilities: [...Object.keys(identity.localPlugins ?? {}).map(name => 'plugin:' + name), ...Object.keys(identity.managedPackages ?? {}).map(name => 'package:' + name)] }
        const reason = incompatible(manifest.requires, environment)
        const retiring = previousSource(oldSource)
        if (reason && !retiring) throw Error(reason)
        const bytes = await readFile(join(directory, 'bundle.json'))
        const configuration = retiring ? historicalConfiguration(bytes, manifest) : validateBundle(bytes, manifest, environment).configuration
        value = { ...value, ...configuration, features: { ...value.features, ...configuration?.features } }
        defaults = { key, scope, revision: manifest.components.configuration, fingerprints: configurationFingerprints(configuration), conflicts: [] }
      } else {
        const catalog = await readFile(join(product, 'resources/desktop/enterprise-model-updates.json'), 'utf8').then(JSON.parse)
          .catch(error => { if (error.code !== 'ENOENT') throw error })
        if (catalog) value.organizations = updateEnterpriseModels(value.organizations, catalog)
      }
      if (value.media === undefined) {
        const media = await readFile(join(product, 'resources/desktop/media-defaults.json'), 'utf8').then(JSON.parse)
          .catch(error => { if (error.code !== 'ENOENT') throw error })
        if (media) value.media = { providers: media.providers.filter(provider => !provider.oidcProfileId || value.organizations.some(org => org.id === provider.oidcProfileId)) }
      }
    }
    const oldSource = baseline ? baselineSource : current?.value.contentUpdates
    if (source && migrateLegacy && (previousSource(oldSource) || trusted.migrateFrom.length && !oldSource && value.organizations?.length)) {
      value.contentUpdates = oldSource ? migratedSource(oldSource) : diskSource
      markRequired()
    }
    await file.initialize(value, { defaults, cleanup, current })
  }
  const active = await readConfiguration(configPath)
  const old = active?.value.contentUpdates
  const retiring = previousSource(old)
  const adopt = split && migrateLegacy && old && !old.skillsBaseURL && scopeOf(contentUpdateSource(old)) === targetScope
  if (retiring) markRequired()
  if (!defer && (retiring || adopt)) {
    const next = { ...active.value, contentUpdates: migratedSource(old) }
    if (retiring) await file.initialize(next, { defaults: file.state.defaults, cleanup: file.state.cleanup, current: active })
    else {
      await file.begin(next, { key: 'skills-source', scope: 'initialization', defaults: file.state.defaults, current: active })
      await file.commit()
    }
  }
  const config = loadUserConfig(configPath)
  const effectiveSource = defer && (adopt || retiring) ? source : config.contentUpdates
  // Only the bundled publisher's feeds. Defer writing the new source during
  // portable rollback protection, but do not skip an ordinary updater launch.
  const refreshOnUpgrade = source && effectiveSource && migrateLegacy && (!deferSkillsSource || launch) &&
    effectiveSource.skillsBaseURL === source.skillsBaseURL && scopeOf(effectiveSource) === targetScope &&
    await upgradeRefresh(logs, version, launch)
  return { configPath, source: effectiveSource, adoptingSkills: Boolean(adopt || split && retiring), refreshOnUpgrade, updates: config.updates, migratedFrom, file,
    requiresConfiguration: Boolean(targetScope && file.state.requiredConfigurationScope === targetScope && effectiveSource?.configuration &&
      scopeOf(effectiveSource) === targetScope && file.state.defaults?.scope !== targetScope),
    hasBaseline: config.organizations.length > 0 }
}

/** Reuse the content journal: commit remains gated by desktopReady(). */
export async function retryPublisherContent(manager) {
  // Startup recovery only repairs the required publisher configuration.
  manager = manager.configurationFeed ?? manager
  const status = await manager.check({ repair: true, retryFailed: true })
  if (status.state === 'available') await manager.download()
  const result = manager.snapshot()
  if (['error', 'requires_software'].includes(result.state)) throw Error(result.message)
  return result
}

export function startupCancelledError() {
  return Object.assign(new Error('Desktop preparation was cancelled'), { code: 'EDUWORK_STARTUP_CANCELLED' })
}

async function stageUpgradeContent(manager, bootstrap, cancelled) {
  // Share a network budget, not a transaction. Existing pending content takes
  // precedence. Normal prepare / Host ready / rollback still own activation.
  const signal = AbortSignal.timeout(4000)
  const { upgrade, retry } = bootstrap.refreshOnUpgrade
  const feeds = { configuration: manager.configurationFeed ?? manager }
  // Enrollment already has its own first-download attempt.
  if (manager.skillsFeed && !manager.skillsBlocked && !bootstrap.adoptingSkills) feeds.skills = manager.skillsFeed
  await Promise.all(Object.entries(feeds).map(async ([name, feed]) => {
    if (!upgrade && (retry?.policy !== manager.policy || retry[name] !== true)) return
    if (!feed.snapshot().enabled || feed.state.pending || cancelled()) return
    // Retry a transport failure on the next ordinary launch only. Never opt
    // into retrying rejected trials, or schedule retries for invalid content.
    const onUnavailable = () => {
      if (upgrade && !cancelled()) {
        bootstrap.contentRetry ??= { policy: manager.policy }
        bootstrap.contentRetry[name] = true
      }
    }
    const offer = await feed.check({ signal, onUnavailable })
    if (offer.state !== 'available' || cancelled()) return
    if (signal.aborted) return onUnavailable()
    await feed.download({ signal, onUnavailable })
  }))
  if (cancelled()) throw startupCancelledError()
}

export async function preparePublisherContent(manager, bootstrap, { onDownload = () => {}, cancelled = () => false } = {}) {
  try {
    if (bootstrap?.refreshOnUpgrade && bootstrap.hasBaseline && !bootstrap.requiresConfiguration)
      await stageUpgradeContent(manager, bootstrap, cancelled)
    let firstDownload = bootstrap?.adoptingSkills ?? false
    const managed = await preparePublisherContentTrial(manager.configurationFeed ?? manager, bootstrap, () => {
      firstDownload = true
      onDownload()
    }, cancelled)
    if (!manager.skillsFeed) return managed
    const skills = await manager.prepareSkills({ firstDownload, cancelled })
    if (cancelled()) throw startupCancelledError()
    return { ...managed, ...skills }
  } catch(error) {
    if(isContentFileError(error)&&bootstrap&&(!bootstrap.hasBaseline||bootstrap.requiresConfiguration))
      throw Object.assign(new Error(error.message,{cause:error}),{code:'EDUWORK_BOOTSTRAP_REQUIRED'})
    throw error
  }
}

async function preparePublisherContentTrial(manager, bootstrap, onDownload, cancelled) {
  let managed = await manager.prepare()
  // A cancellation during prepare() has no active AbortController. Stop before
  // onDownload or check() can create a new, un-aborted request.
  if (cancelled()) throw startupCancelledError()
  if (!bootstrap || bootstrap.hasBaseline && !bootstrap.requiresConfiguration || managed.configurationRevision > 0 || !manager.source?.configuration) return managed
  onDownload()
  if (cancelled()) throw startupCancelledError()
  const offer = await manager.check({ repair: true })
  if (cancelled()) throw startupCancelledError()
  if (offer.state === 'available') await manager.download()
  if (cancelled()) throw startupCancelledError()
  if (manager.snapshot().state === 'ready') managed = await manager.prepare()
  if (cancelled()) throw startupCancelledError()
  if (!managed.configurationRevision) {
    const status = manager.snapshot()
    const message = status.message === 'fetch failed' ? '暂时无法连接配置服务，请检查网络后重试。' : status.message
    const error = new Error(message || '当前渠道尚无可用的发行配置，请重试或联系发行方。')
    error.code = 'EDUWORK_BOOTSTRAP_REQUIRED'
    throw error
  }
  return managed
}
