import { mkdir, readFile, writeFile, rename, lstat, unlink, readdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { nativeSettingsEntryIds } from './settings-migration.mjs'
import { compareVersions } from './content-update-protocol.mjs'
import { isDeepStrictEqual } from 'node:util'

const missing = error => { if (error.code !== 'ENOENT') throw error }

// Both generations activate their own tools after a successful skill call.
// Keep the pinned defaults for each package unless the preset supplies a list.
function officeActivation({ name, config }) {
  let defaults
  if (name === '@deepseek-ai/dsh-tool-document') defaults = ['office']
  else if (name === '@deepseek-ai/dsh-tool-office') defaults = ['office', 'office-docx', 'office-xlsx', 'office-pptx']
  else return {}
  const aliases = ['artifact-documents', 'artifact-spreadsheets', 'artifact-presentations']
  return { config: { ...config, activationSkills: [...new Set([...(config?.activationSkills ?? defaults), ...aliases])] } }
}

// Take complete definitions from the pinned official bundle. Only the skill
// provider is replaced; tools, permissions and scoped preset ownership remain.
export async function nativePresetPatches(runtime, parse) {
  const result = []
  const replaceSkills = rows => rows.map(row => ({ ...row,
    ...(row.name === '@deepseek-ai/dsh-skill-filesystem' ? { name: '@chatecnu-work/dsh-skill-control-native' } : {}),
    ...officeActivation(row),
    ...(row.group === true && Array.isArray(row.config) ? { config: replaceSkills(row.config) } : {}),
  }))
  for (const name of ['standard', 'ptc', 'minimal', 'cordis']) {
    const patches = parse(await readFile(join(runtime, `node_modules/@deepseek-ai/dsh-web-app/presets/${name}.patch.yml`), 'utf8'))
    const row = patches.flatMap(patch => patch.insert ?? []).find(row => row.id === `preset-${name}`)
    if (!row?.config?.plugins) throw new Error(`Pinned preset definition missing: ${name}`)
    result.push({ id: row.id, config: { ...row.config, plugins: replaceSkills(row.config.plugins) } })
  }
  return result
}

// Read the previous directory format without changing it. The new registry
// owns the resulting definitions and preserves their IDs in existing sessions.
export async function legacyPresetPatches(home, parse) {
  const patches = []
  for (const file of ['settings.yaml.eduwork-migration', 'settings.yaml', 'settings.yaml.imported']) {
    const text = await readFile(join(home, file), 'utf8').catch(missing)
    if (text === undefined) continue
    const selected = parse(text)?.['chatecnu-brand']?.enabledOptionalPresets
    if (Array.isArray(selected)) for (const id of ['minimal', 'cordis']) patches.push({ id: `preset-${id}`, disabled: !selected.includes(id) })
    break
  }
  const root = join(home, '.agent-presets')
  await refuseLink(root)
  const entries = await readdir(root, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) throw new Error('Legacy preset root contains an unmanaged link')
    if (!entry.isDirectory()) continue
    const directory = join(root, entry.name), source = join(directory, 'agent.cordis.yml')
    await refuseLink(source)
    const text = await readFile(source, 'utf8').catch(missing)
    if (text === undefined) continue
    const plugins = parse(text)
    if (!Array.isArray(plugins)) throw new Error(`Invalid legacy preset composition: ${entry.name}; original retained`)
    const metadataPath = join(directory, 'preset.yml')
    await refuseLink(metadataPath)
    const metadataText = await readFile(metadataPath, 'utf8').catch(missing)
    const metadata = metadataText === undefined ? {} : parse(metadataText) ?? {}
    const resolvePlugins = rows => rows.map(row => {
      if (!row || typeof row !== 'object') throw new Error(`Invalid legacy preset plugin: ${entry.name}`)
      if (row.group === true && Array.isArray(row.config)) return { ...row, config: resolvePlugins(row.config) }
      if (typeof row.name !== 'string') throw new Error(`Invalid legacy preset plugin: ${entry.name}`)
      return row.name.startsWith('.') ? { ...row, name: pathToFileURL(resolve(directory, row.name)).href } : row
    })
    const config = { id: entry.name, plugins: resolvePlugins(plugins) }
    for (const key of ['name', 'description', 'order']) if (metadata[key] !== undefined) config[key] = metadata[key]
    const id = ['standard', 'ptc', 'minimal', 'cordis'].includes(entry.name) ? `preset-${entry.name}` : `eduwork-legacy-preset-${createHash('sha256').update(entry.name).digest('hex').slice(0, 16)}`
    patches.push(id.startsWith('eduwork-legacy-') ? { insert: [{ id, name: '@deepseek-ai/dsh-agent-preset', config }] } : { id, config })
  }
  return patches
}
async function refuseLink(path) {
  const entry = await lstat(path).catch(missing)
  if (entry?.isSymbolicLink()) throw new Error(`Native profile contains an unmanaged link: ${path}`)
}

