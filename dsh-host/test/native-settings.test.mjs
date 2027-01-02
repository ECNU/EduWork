import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, access, symlink, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeNativeProfile, rebaseNativeConfig, legacyPresetPatches, nativeEntryIds, nativePresetPatches } from '../native-profile.mjs'
import { stageLegacySettings, importLegacySettings } from '../settings-migration.mjs'

test('only pinned rc.2 presets get scoped compaction budgets for short routes', async t => {
  const installation = await mkdtemp(join(tmpdir(), 'eduwork-small-context-'))
  t.after(() => rm(installation, { recursive: true, force: true }))
  const profile = join(installation, 'profile')
  const pkg = join(installation, 'node_modules/@deepseek-ai/dsh-compaction-basic')
  await mkdir(pkg, { recursive: true })
  await mkdir(profile)
  const entry = { name: '@deepseek-ai/dsh-compaction-basic' }
  const explicit = { ...entry, config: { headroomTokens: 1024 } }
  const plugins = [{ id: 'compaction', group: true, config: [entry, explicit] }]
  const provider = { id: 'work', defaultContextWindow: 16384, models: [{ id: 'short', maxTokens: 256 }, { id: 'other', type: 'image' }] }
  const patches = [{ id: 'preset-standard', config: { plugins } }, { id: 'preset-custom', config: { plugins } },
    { insert: [{ id: 'enterprise-oidc', config: { profiles: [{ provider }] } }] }]
  const preferences = [{ id: 'llm-pi-ai', config: { providers: {
    local: { apiKey: 'private', models: [{ id: 'short', contextWindow: 32768 }, { id: 'large', contextWindow: 131072 }, { id: 'catalog' }] },
    another: { modelOverrides: { test: { contextWindow: 32768, maxTokens: 512 }, removed: null } },
    unconfigured: { models: [null, { id: { key: 'private' }, contextWindow: 32768 }] },
  } } }]
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify(preferences))
  async function write(version) {
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ version }))
    await writeNativeProfile({ profile, installation, bundles: [], patches })
    const text = await readFile(join(profile, 'node_modules/@eduwork/generated-profile/cordis.patch.yml'), 'utf8')
    assert.ok(!text.includes('private'))
    assert.deepEqual(JSON.parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')), preferences)
    const [standard, custom] = JSON.parse(text)
    assert.deepEqual(custom.config.plugins, plugins)
    const [basic, fixed] = standard.config.plugins[0].config
    assert.deepEqual(fixed, explicit)
    return basic.config?.modelPolicies
  }
  assert.equal(await write('0.3.0-rc.5'), undefined)
  const expected = [
    { provider: 'local', model: 'short', headroomTokens: 6144, maxTokens: 2048, minSummaryTokens: 1024 },
    { provider: 'another', model: 'test', headroomTokens: 6144, maxTokens: 512, minSummaryTokens: 512 },
    { provider: 'work', model: 'short', headroomTokens: 3072, maxTokens: 256, minSummaryTokens: 256 },
  ]
  assert.deepEqual(await write('0.4.0-rc.2'), expected)
  assert.deepEqual(await write('0.4.0-rc.2'), expected)
  assert.equal(await write('0.3.0-rc.5'), undefined)
})

test('native Office tools follow product skill aliases while other preset configuration is retained', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'eduwork-office-presets-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  const directory = join(runtime, 'node_modules/@deepseek-ai/dsh-web-app/presets')
  await mkdir(directory, { recursive: true })
  for (const name of ['standard', 'ptc', 'minimal', 'cordis']) {
    const plugins = [{ name: '@deepseek-ai/dsh-skill-filesystem' }, { group: true, config: [
      { id: 'tool-office', name: '@deepseek-ai/dsh-tool-office', config: { activationSkills: ['custom-office', 'office'], maxImages: 5 } },
      { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' },
      { id: 'custom-doc', name: '@deepseek-ai/dsh-tool-document', config: {
        activationSkills: ['team-doc', 'artifact-documents'], maxImages: 2,
      } },
      { id: 'other', name: '@example/untouched', config: { enabled: false } },
    ] }]
    await writeFile(join(directory, name + '.patch.yml'), JSON.stringify([{ insert: [{ id: 'preset-' + name, config: { plugins, title: name } }] }]))
  }
  const rows = await nativePresetPatches(runtime, JSON.parse)
  for (const row of rows) {
    assert.equal(row.config.plugins[0].name, '@chatecnu-work/dsh-skill-control-native')
    const [office, document, custom, other] = row.config.plugins[1].config
    assert.deepEqual(office.config, { maxImages: 5, activationSkills: ['custom-office', 'office',
      'artifact-documents', 'artifact-spreadsheets', 'artifact-presentations'] })
    assert.deepEqual(document.config, { activationSkills: ['office',
      'artifact-documents', 'artifact-spreadsheets', 'artifact-presentations'] })
    assert.deepEqual(custom.config, { maxImages: 2, activationSkills: ['team-doc',
      'artifact-documents', 'artifact-spreadsheets', 'artifact-presentations'] })
    assert.deepEqual(other, { id: 'other', name: '@example/untouched', config: { enabled: false } })
    assert.equal(row.config.title, row.id.slice('preset-'.length))
  }
})

test('a non-bundled remote plugin remains user-installable and preserves activation on restart', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-optional-install-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const file = join(profile, 'package.json'), remote = '@eduwork/dsh-remote-access'
  const options = { profile, bundles: ['synthetic-core'], optionalBundles: [], patches: [] }
  await writeNativeProfile(options)
  const fresh = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(!fresh.dsh.profile.bundles.includes(remote))
  for (const enabled of [true, false]) {
    fresh.dependencies = { [remote]: '0.1.1' }
    fresh.dsh.profile.bundles = enabled ? [remote] : []
    await writeFile(file, JSON.stringify(fresh))
    await writeNativeProfile(options);await writeNativeProfile(options)
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.dependencies[remote], '0.1.1')
    assert.equal(saved.dsh.profile.bundles.includes(remote), enabled)
  }
})

for (const bundle of ['@eduwork/dsh-annotation', '@eduwork/dsh-side-chat', '@eduwork/dsh-remote-access', '@eduwork/dsh-decision'])
for (const existing of [false, true]) test(`optional npm bundle ${bundle} is provisioned once and stays disabled after restart (existing=${existing})`, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-optional-bundle-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const path = join(profile, 'package.json')
  const preferences = JSON.stringify([{ id: bundle.replace('@eduwork/dsh-', 'eduwork-'), disabled: true }])
  if (existing) {
    await writeFile(path, JSON.stringify({ dependencies: { 'synthetic-addon': '1.0.0' }, dsh: { profile: { bundles: ['synthetic-addon'] } }, eduwork: { unrelated: true } }))
    await writeFile(join(profile, 'cordis.patch.yml'), preferences)
  }
  const options = { profile, bundles: ['synthetic-core', bundle], optionalBundles: [bundle], patches: [] }
  await writeNativeProfile(options)
  await writeNativeProfile(options)
  const installed = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(installed.dsh.profile.bundles.filter(value => value === bundle).length, 1)
  if (existing) {
    assert.ok(installed.dsh.profile.bundles.includes('synthetic-addon'))
    assert.equal(installed.eduwork.unrelated, true)
    assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), preferences)
  }
  // The native plugin manager disables a whole bundle by removing activation.
  installed.dsh.profile.bundles = installed.dsh.profile.bundles.filter(value => value !== bundle)
  await writeFile(path, JSON.stringify(installed))
  await writeNativeProfile(options)
  await writeNativeProfile(options)
  assert.ok(!JSON.parse(await readFile(path, 'utf8')).dsh.profile.bundles.includes(bundle))
})