async function writeChanged(path, text) {
  await refuseLink(path)
  const previous = await readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  if (previous === text) return
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, { mode: 0o600 })
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(missing) }
}

const literatureModules = new Map(['core', 'dblp', 'arxiv', 'tool']
  .map(part => ['@shlv/dsh-literature-' + part, '@eduwork/dsh-literature/' + part]))

// Keep name guards, comments and !!js expressions intact. Do not walk arbitrary
// plugin configuration: a business field named "name" is not an entry selector.
export function rewriteLiteraturePatchNames(text, yaml) {
  if (![...literatureModules.keys()].some(name => text.includes(name))) return text
  if (!yaml) throw new Error('Literature patch migration requires the Runtime YAML parser')
  const document = yaml.parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  if (document.errors.length) throw document.errors[0]
  let changed = false
  const walk = list => {
    if (!yaml.isSeq(list)) return
    for (const row of list.items) {
      if (!yaml.isMap(row)) continue
      const name = row.get('name')
      if (literatureModules.has(name)) { row.set('name', literatureModules.get(name)); changed = true }
      walk(row.get('insert', true))
      if (row.get('group') === true) walk(row.get('config', true))
    }
  }
  walk(document.contents)
  return changed ? String(document) : text
}

async function migrateLiteraturePatchFile(path, yaml) {
  await refuseLink(path)
  const before = await readFile(path, 'utf8').catch(missing)
  if (before === undefined) return
  const after = rewriteLiteraturePatchNames(before, yaml)
  if (before === after) return
  const backup = path + '.before-literature-fork-' + createHash('sha256').update(before).digest('hex').slice(0, 16)
  await refuseLink(backup)
  try { await writeFile(backup, before, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (await readFile(backup, 'utf8') !== before) throw new Error('Literature migration backup differs; originals retained')
  }
  await writeChanged(path, after)
}

async function completePendingWrite(journalPath, bundlePath, preferencesPath) {
  await refuseLink(journalPath)
  const text = await readFile(journalPath, 'utf8').catch(missing)
  if (text === undefined) return
  const pending = JSON.parse(text)
  if (pending.schemaVersion !== 1 || ['beforeBundle', 'afterBundle', 'beforePreferences', 'afterPreferences'].some(key => typeof pending[key] !== 'string')) {
    throw new Error('Invalid native profile update journal')
  }
  for (const [path, before, after] of [[preferencesPath, pending.beforePreferences, pending.afterPreferences], [bundlePath, pending.beforeBundle, pending.afterBundle]]) {
    await refuseLink(path)
    const current = await readFile(path, 'utf8')
    if (current !== before && current !== after) throw new Error('Native profile changed during interrupted update; existing preferences were preserved')
  }
  await writeChanged(preferencesPath, pending.afterPreferences)
  await writeChanged(bundlePath, pending.afterBundle)
  await unlink(journalPath)
}

// Settings stores a complete raw config, including inherited deployment
// values. Rebase those copied defaults after an edition update or directory
// move while retaining every value that differs from the prior default.
export function rebaseNativeConfig(previous, next, saved) {
  if (isDeepStrictEqual(previous, saved)) return structuredClone(next)
  const object = value => value && typeof value === 'object' && !Array.isArray(value)
  if (!object(saved) || (previous !== undefined && !object(previous)) || (next !== undefined && !object(next))) return saved
  const result = { ...next }
  for (const key of Object.keys(saved)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid native configuration key')
    const value = rebaseNativeConfig(previous?.[key], next?.[key], saved[key])
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  return result
}

function configurations(patches) {
  const values = new Map()
  for (const row of patches) {
    for (const plugin of row.insert ?? []) if (plugin.config !== undefined) values.set(plugin.id, plugin.config)
    if (row.id && row.config !== undefined) values.set(row.id, row.config)
  }
  return values
}

// rc.2 reserves 32,768 tokens even on a 32K route. The preset, not the
// disabled root plugin, owns compaction. Keep the upstream defaults elsewhere.
function smallWindowPresets(patches, preferences) {
  const config = configurations([...patches, ...preferences])
  const policies = new Map()
  const records = list => Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : []
  function add(provider, model, window, limit) {
    if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) return
    if (!Number.isSafeInteger(window) || window < 16384 || window > 32768) return
    if (limit != null && (!Number.isSafeInteger(limit) || limit < 1)) return
    const maxTokens = Math.min(limit ?? Infinity, Math.floor(window / 16))
    policies.set(JSON.stringify([provider, model]), {
      provider, model, headroomTokens: Math.floor(3 * window / 16),
      maxTokens, minSummaryTokens: Math.min(maxTokens, Math.floor(window / 32)),
    })
  }
  const personal = config.get('llm-pi-ai')?.providers ?? {}
  for (const [provider, source] of Object.entries(personal)) {
    for (const model of records(source?.models)) add(provider, model.id, model.contextWindow, model.maxTokens ?? source.defaultMaxTokens)
    for (const [id, model] of Object.entries(source?.modelOverrides ?? {})) add(provider, id, model?.contextWindow, model?.maxTokens)
  }
  for (const profile of records(config.get('enterprise-oidc')?.profiles)) {
    const source = profile.provider
    for (const model of records(source?.models)) {
      if (!model.type || model.type === 'llm') add(source.id ?? profile.id, model.id, model.contextWindow ?? source.defaultContextWindow, model.maxTokens ?? source.defaultMaxTokens)
    }
  }
  if (!policies.size) return patches
  const modelPolicies = [...policies.values()]
  return patches.map(row => {
    if (!['preset-standard', 'preset-ptc', 'preset-minimal', 'preset-cordis'].includes(row.id) || !Array.isArray(row.config?.plugins)) return row
    const plugins = row.config.plugins.map(group => {
      if (group.id !== 'compaction' || !group.group || !Array.isArray(group.config)) return group
      return { ...group, config: group.config.map(entry =>
        entry.name === '@deepseek-ai/dsh-compaction-basic' && entry.config === undefined
          ? { ...entry, config: { modelPolicies } } : entry) }
    })
    return { ...row, config: { ...row.config, plugins } }
  })
}

export function nativeEntryIds(patches) {
  const brand = configurations(patches).get('eduwork-brand-settings') ?? configurations(patches).get('chatecnu-brand')
  const policy = []
  if (brand?.upstreamWelcomeNoticeVersion) policy.push({ id: 'ui-settings-general', config: { welcomeNoticeVersion: brand.upstreamWelcomeNoticeVersion } })
  if (brand?.manageOptionalPresets) {
    for (const id of ['minimal', 'cordis']) policy.push({ id: `preset-${id}`, disabled: !brand.enabledOptionalPresets?.includes(id) })
  }
  return [...policy, ...patches.map(row => ({ ...row,
    ...(row.id ? { id: nativeSettingsEntryIds[row.id] ?? row.id } : {}),
    ...(row.insert ? { insert: row.insert.map(plugin => ({ ...plugin,
      id: nativeSettingsEntryIds[plugin.id] ?? plugin.id,
      ...(plugin.id === 'eduwork-desktop-services' ? { config: plugin.config?.notifications ?? {} } : {}),
      ...(plugin.id === 'eduwork-request-concurrency' ? { name: '@eduwork/dsh-request-concurrency/lib/native.js' } : {}),
      ...(plugin.id === 'eduwork-artifact-publish' ? { name: '@chatecnu-work/dsh-tool-artifact-publish/native' } : {}),
    })) } : {}),
  }))]
}

async function packageManifest(directory) {
  const text = await readFile(join(directory, 'package.json'), 'utf8').catch(missing)
  return text === undefined ? undefined : JSON.parse(text)
}

// An early release tried ahead of the product stays, as does a version that cannot be compared.
function newerThan(installed, shipped) {
  try { return compareVersions(installed, shipped) > 0 } catch { return true }
}

const IMPORTER_FIELDS = ['dependencies', 'optionalDependencies', 'devDependencies']

// The profile's pnpm lockfile, which records where each install came from.
async function readLock(profile, yaml) {
  const path = join(profile, 'pnpm-lock.yaml')
  await refuseLink(path)
  const text = await readFile(path, 'utf8').catch(missing)
  if (text === undefined) return { path }
  const document = yaml.parseDocument(text)
  if (document.errors.length) throw document.errors[0]
  return { path, document }
}

// A registry install is a version or range; a path, Git, tarball or alias
// names its source with a colon, a slash or the other package's name. The
// lockfile may follow a version with its peers in parentheses.
const withoutPeers = reference => String(reference).replace(/\(.*\)$/, '')

// A bundle installed from plugin management before the product shipped it
// shadows the shipped copy: DSH loads a package found in the profile first,
// even once it is no longer declared there. Such installs from the registry
// retire unless newer; any other source is the user's own choice and stays.
// What pnpm resolved, in the lockfile, tells the source even when the
// declaration does not, as when `dsh plugin link` overrides it.
async function shadowingInstalls(profile, installation, bundles, dependencies, lock) {
  const names = []
  for (const name of bundles) {
    if (!Object.hasOwn(dependencies, name)) continue
    const resolved = IMPORTER_FIELDS.map(field => lock?.getIn(['importers', '.', field, name, 'version'])).find(value => value !== undefined)
    const reference = withoutPeers(resolved ?? dependencies[name])
    if (/[:/@]/.test(reference)) continue
    const shipped = await packageManifest(join(installation, 'node_modules', name))
    if (shipped === undefined) continue
    const installed = await packageManifest(join(profile, 'node_modules', name))
    // A missing link can also belong to a newer version. Only an exact
    // lockfile version or pin can stand in for a missing package manifest.
    const version = installed === undefined ? reference : installed.version
    if (!newerThan(version, shipped.version)) names.push(name)
  }
  return names
}

// Take the packages out of the profile wherever DSH and pnpm look for them:
// the link, the lockfile entry and, left to the caller, the declaration, so
// neither DSH nor a later frozen pnpm install meets them again. Commands stay:
// nothing runs the profile's, and pnpm links each anew for the package it
// installs next. Startup goes on whatever fails here: a link that stays keeps
// loading with its entries, and when the lockfile cannot be written, the
// packages whose links went load from the product while their entries stay
// for the next start, so lockfile and manifest still agree.
// @returns the names removed, for the caller to take out of the manifest.
async function removeProfileInstalls(profile, names, lock) {
  const removed = []
  for (const name of names) {
    const directory = join(profile, 'node_modules', name)
    try {
      await refuseLink(dirname(directory))
      // Plugin management installs with pnpm, which links each package into
      // its store: only the link goes, and pnpm prunes the rest. A directory
      // in its place was put there otherwise, and is refused rather than
      // deleted file by file.
      await rm(directory, { force: true })
      removed.push(name)
    } catch (error) { console.warn(`Profile install kept: ${name}:`, error.message) }
  }
  if (lock.document !== undefined && removed.length) {
    for (const name of removed) {
      for (const field of IMPORTER_FIELDS) {
        const path = ['importers', '.', field, name]
        if (lock.document.hasIn(path)) lock.document.deleteIn(path)
      }
    }
    try { await writeChanged(lock.path, lock.document.toString({ lineWidth: 0, flowCollectionPadding: false })) } catch (error) {
      console.warn(`Profile installs kept in ${lock.path}: ${removed.join(', ')}:`, error.message)
      return []
    }
  }
  return removed
}

// Generated deployment defaults are an ordinary bundle BELOW the native user
// patch. Never regenerate the latter: Settings writes it through configEditor.
// This profile lives beside the 0.1.5 profile for rollback, in the same DSH home.
export async function writeNativeProfile({ profile, home, installation, bundles, optionalBundles = [], disabledByDefaultBundles = [], patches, parse = JSON.parse, yaml, migrateSchedule = false, builtinSchedule = false }) {
  if (!Array.isArray(optionalBundles) || optionalBundles.some(value => typeof value !== 'string' || !bundles.includes(value))) throw new Error('Optional bundles must belong to the product bundle list')
  if (!Array.isArray(disabledByDefaultBundles) || disabledByDefaultBundles.some(value => !optionalBundles.includes(value))) throw new Error('Default-disabled bundles must be optional product bundles')
  const name = '@eduwork/generated-profile'
  const bundle = join(profile, 'node_modules', name)
  for (const path of [profile, join(profile, 'node_modules'), join(profile, 'node_modules/@eduwork'), bundle]) {
    await refuseLink(path); await mkdir(path, { recursive: true })
  }
  const json = value => JSON.stringify(value, null, 2) + '\n'
  let next = nativeEntryIds(patches)
  const bundlePath = join(bundle, 'cordis.patch.yml'), preferencesPath = join(profile, 'cordis.patch.yml')
  const journalPath = join(profile, '.eduwork-profile-update.json')
  await refuseLink(bundlePath); await refuseLink(preferencesPath)
  // Finish the previous pair before rebasing again, including after a second
  // directory move. Rebased defaults cannot be mistaken for personal edits.
  await completePendingWrite(journalPath, bundlePath, preferencesPath)
  if (bundles.includes('@eduwork/dsh-literature')) {
    await migrateLiteraturePatchFile(preferencesPath, yaml)
    if (home) await migrateLiteraturePatchFile(join(home, 'cordis.patch.yml'), yaml)
  }
  const previousText = await readFile(bundlePath, 'utf8').catch(missing)
  const preferencesText = await readFile(preferencesPath, 'utf8').catch(missing)
  const compaction = installation && await packageManifest(join(installation, 'node_modules/@deepseek-ai/dsh-compaction-basic'))
  if (compaction?.version === '0.4.0-rc.2') {
    const preferences = preferencesText && parse(preferencesText)
    next = smallWindowPresets(next, Array.isArray(preferences) ? preferences : [])
  }
  if (previousText && preferencesText && previousText !== json(next)) {
    const before = configurations(JSON.parse(previousText)), after = configurations(next)
    const saved = parse(preferencesText)
    if (!Array.isArray(saved)) throw new Error('Native profile preferences must be a patch list')
    const rebased = saved.map(row => {
      // A product row that appears or goes, such as an organization's relay,
      // also rebases a config saved without it or with its copied defaults.
      if (row.config === undefined || !before.has(row.id) && !after.has(row.id)) return row
      const config = rebaseNativeConfig(before.get(row.id), after.get(row.id), row.config)
      // Keep saved limits even when they equal the previous default. The
      // official form saves a whole config; intent cannot be inferred safely.
      const limit = { subagent: 'maxActiveSubagents', 'eduwork-concurrency': 'maxConcurrentRequests' }[row.id]
      if (limit && config && Object.hasOwn(row.config, limit)) config[limit] = row.config[limit]
      return { ...row, config }
    })
    if (!isDeepStrictEqual(saved, rebased)) {
      await writeChanged(journalPath, json({ schemaVersion: 1, beforeBundle: previousText, afterBundle: json(next), beforePreferences: preferencesText, afterPreferences: json(rebased) }))
      await completePendingWrite(journalPath, bundlePath, preferencesPath)
    }
  }
  await writeChanged(join(bundle, 'package.json'), json({ name, version: '0.0.0', private: true, type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeChanged(bundlePath, json(next))
  const manifestPath = join(profile, 'package.json')
  await refuseLink(manifestPath)
  const savedManifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(error => { missing(error); return '{}' }))
  const savedBundles = savedManifest.dsh?.profile?.bundles ?? []
  if (!Array.isArray(savedBundles) || savedBundles.some(value => typeof value !== 'string')) throw new Error('Invalid native profile bundle list')
  // An existing native bundle list is also the user's activation state. An
  // absent legacy/fork bundle means disabled, not an invitation to re-enable it.
  const legacySelectable = ['@eduwork/dsh-literature', '@eduwork/dsh-mail']
  const inheritedBundles = savedManifest.dsh?.profile?.bundles === undefined ? bundles
    : bundles.filter(value => !legacySelectable.includes(value))
  // Seed newly bundled optional plugins once, then let the native plugin
  // manager own activation. A prior manual install with no active bundle is
  // already disabled. Preserve that choice and avoid a second product entry.
  let defaults = inheritedBundles
  if (optionalBundles.length) {
    const provisioned = savedManifest.eduwork?.optionalBundles ?? []
    if (!Array.isArray(provisioned) || provisioned.some(value => typeof value !== 'string')) throw new Error('Invalid provisioned optional bundle list')
    defaults = inheritedBundles.filter(value => !optionalBundles.includes(value))
    for (const value of optionalBundles) {
      const manuallyDisabled = Object.hasOwn(savedManifest.dependencies ?? {}, value) && !savedBundles.includes(value)
      // Installation and activation are separate. Opt-in defaults never erase
      // an existing native selection, which is retained in savedBundles below.
      if (!provisioned.includes(value) && !manuallyDisabled && !disabledByDefaultBundles.includes(value) && inheritedBundles.includes(value)) defaults.push(value)
    }
    savedManifest.eduwork = { ...savedManifest.eduwork, optionalBundles: [...new Set([...provisioned, ...optionalBundles])] }
  }
  // After the defaults above: a retired install keeps the activation it had.
  // Startup goes on without retiring anything when the lockfile is unreadable.
  let lock, retired = []
  try {
    lock = await readLock(profile, yaml)
    if (installation) retired = await shadowingInstalls(profile, installation, bundles, savedManifest.dependencies ?? {}, lock.document)
  } catch (error) { console.warn('Profile installs not compared with product bundles:', error.message) }
  if (bundles.includes('@eduwork/dsh-literature')) {
    for (let i = 0; i < savedBundles.length; i++) {
      if (savedBundles[i] === '@shlv/dsh-literature') savedBundles[i] = '@eduwork/dsh-literature'
    }
    // The maintained bundle is supplied by the product Runtime, not installed
    // from the profile's old third-party dependency on the next restart.
    if (Object.hasOwn(savedManifest.dependencies ?? {}, '@shlv/dsh-literature')) retired.push('@shlv/dsh-literature')
  }
  const scheduleBundle = '@deepseek-ai/dsh-experimental-schedule-bundle'
  if (builtinSchedule) {
    // 0.2.1 ships Schedule in web-app. Retire only its obsolete activation;
    // retain settings, session state and all other user-installed bundles.
    for (let index = savedBundles.length - 1; index >= 0; index--) {
      if (savedBundles[index] === scheduleBundle) savedBundles.splice(index, 1)
    }
    if (Object.hasOwn(savedManifest.dependencies ?? {}, scheduleBundle)) retired.push(scheduleBundle)
  }
  if (migrateSchedule && !builtinSchedule && !savedManifest.eduwork?.scheduleBundleMigrated) {
    // Previous web-app rows were disabled by default. Only explicit activation
    // selects the optional bundle; preserve partial activation and configuration.
    const saved = parse(await readFile(preferencesPath, 'utf8').catch(error => { missing(error); return '[]' }))
    const home = parse(await readFile(join(profile, '../..', 'cordis.patch.yml'), 'utf8').catch(error => { missing(error); return '[]' }))
    if (!Array.isArray(saved) || !Array.isArray(home)) throw new Error('Invalid schedule migration preferences')
    const enabled = new Map(['time-context', 'schedule', 'ui-schedule'].map(id => [id, false]))
    for (const row of [...(previousText ? JSON.parse(previousText) : []), ...saved, ...home]) {
      for (const item of [...(row.insert ?? []), row]) if (enabled.has(item.id) && typeof item.disabled === 'boolean') enabled.set(item.id, !item.disabled)
    }
    if (!savedBundles.includes(scheduleBundle) && [...enabled.values()].some(Boolean)) {
      // Write defaults before the marker: an interrupted migration safely retries.
      const defaults = [...enabled].map(([id, active]) => ({ id, disabled: !active }))
      await writeChanged(preferencesPath, json([...defaults, ...saved]))
      savedBundles.push(scheduleBundle)
    }
    savedManifest.eduwork = { ...savedManifest.eduwork, scheduleBundleMigrated: true }
  }
  if (lock) for (const removed of await removeProfileInstalls(profile, retired, lock)) delete savedManifest.dependencies[removed]
  // Native plugin management writes dependencies and bundle activation here.
  // Keep them on restart; only the generated product bundle is kept last.
  await writeChanged(manifestPath, json({ name: 'eduwork-desktop-profile', private: true, type: 'module', ...savedManifest,
    dsh: { ...savedManifest.dsh, profile: { ...savedManifest.dsh?.profile,
      bundles: [...new Set([...defaults, ...savedBundles].filter(value => value !== name)), name] } } }))
  // Exclusive create protects both a saved native preference and an in-flight
  // settings update. Absence is the only condition that initializes the file.
  try { await writeFile(join(profile, 'cordis.patch.yml'), '[]\n', { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
}