for (const bundle of ['@eduwork/dsh-annotation', '@eduwork/dsh-side-chat', '@eduwork/dsh-remote-access', '@eduwork/dsh-decision'])
for (const enabled of [false, true]) test(`a prior manual ${bundle} install retains its activation (enabled=${enabled})`, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-manual-bundle-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const path = join(profile, 'package.json')
  await writeFile(path, JSON.stringify({ dependencies: { [bundle]: '0.1.0' }, dsh: { profile: { bundles: enabled ? [bundle] : [] } } }))
  const options = { profile, bundles: [bundle], optionalBundles: [bundle], patches: [] }
  await writeNativeProfile(options)
  await writeNativeProfile(options)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.dsh.profile.bundles.filter(value => value === bundle).length, enabled ? 1 : 0)
  assert.equal(saved.dependencies[bundle], '0.1.0')
})

for (const previous of ['fresh', 'existing-profile', 'enabled', 'disabled']) test(`opt-in bundle respects its native selection (${previous})`, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-opt-in-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const file = join(profile, 'package.json'), bundle = '@example/opt-in'
  if (previous !== 'fresh') await writeFile(file, JSON.stringify({
    dependencies: previous === 'existing-profile' ? {} : { [bundle]: '0.1.0' },
    dsh: { profile: { bundles: previous === 'enabled' ? [bundle] : [] } },
  }))
  const options = { profile, bundles: ['synthetic-core', bundle], optionalBundles: [bundle], disabledByDefaultBundles: [bundle], patches: [] }
  await writeNativeProfile(options); await writeNativeProfile(options)
  let saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.dsh.profile.bundles.includes(bundle), previous === 'enabled')
  assert.ok(saved.eduwork.optionalBundles.includes(bundle))
  for (const enabled of [true, false]) {
    saved.dsh.profile.bundles = saved.dsh.profile.bundles.filter(name => name !== bundle)
    if (enabled) saved.dsh.profile.bundles.push(bundle)
    await writeFile(file, JSON.stringify(saved))
    await writeNativeProfile(options); await writeNativeProfile(options)
    saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.dsh.profile.bundles.includes(bundle), enabled)
  }
})

test('a default-disabled policy cannot silently disable a core or missing bundle', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-opt-in-invalid-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  await assert.rejects(writeNativeProfile({ profile, bundles: ['core'], optionalBundles: [], disabledByDefaultBundles: ['core'], patches: [] }), /must be optional/)
})

test('literature fork migrates the bundle without losing source preferences or disabled tools', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-literature-migrate-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const manifestPath = join(profile, 'package.json')
  const preferencesPath = join(profile, 'cordis.patch.yml')
  const preferences = JSON.stringify([
    { id: 'literature', config: { enabledSources: ['arxiv'], timeoutMs: 90000 } },
    { id: 'literature-dblp', disabled: true },
    { id: 'tool-literature', disabled: true },
  ])
  await writeFile(manifestPath, JSON.stringify({
    dependencies: { '@shlv/dsh-literature': '0.1.2', 'synthetic-addon': '1.0.0' },
    dsh: { profile: { bundles: ['@shlv/dsh-literature', 'synthetic-addon'] } },
  }))
  await writeFile(preferencesPath, preferences)
  const options = { profile, bundles: ['@eduwork/dsh-literature'], patches: [] }
  await writeNativeProfile(options)
  const migrated = await readFile(manifestPath, 'utf8')
  assert.deepEqual(JSON.parse(migrated).dsh.profile.bundles, ['@eduwork/dsh-literature', 'synthetic-addon', '@eduwork/generated-profile'])
  assert.deepEqual(JSON.parse(migrated).dependencies, { 'synthetic-addon': '1.0.0' })
  assert.equal(await readFile(preferencesPath, 'utf8'), preferences)
  await writeNativeProfile(options)
  assert.equal(await readFile(manifestPath, 'utf8'), migrated)
  assert.equal(await readFile(preferencesPath, 'utf8'), preferences)
})

test('literature respects whole-bundle disablement before and after migration', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-literature-disabled-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const path = join(profile, 'package.json')
  const options = { profile, bundles: ['@eduwork/dsh-literature'], patches: [] }
  // A fresh installation has the maintained bundle enabled.
  await writeNativeProfile(options)
  assert.ok(JSON.parse(await readFile(path)).dsh.profile.bundles.includes('@eduwork/dsh-literature'))
  // Both an old disabled profile and a later UI disable are represented by an
  // existing list without the bundle. Restart must retain that choice.
  for (const dependencies of [{ '@shlv/dsh-literature': '0.1.2' }, {}]) {
    await writeFile(path, JSON.stringify({ dependencies, dsh: { profile: { bundles: [] } } }))
    await writeNativeProfile(options)
    await writeNativeProfile(options)
    assert.deepEqual(JSON.parse(await readFile(path)).dsh.profile.bundles, ['@eduwork/generated-profile'])
  }
})

test('schedule migrates explicit activation once and preserves disabled bundle thereafter', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-schedule-'))
  const options = { profile, bundles: [], patches: [], migrateSchedule: true }
  await writeFile(join(profile, 'cordis.patch.yml'), '[{"id":"schedule","disabled":false,"config":{"keep":1}},{"id":"ui-schedule","disabled":true}]')
  await writeNativeProfile(options)
  const path = join(profile, 'package.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(manifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-schedule-bundle'))
  const patches = JSON.parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'))
  assert.equal(patches.findLast(row => row.id === 'schedule').config.keep, 1)
  assert.equal(patches.findLast(row => row.id === 'ui-schedule').disabled, true)
  manifest.dsh.profile.bundles = []
  await writeFile(path, JSON.stringify(manifest))
  await writeNativeProfile(options)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-schedule-bundle'), false)
})

test('new schedule bundle stays optional for an untouched profile', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-schedule-off-'))
  await writeNativeProfile({ profile, bundles: [], patches: [], migrateSchedule: true })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dsh.profile.bundles, ['@eduwork/generated-profile'])
})

test('legacy preset identities, ordering and activation survive without rewriting source', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-legacy-presets-'))
  const directory = join(home, '.agent-presets', 'synthetic')
  await mkdir(directory, { recursive: true })
  const source = '[{"name":"./local.js","config":{"keep":true}},{"group":true,"config":[{"name":"./nested.js","disabled":true}]}]'
  await writeFile(join(directory, 'agent.cordis.yml'), source)
  await writeFile(join(directory, 'preset.yml'), '{"name":"测试模式","order":9}')
  await writeFile(join(home, 'settings.yaml'), '{"chatecnu-brand":{"enabledOptionalPresets":["minimal"]}}')
  const rows = await legacyPresetPatches(home, JSON.parse)
  assert.deepEqual(rows.slice(0, 2), [{ id: 'preset-minimal', disabled: false }, { id: 'preset-cordis', disabled: true }])
  const custom = rows[2].insert[0]
  assert.equal(custom.config.id, 'synthetic'); assert.equal(custom.config.order, 9)
  assert.equal(custom.config.name, '测试模式'); assert.match(custom.config.plugins[0].name, /^file:.*local.js$/)
  assert.match(custom.config.plugins[1].config[0].name, /^file:.*nested.js$/)
  assert.equal(custom.config.plugins[1].config[0].disabled, true)
  assert.equal(await readFile(join(directory, 'agent.cordis.yml'), 'utf8'), source)
  assert.equal((await legacyPresetPatches(home, JSON.parse))[2].insert[0].id, custom.id)
})

test('native product onboarding and optional presets use defaults below user choices', () => {
  const rows = nativeEntryIds([{ insert: [{ id: 'eduwork-brand-settings', config: { manageOptionalPresets: true, upstreamWelcomeNoticeVersion: 'reviewed' } }] }])
  assert.deepEqual(rows.slice(0, 3), [
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: 'reviewed' } },
    { id: 'preset-minimal', disabled: true }, { id: 'preset-cordis', disabled: true },
  ])
})

test('desktop notification preferences retain their namespace in the native profile', () => {
  const patches = [{ insert: [{ id: 'eduwork-desktop-services', name: '@eduwork/desktop-services', config: { notifications: { enabled: false, preview: true } } }] }]
  assert.deepEqual(nativeEntryIds(patches)[0].insert[0], { id: 'eduwork-notifications', name: '@eduwork/desktop-services', config: { enabled: false, preview: true } })
  assert.equal(patches[0].insert[0].id, 'eduwork-desktop-services')
})

test('regenerating deployment defaults never replaces saved native preferences', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-native-profile-'))
  const options = { profile, bundles: ['@deepseek-ai/dsh-base'], patches: [{ insert: [
    { id: 'eduwork-brand-settings', name: 'synthetic', config: { visualStyle: 'dsh' } },
  ] }] }
  await writeNativeProfile(options)
  const manifestPath = join(profile, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dependencies = { 'synthetic-addon': '1.2.3' }
  manifest.dsh.profile.bundles.push('synthetic-addon')
  await writeFile(manifestPath, JSON.stringify(manifest))
  const preferences = JSON.stringify([{ id: 'chatecnu-brand', config: { visualStyle: 'ecnu-liwa' } }])
  await writeFile(join(profile, 'cordis.patch.yml'), preferences)
  options.patches[0].insert[0].config.product = { name: 'Updated product name' }
  await writeNativeProfile(options)
  const saved = JSON.parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'))
  assert.equal(saved[0].config.visualStyle, 'ecnu-liwa')
  assert.equal(saved[0].config.product.name, 'Updated product name')
  const updatedManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.deepEqual(updatedManifest.dependencies, manifest.dependencies)
  assert.deepEqual(updatedManifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'synthetic-addon', '@eduwork/generated-profile'])
  const bundle = JSON.parse(await readFile(join(profile, 'node_modules/@eduwork/generated-profile/cordis.patch.yml'), 'utf8'))
  assert.equal(bundle[0].insert[0].id, 'chatecnu-brand')
  assert.equal(bundle[0].insert[0].config.product.name, 'Updated product name')
})

test('copied deployment paths follow a move while personal preferences survive', () => {
  const previous = { path: '/old/skills', policy: { enabled: true, retired: 1 }, limit: 3 }
  const next = { path: '/new/skills', policy: { enabled: false }, limit: 4 }
  const saved = { ...structuredClone(previous), limit: 7, theme: 'red' }
  assert.deepEqual(rebaseNativeConfig(previous, next, saved), { ...next, limit: 7, theme: 'red' })
})

test('a product row that appears or goes rebases a configuration saved without it or with its defaults', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-native-added-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const remote = config => config ? [{ id: 'eduwork-remote-access', name: '@eduwork/dsh-remote-access', config }] : []
  const write = organization => writeNativeProfile({ profile, bundles: [], patches: remote(organization && { organization }) })
  const preferences = async () => JSON.parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'))
  await write()
  // The user saved their own relay before the organization's configuration offered one.
  const personal = { enabled: true, relay: 'https://relay.example', hostName: 'Lab PC' }
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify(remote(personal)))
  const first = { relay: 'https://first.example.edu/', oidcProfileId: 'university' }
  await write(first)
  assert.deepEqual(await preferences(), remote({ organization: first, ...personal }))
  // Withdrawn, the organization's relay leaves the saved configuration; another one replaces it.
  await write()
  assert.deepEqual(await preferences(), remote(personal))
  const second = { relay: 'https://second.example.edu/', oidcProfileId: 'university' }
  await write(second)
  assert.deepEqual(await preferences(), remote({ organization: second, ...personal }))
})

test('interrupted default rebases finish before a second move without losing preferences', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-native-interrupted-'))
  const patches = path => [{ insert: [{ id: 'synthetic', name: 'synthetic', config: { path } }] }]
  await writeNativeProfile({ profile, bundles: [], patches: patches('/first') })
  const bundlePath = join(profile, 'node_modules/@eduwork/generated-profile/cordis.patch.yml')
  const saved = path => JSON.stringify([{ id: 'synthetic', config: { path, personal: 7 } }])
  const pending = { schemaVersion: 1, beforeBundle: await readFile(bundlePath, 'utf8'), afterBundle: JSON.stringify(patches('/second')),
    beforePreferences: saved('/first'), afterPreferences: saved('/second') }
  await writeFile(join(profile, 'cordis.patch.yml'), pending.afterPreferences)
  await writeFile(join(profile, '.eduwork-profile-update.json'), JSON.stringify(pending))
  await writeNativeProfile({ profile, bundles: [], patches: patches('/third') })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'))[0].config, { path: '/third', personal: 7 })
  await assert.rejects(access(join(profile, '.eduwork-profile-update.json')))
})

test('a generated bundle cannot escape through an unmanaged module junction', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'eduwork-native-link-'))
  const foreign = await mkdtemp(join(tmpdir(), 'eduwork-native-foreign-'))
  await symlink(foreign, join(profile, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(writeNativeProfile({ profile, bundles: [], patches: [] }), /unmanaged link/)
  await assert.rejects(access(join(foreign, '@eduwork')))
})

test('a damaged migration receipt cannot silently suppress recovery', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-settings-receipt-'))
  await writeFile(join(home, '.eduwork-settings-migration.json'), '{}')
  await assert.rejects(stageLegacySettings(home), /Invalid settings migration receipt/)
})

test('an interrupted migration retries, preserves newer edits and keeps original settings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-settings-recovery-'))
  const original = JSON.stringify({ 'chatecnu-brand': { visualStyle: 'dsh' },
    'eduwork-concurrency': { maxParallelSubagents: 4 }, other: { preserved: true } })
  await writeFile(join(home, 'settings.yaml'), original)
  const migration = await stageLegacySettings(home)
  await assert.rejects(access(join(home, 'settings.yaml')))
  let fail = true
  const state = { 'chatecnu-brand': {}, 'eduwork-concurrency': {} }
  const ctx = { settings: {
    describe: () => Object.entries(state).map(([ns, user]) => ({ ns, user, revision: 0 })),
    update: async (ns, value) => { if (fail && ns === 'eduwork-concurrency') throw new Error('synthetic disk failure'); state[ns] = value },
  } }
  await assert.rejects(importLegacySettings(ctx, migration, JSON.parse), /disk failure/)
  await assert.rejects(access(migration.receipt))
  assert.equal(await readFile(migration.source, 'utf8'), original)
  state['chatecnu-brand'].visualStyle = 'ecnu-liwa'
  fail = false
  assert.deepEqual(await stageLegacySettings(home), migration)
  const result = await importLegacySettings(ctx, migration, JSON.parse)
  assert.equal(state['chatecnu-brand'].visualStyle, 'ecnu-liwa')
  assert.deepEqual(state['eduwork-concurrency'], { maxConcurrentRequests: 5 })
  assert.deepEqual(result.retained, ['other'])
  assert.equal(await stageLegacySettings(home), null)
  assert.equal(await readFile(migration.source, 'utf8'), original)
})

test('a failed product plugin cannot silently consume its legacy settings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-settings-unavailable-'))
  await writeFile(join(home, 'settings.yaml'), JSON.stringify({ 'dsh-knowledge-studio': { maxFiles: 200 } }))
  const migration = await stageLegacySettings(home)
  await assert.rejects(importLegacySettings({ settings: { describe: () => [] } }, migration, JSON.parse), /did not activate/)
  await assert.rejects(access(migration.receipt))
  assert.equal(JSON.parse(await readFile(migration.source, 'utf8'))['dsh-knowledge-studio'].maxFiles, 200)
})

test('previous upstream partial imports are recoverable without rewriting the backup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-settings-upstream-'))
  const original = '{"chatecnu-skills":{"disabled":["synthetic"]}}'
  await writeFile(join(home, 'settings.yaml.imported'), original)
  const migration = await stageLegacySettings(home)
  let received
  await importLegacySettings({ settings: { describe: () => [{ ns: 'chatecnu-skills', user: {} }], update: async (_ns, value) => { received = value } } }, migration, JSON.parse)
  assert.deepEqual(received, { disabled: ['synthetic'] })
  assert.equal(await readFile(migration.source, 'utf8'), original)
})
