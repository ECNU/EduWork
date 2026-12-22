// Automated verification of EduWork's public institution extension seams (Issue #122).
// Proves that an external plugin without any real-school code or data attaches via
// public interfaces, enforces permission/data boundaries, and unloads cleanly
// without degrading public core functionality.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

import { SourceRegistry } from '../dsh-plugins/calendar/lib/sources.js'
import { inspectDataset } from '../packages/dsh-academic-calendar/lib/model.js'
import { serviceReadAllowed } from '../packages/dsh-oidc/src/host/service-authorization.js'
import { normalizeEnterpriseProfile, publicProfile } from '../packages/dsh-oidc/src/host/profile.js'
import { productOptionalBundlePolicy, selectOptionalProductBundles } from '../scripts/optional-product-bundles.mjs'
import {
  EXAMPLE_PROFILE_ID,
  EXAMPLE_SERVICE_URL,
  EXAMPLE_UNIVERSITY_CALENDAR,
  apply as applyExampleInstitutionPlugin,
  registerExampleAccountSlots,
} from './fixtures/example-institution-plugin/index.js'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const runtime = process.env.EDUWORK_TEST_RUNTIME

function createStandaloneCalendarCore() {
  const storedEvents = new Map()
  const personalNotes = new Map()
  const keyOf = (source, uid) => `${source}\0${uid}`
  const registry = new SourceRegistry(
    async (batch, guard) => {
      if (!guard.isCurrent()) return { applied: 0, moved: 0, cancelled: 0, unattributable: [] }
      if (batch.complete) {
        for (const [key, row] of [...storedEvents.entries()]) {
          if (row.source === batch.source) storedEvents.delete(key)
        }
      }
      for (const event of batch.events) {
        storedEvents.set(keyOf(batch.source, event.uid), { ...event, source: batch.source })
      }
      return { applied: batch.events.length, moved: 0, cancelled: 0, unattributable: [] }
    },
    () => {},
    async (source, guard) => {
      if (!guard.isCurrent()) return { removedEvents: 0 }
      let removedEvents = 0
      for (const [key, row] of [...storedEvents.entries()]) {
        if (row.source === source) { storedEvents.delete(key); removedEvents += 1 }
      }
      return { removedEvents }
    },
  )
  const annotations = new Map()
  const listeners = new Map()
  const disposers = []

  const calendar = {
    registerSource: config => registry.register(config),
    sourceStatuses: () => registry.statuses(),
    agentApply: (source, batch) => registry.agentApply(source, batch),
    registerAnnotations(provider) {
      annotations.set(provider.id, provider)
      return Object.freeze({ dispose: () => annotations.delete(provider.id) })
    },
    annotationIds: () => [...annotations.keys()],
    putManualEvent(event) {
      storedEvents.set(keyOf('manual', event.uid), { ...event, source: 'manual' })
    },
    putNote(source, uid, text) {
      personalNotes.set(keyOf(source, uid), text)
    },
    getNote: (source, uid) => personalNotes.get(keyOf(source, uid)),
    visibleEvents() {
      return [...storedEvents.values()].filter(row => !row.source.startsWith('sync:') || registry.isRegistered(row.source))
    },
  }

  const ctx = {
    calendar,
    get: name => (name === 'calendar' ? calendar : ctx[name]),
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    emit(event, payload) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
    },
    effect(setup) {
      disposers.push(setup())
    },
    disposeEffects() {
      while (disposers.length) disposers.pop()?.()
    },
  }

  return { ctx, calendar, registry }
}

function createSlotHost() {
  const registered = new Map()
  return {
    register(meta, renderer) {
      registered.set(meta.name, { meta, renderer })
      return () => {
        if (registered.get(meta.name)?.meta.id === meta.id) registered.delete(meta.name)
      }
    },
    renderSlot(name, props, { fallback = null } = {}) {
      const entry = registered.get(name)
      return entry ? entry.renderer(props) : fallback
    },
  }
}

test('example institution plugin injects calendar data through public seams and unloads without affecting personal core', async () => {
  const { ctx, calendar } = createStandaloneCalendarCore()
  // Public core works standalone before any institution plugin is installed.
  calendar.putManualEvent({ uid: 'campus-open-day', title: '个人日程（同名 UID）', start: '2026-09-14T19:00' })
  assert.equal(calendar.visibleEvents().length, 1)

  const extension = applyExampleInstitutionPlugin(ctx, { initialAccount: 'student-a' })
  await extension.pending()

  const visible = calendar.visibleEvents()
  assert.equal(visible.length, 3, 'manual event + synthetic academic calendar event + timetable event')
  assert.equal(visible.filter(row => row.source === 'manual').length, 1)
  const managedSources = visible.filter(row => row.source.startsWith('sync:'))
  assert.equal(managedSources.length, 2)
  assert.deepEqual(calendar.annotationIds(), ['example-university-2026-2027'])

  // User attaches personal note to a managed lesson.
  const lesson = managedSources.find(row => row.uid === 'ex-math-w7')
  assert.ok(lesson)
  calendar.putNote(lesson.source, lesson.uid, '保留个人复习笔记')

  // Permission & data isolation boundaries hold:
  assert.throws(() => calendar.registerSource({ provider: 'bad', account: 'a', feed: 'b', fetch: async () => {} }), /belongs to the data plugin/)
  assert.throws(() => calendar.agentApply(lesson.source, { complete: true, events: [] }), /source_agent_write_denied/)

  // Unload / disable the external plugin: managed data disappears, personal core stays intact.
  ctx.disposeEffects()
  assert.deepEqual(calendar.annotationIds(), [])
  assert.deepEqual(calendar.sourceStatuses(), [])
  assert.deepEqual(calendar.visibleEvents().map(row => ({ source: row.source, uid: row.uid })), [
    { source: 'manual', uid: 'campus-open-day' },
  ])
  assert.equal(calendar.getNote(lesson.source, lesson.uid), '保留个人复习笔记')

  // Public core continues accepting personal writes after plugin unload.
  calendar.putManualEvent({ uid: 'post-unload', title: '卸载后新建个人日程', start: '2026-11-01T10:00' })
  assert.equal(calendar.visibleEvents().length, 2)

  // Fallback calendar mounts cleanly even when optional `events` is omitted from calendarDataset.
  const withoutEvents = structuredClone(EXAMPLE_UNIVERSITY_CALENDAR)
  delete withoutEvents.events
  const noEventsCore = createStandaloneCalendarCore()
  const noEventsExt = applyExampleInstitutionPlugin(noEventsCore.ctx, { calendarDataset: withoutEvents })
  await noEventsExt.pending()
  assert.deepEqual(noEventsCore.calendar.annotationIds(), ['example-university-2026-2027'])
  assert.equal(noEventsCore.calendar.sourceStatuses().length, 1)
  noEventsCore.ctx.disposeEffects()
})

test('OIDC account lifecycle, host-only read authorization, and client account slots isolate institution state', async () => {
  // 1. Enterprise profile normalization & public projection expose zero secrets.
  const profile = normalizeEnterpriseProfile({
    schemaVersion: 'dsh-oidc/v1alpha1',
    id: EXAMPLE_PROFILE_ID,
    displayName: 'Example University',
    organization: 'Example University',
    brand: { productName: 'Example Campus', primaryColor: '#2457a6', supportURL: 'https://campus.example.edu/help' },
    oidc: {
      issuer: 'https://id.example.edu',
      clientId: 'replace-with-example-client-id',
      scopes: ['openid', 'profile'],
    },
  })
  const projected = publicProfile(profile)
  assert.equal(projected.id, EXAMPLE_PROFILE_ID)
  assert.equal(projected.credentialRef, '')
  assert.equal('oidc' in projected, false, 'public projection omits OIDC client config and tokens')

  // 2. Host-only read authorization allows exact HTTPS GET and rejects drift/mutation/HTTP.
  const approved = { serviceURL: EXAMPLE_SERVICE_URL }
  assert.equal(serviceReadAllowed(profile, new URL(EXAMPLE_SERVICE_URL), { method: 'GET' }, approved), true)
  assert.equal(serviceReadAllowed(profile, new URL(EXAMPLE_SERVICE_URL), { method: 'POST' }, approved), false)
  assert.equal(serviceReadAllowed(profile, new URL(EXAMPLE_SERVICE_URL), { method: 'GET', body: 'x' }, approved), false)
  assert.equal(serviceReadAllowed(profile, new URL(`${EXAMPLE_SERVICE_URL}?extra=1`), { method: 'GET' }, approved), false)
  assert.equal(serviceReadAllowed(profile, new URL('http://campus.example.edu/api/v1/timetable'), { method: 'GET' }, approved), false)
  assert.equal(serviceReadAllowed(profile, new URL('https://foreign.example.org/api/v1/timetable'), { method: 'GET' }, approved), false)

  // 3. OIDC account changes switch/deactivate timetable handles per stable accountID.
  const { ctx, calendar } = createStandaloneCalendarCore()
  let currentAccountID = 'student-a'
  let resolveDelayedIdentity = null
  let holdIdentity = false
  ctx.oidcAccounts = {
    async accountIdentity(id) {
      assert.equal(id, EXAMPLE_PROFILE_ID)
      if (holdIdentity) {
        await new Promise(resolve => { resolveDelayedIdentity = resolve })
      }
      return { profileID: id, accountID: currentAccountID }
    },
  }
  const extension = applyExampleInstitutionPlugin(ctx)
  await extension.pending()

  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'connected' })
  await extension.pending()
  assert.ok(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'))

  // Sign-out hides student-a's managed timetable without deleting public calendar data.
  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'signed_out' })
  assert.equal(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), false)
  assert.ok(calendar.visibleEvents().some(row => row.uid === 'campus-open-day'))

  // Delayed accountIdentity() from an earlier connected event must not resurrect a signed-out timetable.
  holdIdentity = true
  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'connected' })
  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'signed_out' })
  holdIdentity = false
  resolveDelayedIdentity?.()
  await extension.pending()
  assert.equal(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), false)

  // Account switch with authorizationChanged hides student-a immediately while accountIdentity() is pending, then loads student-b.
  currentAccountID = 'student-a'
  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'connected' })
  await extension.pending()
  assert.ok(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'))

  holdIdentity = true
  currentAccountID = 'student-b'
  ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'connected', authorizationChanged: true })
  assert.equal(
    calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'),
    false,
    'previous account timetable must hide immediately when authorizationChanged is true',
  )
  holdIdentity = false
  resolveDelayedIdentity?.()
  await extension.pending()
  assert.equal(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), false)
  assert.ok(calendar.visibleEvents().some(row => row.uid === 'ex-phys-w7'))

  // 4. Client account slots render institution card when installed and fall back when unloaded.
  const slots = createSlotHost()
  const defaultContent = { kind: 'public-default-check-button' }
  const beforeMenu = slots.renderSlot('oidc.account.menu.details', { profile: projected, status: { state: 'connected' }, defaultContent }, { fallback: defaultContent })
  assert.deepEqual(beforeMenu, defaultContent)

  const disposeSlots = registerExampleAccountSlots(slots)
  const mountedMenu = slots.renderSlot('oidc.account.menu.details', { profile: projected, status: { state: 'connected' }, defaultContent }, { fallback: defaultContent })
  assert.equal(mountedMenu.kind, 'example-institution-menu-card')
  assert.equal(mountedMenu.connected, true)
  const mountedFooter = slots.renderSlot('oidc.account.footer.details', { profile: projected, status: { state: 'connected' } }, { fallback: null })
  assert.equal(mountedFooter.kind, 'example-institution-footer-badge')

  // Unloading the client plugin restores public fallbacks immediately.
  disposeSlots()
  assert.deepEqual(
    slots.renderSlot('oidc.account.menu.details', { profile: projected, status: { state: 'connected' }, defaultContent }, { fallback: defaultContent }),
    defaultContent,
  )
  assert.equal(
    slots.renderSlot('oidc.account.footer.details', { profile: projected, status: { state: 'connected' } }, { fallback: null }),
    null,
  )
  ctx.disposeEffects()
})

test('optional bundle policy and institution-free example stay decoupled from real institution artifacts', async () => {
  // Public optional bundle policy refuses unlisted external institution package defaults.
  const locks = [{ name: '@eduwork/dsh-annotation' }, { name: '@example/dsh-institution-overlay' }]
  assert.throws(() => productOptionalBundlePolicy(locks, { '@example/dsh-institution-overlay': true }), /Unknown or unpublished extension default/)
  const policy = productOptionalBundlePolicy(locks)
  assert.deepEqual(policy.optionalBundles, ['@eduwork/dsh-annotation'])
  const selected = selectOptionalProductBundles({ locks, ...policy, excluded: [], dependencyLock: { packages: {} } })
  assert.deepEqual(selected.optionalBundles, ['@eduwork/dsh-annotation'])

  // Example calendar fixture satisfies strict dataset validation with zero warnings.
  const inspection = inspectDataset(EXAMPLE_UNIVERSITY_CALENDAR)
  assert.equal(inspection.ok, true)
  assert.deepEqual(inspection.errors, [])
  assert.deepEqual(inspection.warnings, [])

  // Example fixture and proposal contain zero real-institution domains or package IDs.
  for (const rel of [
    'tests/fixtures/example-institution-plugin/index.js',
    'docs/proposals/institution-extension-seam/README.md',
    'docs/proposals/institution-extension-seam/README_EN.md',
  ]) {
    const content = await readFile(join(repoRoot, rel), 'utf8')
    assert.doesNotMatch(content, /chat\.ecnu\.edu\.cn|institution-ecnu|oidc-ecnu-web|华东师范大学/i, rel)
  }
})

test('example institution plugin binds academicCalendar reactively via ctx.inject on late activation', async () => {
  const { ctx, calendar } = createStandaloneCalendarCore()
  const injectCallbacks = []
  ctx.inject = (deps, callback) => {
    injectCallbacks.push({ deps, callback })
    if (deps.includes('calendar')) callback({ calendar, effect: ctx.effect })
  }

  // Starts with calendar fallback before academicCalendar is mounted.
  const extension = applyExampleInstitutionPlugin(ctx, { initialAccount: 'student-a' })
  await extension.pending()
  const academicInject = injectCallbacks.find(entry => entry.deps.includes('academicCalendar'))
  assert.ok(academicInject, 'example plugin must subscribe to academicCalendar via ctx.inject')
  assert.equal(calendar.annotationIds().length, 1)
  assert.equal(calendar.sourceStatuses().length, 2)

  // Late activation of academicCalendar upgrades dataset & timetable handles reactively.
  let datasetDisposed = false
  let subDisposed = false
  const appliedSubSnapshots = []
  const innerDisposers = []
  const fakeAcademicCalendar = {
    async registerDataset(payload) {
      assert.equal(payload.id, 'example-university-2026-2027')
      return {
        dispose() { datasetDisposed = true },
      }
    },
    openSubscription({ kind, identity }) {
      assert.equal(kind, 'timetable')
      assert.equal(identity.account, 'student-a')
      return {
        source: `sync:fake:${identity.account}`,
        setActive() {},
        beginUpdate() {
          return {
            async apply(snapshot) {
              appliedSubSnapshots.push(snapshot)
              return { state: 'ready', source: `sync:fake:${identity.account}` }
            },
            fail() {},
          }
        },
        dispose() { subDisposed = true },
      }
    },
  }
  academicInject.callback({
    academicCalendar: fakeAcademicCalendar,
    effect(setup) { innerDisposers.push(setup()) },
  })
  await extension.pending()

  assert.deepEqual(calendar.annotationIds(), [], 'fallback annotations disposed once academicCalendar mounts')
  assert.deepEqual(calendar.sourceStatuses(), [], 'fallback calendar sources disposed once academicCalendar mounts')
  assert.equal(appliedSubSnapshots.length, 1)
  assert.equal(appliedSubSnapshots[0].data.institution, 'example-university')

  // Unloading academicCalendar disposes only academicCalendar-backed handles cleanly.
  while (innerDisposers.length) innerDisposers.pop()?.()
  assert.equal(datasetDisposed, true)
  assert.equal(subDisposed, true)
  ctx.disposeEffects()
})

test('example institution plugin guards sign-out before late inject, mount rejections without unhandledRejection, and reactive oidcAccounts lifecycle', async () => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    // 1. Sign-out before fallback mount settles must not be resurrected by late academicCalendar or calendar inject.
    {
      const { ctx, calendar } = createStandaloneCalendarCore()
      const injectCallbacks = []
      let releaseFallbackApply
      const originalRegisterSource = calendar.registerSource
      calendar.registerSource = config => {
        const handle = originalRegisterSource(config)
        if (config.feed !== 'academic-calendar') return handle
        return {
          ...handle,
          apply: async batch => {
            await new Promise(resolve => { releaseFallbackApply = resolve })
            return handle.apply(batch)
          },
        }
      }
      ctx.inject = (deps, callback) => {
        injectCallbacks.push({ deps, callback })
        if (deps.includes('calendar')) callback({ calendar, effect: ctx.effect })
      }
      const extension = applyExampleInstitutionPlugin(ctx, { initialAccount: 'student-a' })
      // Emit signed_out while fallback mount is still pending (timetableHandles.size === 0).
      ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'signed_out' })
      releaseFallbackApply?.()
      await extension.pending()
      assert.equal(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), false)

      const academicInject = injectCallbacks.find(entry => entry.deps.includes('academicCalendar'))
      const openedTimetables = []
      academicInject.callback({
        academicCalendar: {
          async registerDataset() { return { dispose() {} } },
          openSubscription(opts) {
            openedTimetables.push(opts)
            return { source: 'sync:fake', setActive() {}, beginUpdate: () => ({ async apply() { return { state: 'ready' } }, fail() {} }), dispose() {} }
          },
        },
        effect() {},
      })
      await extension.pending()
      assert.deepEqual(openedTimetables, [], 'late academicCalendar inject must not resurrect signed-out initialAccount')
      ctx.disposeEffects()
    }

    // 2. Rejected registerDataset / fallback apply emits zero unhandledRejections and leaks no handles;
    //    mounting + unmounting academicCalendar during pending fallback apply mounts no dangling annotations.
    {
      const { ctx, calendar } = createStandaloneCalendarCore()
      const injectCallbacks = []
      let failApply = true
      let releaseFallbackApply
      const originalRegisterSource = calendar.registerSource
      calendar.registerSource = config => {
        const handle = originalRegisterSource(config)
        if (config.feed !== 'academic-calendar') return handle
        return {
          ...handle,
          apply: async batch => {
            if (failApply) throw new Error('synthetic fallback failure')
            await new Promise(resolve => { releaseFallbackApply = resolve })
            return handle.apply(batch)
          },
        }
      }
      ctx.inject = (deps, callback) => {
        injectCallbacks.push({ deps, callback })
        if (deps.includes('calendar')) callback({ calendar, effect: ctx.effect })
      }
      const extension = applyExampleInstitutionPlugin(ctx)
      await extension.pending()
      assert.deepEqual(calendar.sourceStatuses(), [], 'failed fallback apply must dispose leaked source handle')
      assert.deepEqual(calendar.annotationIds(), [])

      // Late academicCalendar with rejecting registerDataset must not emit unhandledRejection.
      const academicInject = injectCallbacks.find(entry => entry.deps.includes('academicCalendar'))
      const academicDisposers = []
      academicInject.callback({
        academicCalendar: {
          async registerDataset() { throw new Error('synthetic registerDataset rejection') },
          openSubscription() { throw new Error('unused') },
        },
        effect(setup) { academicDisposers.push(setup()) },
      })
      await extension.pending()
      while (academicDisposers.length) academicDisposers.pop()?.()

      // Fallback apply racing academicCalendar mount+unmount must not attach dangling annotations.
      failApply = false
      const calInject = injectCallbacks.find(entry => entry.deps.includes('calendar'))
      calInject.callback({ calendar, effect: ctx.effect })
      academicInject.callback({
        academicCalendar: {
          async registerDataset() { return { dispose() {} } },
          openSubscription() { throw new Error('unused') },
        },
        effect(setup) { academicDisposers.push(setup()) },
      })
      while (academicDisposers.length) academicDisposers.pop()?.()
      releaseFallbackApply?.()
      await extension.pending()
      assert.deepEqual(calendar.annotationIds(), [], 'stale fallback apply must not mount annotations on disposed source')
      assert.deepEqual(calendar.sourceStatuses(), [])
      ctx.disposeEffects()
    }

    // 3. Reactive ctx.inject(['oidcAccounts']) syncs already-signed-in user without initialAccount and deactivates on unload.
    {
      const { ctx, calendar } = createStandaloneCalendarCore()
      const oidcDisposers = []
      const oidcService = {
        async accountIdentity(id) {
          assert.equal(id, EXAMPLE_PROFILE_ID)
          return { profileID: id, accountID: 'student-a' }
        },
      }
      ctx.inject = (deps, callback) => {
        if (deps.includes('calendar')) callback({ calendar, effect: ctx.effect })
        if (deps.includes('oidcAccounts')) {
          callback({
            oidcAccounts: oidcService,
            effect(setup) { oidcDisposers.push(setup()) },
          })
        }
      }
      const extension = applyExampleInstitutionPlugin(ctx)
      await extension.pending()
      assert.ok(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), 'startup oidcAccounts inject must sync existing signed-in user')

      while (oidcDisposers.length) oidcDisposers.pop()?.()
      assert.equal(calendar.visibleEvents().some(row => row.uid === 'ex-math-w7'), false, 'unloading oidcAccounts must deactivate timetables')
      ctx.disposeEffects()
    }

    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [], `Unexpected unhandledRejection(s): ${unhandled.map(String).join('; ')}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('dsh-remote-access organization relay boundary remains distribution-driven and isolated from public core', async () => {
  const [pluginSource, genericDist, desktopConfig] = await Promise.all([
    readFile(join(repoRoot, 'packages/dsh-remote-access/src/plugin.ts'), 'utf8'),
    readFile(join(repoRoot, 'config/distributions/generic.json'), 'utf8').then(JSON.parse),
    readFile(join(repoRoot, 'config/desktop/eduwork.jsonc'), 'utf8'),
  ])

  // Distribution-owned organization relay + OIDC profile config defaults to empty & off.
  assert.match(pluginSource, /enabled:\s*z\.boolean\(\)\.default\(false\)/)
  assert.match(pluginSource, /useOrganization:\s*z\.boolean\(\)\.default\(true\)/)
  assert.match(pluginSource, /organization:\s*z\.object\(\{\s*relay:\s*z\.string\(\)\.default\(''\),[\s\S]*?oidcProfileId:\s*z\.string\(\)\.default\(''\)/)
  assert.match(pluginSource, /identityToken\(profileID:\s*string\)/)
  assert.match(pluginSource, /'oidc\/accounts-changed'/)

  // Generic distribution carries zero hardcoded institution relay or org profile.
  assert.equal(genericDist.capabilities?.institution, false)
  assert.doesNotMatch(JSON.stringify(genericDist), /oidcProfileId|chat\.ecnu\.edu\.cn|institution-ecnu/i)

  // Desktop config template documents remoteAccess.oidcProfileId with synthetic example only.
  assert.match(desktopConfig, /remoteAccess\.oidcProfileId/)
  assert.doesNotMatch(desktopConfig, /chat\.ecnu\.edu\.cn|institution-ecnu/i)

  // Optional bundle policy allows excluding @eduwork/dsh-remote-access cleanly.
  const locks = [{ name: '@eduwork/dsh-annotation' }, { name: '@eduwork/dsh-remote-access' }]
  const policy = productOptionalBundlePolicy(locks)
  const selected = selectOptionalProductBundles({
    locks,
    ...policy,
    excluded: ['@eduwork/dsh-remote-access'],
    dependencyLock: { packages: {} },
  })
  assert.equal(selected.optionalBundles.includes('@eduwork/dsh-remote-access'), false)
})

test('full Cordis + CalendarService + AcademicCalendar end-to-end load, switch, unload and reload', { skip: !runtime }, async () => {
  const require = createRequire(join(runtime, 'package.json'))
  const runtimeParent = pathToFileURL(join(runtime, 'package.json')).href
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'zod' || specifier.startsWith('@deepseek-ai/')) {
        return nextResolve(specifier, { ...context, parentURL: runtimeParent })
      }
      return nextResolve(specifier, context)
    },
  })
  const root = await mkdtemp(join(tmpdir(), 'eduwork-seam-e2e-'))
  try {
    const [cordis, hub, storageJson, storageDomain, calendarMod, academicMod] = await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-storage'),
      load('@deepseek-ai/dsh-storage-json'),
      load('@deepseek-ai/dsh-storage-domain'),
      import('../dsh-plugins/calendar/lib/index.js'),
      import('../packages/dsh-academic-calendar/lib/index.js'),
    ])
    const ctx = new cordis.Context()
    try {
      await ctx.plugin(hub.default ?? hub)
      await ctx.plugin(storageJson, { root: join(root, 'storages') })
      await ctx.plugin(storageDomain, { backend: 'json' })
      await ctx.plugin(calendarMod.CalendarService)
      await ctx.plugin(academicMod.default)
      await ctx.academicCalendar.ready

      // Public core personal event works before institution plugin loads.
      await ctx.calendar.putEvent({ uid: 'personal-1', title: '公版个人日程', start: '2026-10-26T08:00' })
      assert.equal(ctx.calendar.snapshot().events.length, 1)

      // Mount external example institution plugin via standard Cordis lifecycle.
      let accountID = 'student-a'
      const oidcFiber = await ctx.plugin(oidcHost => {
        oidcHost.provide('oidcAccounts')
        oidcHost.set('oidcAccounts', {
          accountIdentity: async id => ({ profileID: id, accountID }),
        })
      })
      let pluginResult
      const fiber = await ctx.plugin(inner => {
        pluginResult = applyExampleInstitutionPlugin(inner, { initialAccount: 'student-a' })
      })
      await pluginResult.pending()

      // Verify academic calendar query, annotations, and timetable courses all work.
      assert.equal(ctx.academicCalendar.query({ from: '2026-09-14' }).days[0].week, 1)
      assert.equal(ctx.academicCalendar.query({ from: '2027-01-20' }).days[0].break.name, '寒假')
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university', account: 'student-a' }).length, 1)
      const dayOccurrences = ctx.calendar.occurrences({ from: '2026-10-26', to: '2026-10-26' }).occurrences
      assert.equal(dayOccurrences.length, 2, 'personal event + student-a linear algebra lesson')

      // Attach a personal note to the injected lesson; it must survive unload.
      const classOcc = dayOccurrences.find(item => item.title === '线性代数')
      assert.ok(classOcc)
      await ctx.calendar.putNote({ source: classOcc.source, uid: classOcc.uid, originalStart: classOcc.originalStart, text: '第一章习题' })

      // Sign-out event hides managed courses without disturbing personal schedule.
      ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'signed_out' })
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university' }).length, 0)
      assert.equal(ctx.calendar.occurrences({ from: '2026-10-26', to: '2026-10-26' }).occurrences.length, 1)

      // Account switch via real dsh-oidc { profileID, accountID } contract loads student-b without touching student-a.
      accountID = 'student-b'
      ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'connected', authorizationChanged: true })
      await pluginResult.pending()
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university', account: 'student-a' }).length, 0)
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university', account: 'student-b' }).length, 1)

      // Unload plugin completely; late setActive / account events must not throw.
      const oldSub = pluginResult.handles().timetableHandles.get('student-b')
      await fiber.dispose()
      assert.doesNotThrow(() => oldSub.setActive(false))
      assert.doesNotThrow(() => ctx.emit('oidc/accounts-changed', { profileID: EXAMPLE_PROFILE_ID, state: 'signed_out' }))
      assert.deepEqual(ctx.calendar.annotationChoices(), [])
      assert.equal(ctx.calendar.snapshot().events.length, 1)
      assert.equal(ctx.calendar.snapshot().events[0].uid, 'personal-1')
      assert.equal(ctx.calendar.notes({ source: classOcc.source, uid: classOcc.uid })[0].note.text, '第一章习题')

      // Reloading the plugin without initialAccount discovers the already-signed-in account via ctx.inject(['oidcAccounts'])
      // and deactivates cleanly when oidcAccounts unloads.
      const reloaded = await ctx.plugin(inner => {
        pluginResult = applyExampleInstitutionPlugin(inner)
      })
      await pluginResult.pending()
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university', account: 'student-b' }).length, 1)
      await oidcFiber.dispose()
      assert.equal(ctx.academicCalendar.courses({ institution: 'example-university' }).length, 0)
      await reloaded.dispose()

      // Late activation on real Cordis: load example plugin while only CalendarService is active, then mount AcademicCalendar.
      const lateCtx = new cordis.Context()
      try {
        await lateCtx.plugin(hub.default ?? hub)
        await lateCtx.plugin(storageJson, { root: join(root, 'late-storages') })
        await lateCtx.plugin(storageDomain, { backend: 'json' })
        await lateCtx.plugin(calendarMod.CalendarService)
        let lateResult
        const lateFiber = await lateCtx.plugin(inner => {
          lateResult = applyExampleInstitutionPlugin(inner, { initialAccount: 'student-a' })
        })
        await lateResult.pending()
        assert.equal(lateCtx.calendar.annotationChoices().length, 1)
        assert.equal(lateCtx.calendar.sourceStatuses().length, 2)
        await lateCtx.plugin(academicMod.default)
        await lateCtx.academicCalendar.ready
        await lateResult.pending()
        assert.equal(lateCtx.academicCalendar.query({ from: '2026-09-14' }).days[0].week, 1)
        assert.equal(lateCtx.academicCalendar.courses({ institution: 'example-university', account: 'student-a' }).length, 1)
        await lateFiber.dispose()
        assert.deepEqual(lateCtx.calendar.annotationChoices(), [])
        assert.equal(lateCtx.academicCalendar.courses({ institution: 'example-university' }).length, 0)
      } finally {
        await lateCtx.fiber.dispose()
      }

      // Corrupt cached feed payload in storage must not reject openSubscription().ready or block subsequent valid updates.
      const probeIdentity = { provider: 'example-university', account: 'corrupt-cache-user', feed: '2026-autumn' }
      const seedHandle = ctx.academicCalendar.openSubscription({ kind: 'timetable', identity: probeIdentity, label: '损坏缓存回归' })
      const sourceKey = seedHandle.source
      seedHandle.dispose()
      await ctx.academicCalendar.storage.table('feeds').put(sourceKey, { kind: 'timetable', data: { invalid: true } })
      const recovered = ctx.academicCalendar.openSubscription({ kind: 'timetable', identity: probeIdentity, label: '损坏缓存回归' })
      await assert.doesNotReject(recovered.ready)
      const outcome = await recovered.beginUpdate().apply({
        complete: true,
        data: { institution: 'example-university', dataset: { schemaVersion: 1, term: '2026-autumn', timeZone: 'Asia/Shanghai', courses: [] } },
      })
      assert.equal(outcome.state, 'ready')
      recovered.dispose()

      // Valid cached EXAMPLE_UNIVERSITY_CALENDAR + registerAnnotations() failure must reject ready,
      // leave no incomplete dataset record, and recover cleanly on retry without annotation.invalidate() TypeError.
      const calFailIdentity = { provider: 'example-university', account: 'public', feed: '2026-2027-reg-fail' }
      const calSeed = ctx.academicCalendar.openSubscription({ kind: 'calendar', identity: calFailIdentity, label: '示例大学校历注册失败回归' })
      await calSeed.apply({ complete: true, data: EXAMPLE_UNIVERSITY_CALENDAR })
      calSeed.dispose()
      const origRegisterAnnotations = ctx.calendar.registerAnnotations.bind(ctx.calendar)
      let failOnce = true
      ctx.calendar.registerAnnotations = provider => {
        if (failOnce) {
          failOnce = false
          throw new Error('simulated example-calendar registerAnnotations failure')
        }
        return origRegisterAnnotations(provider)
      }
      let calRetrySub
      try {
        calRetrySub = ctx.academicCalendar.openSubscription({ kind: 'calendar', identity: calFailIdentity, label: '示例大学校历注册失败回归' })
        await assert.rejects(calRetrySub.ready, /simulated example-calendar registerAnnotations failure/)
        assert.equal(ctx.academicCalendar.datasets.has(`subscription:${calRetrySub.source}`), false)
        assert.doesNotThrow(() => calRetrySub.setActive(true))
        assert.equal(ctx.academicCalendar.datasets.has(`subscription:${calRetrySub.source}`), true)
        assert.equal(ctx.academicCalendar.query({ from: '2026-09-14' }).days[0].week, 1)
      } finally {
        ctx.calendar.registerAnnotations = origRegisterAnnotations
        calRetrySub?.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }

    // Persistent Enable -> Disable -> Re-enable cycle across fresh Cordis restarts preserves personal events & course notes.
    const cycleRoot = join(root, 'cycle-storages')
    const bootStack = async () => {
      const c = new cordis.Context()
      await c.plugin(hub.default ?? hub)
      await c.plugin(storageJson, { root: cycleRoot })
      await c.plugin(storageDomain, { backend: 'json' })
      await c.plugin(calendarMod.CalendarService)
      await c.plugin(academicMod.default)
      await c.academicCalendar.ready
      return c
    }
    let persistedLessonRef
    // Round 1: Enable institution plugin, create personal event + personal course note.
    {
      const c1 = await bootStack()
      try {
        await c1.calendar.putEvent({ uid: 'cycle-personal-1', title: '启用期个人日程', start: '2026-10-26T08:00' })
        let ext
        await c1.plugin(inner => { ext = applyExampleInstitutionPlugin(inner, { initialAccount: 'student-a' }) })
        await ext.pending()
        assert.equal(c1.calendar.annotationChoices().length, 1)
        assert.equal(c1.academicCalendar.query({ from: '2026-09-14' }).days[0].week, 1)
        const lesson = c1.calendar.occurrences({ from: '2026-10-26', to: '2026-10-26' }).occurrences.find(item => item.title === '线性代数')
        assert.ok(lesson)
        persistedLessonRef = { source: lesson.source, uid: lesson.uid, originalStart: lesson.originalStart }
        await c1.calendar.putNote({ ...persistedLessonRef, text: '跨启停保留的课程笔记' })
      } finally {
        await c1.fiber.dispose()
      }
    }
    // Round 2: Disable institution plugin on same storage; personal event & course note remain intact and writable.
    {
      const c2 = await bootStack()
      try {
        assert.deepEqual(c2.calendar.annotationChoices(), [])
        assert.deepEqual(c2.academicCalendar.courses({ institution: 'example-university' }), [])
        assert.deepEqual(c2.calendar.snapshot().events.map(item => item.uid), ['cycle-personal-1'])
        assert.equal(c2.calendar.notes({ source: persistedLessonRef.source, uid: persistedLessonRef.uid })[0].note.text, '跨启停保留的课程笔记')
        await c2.calendar.putEvent({ uid: 'cycle-personal-2', title: '停用期新建个人日程', start: '2026-10-27T08:00' })
        assert.equal(c2.calendar.snapshot().events.length, 2)
      } finally {
        await c2.fiber.dispose()
      }
    }
    // Round 3: Re-enable institution plugin on same storage; institution data restores without duplicates and preserves personal data.
    {
      const c3 = await bootStack()
      try {
        let ext
        await c3.plugin(inner => { ext = applyExampleInstitutionPlugin(inner, { initialAccount: 'student-a' }) })
        await ext.pending()
        assert.equal(c3.calendar.annotationChoices().length, 1)
        assert.equal(c3.academicCalendar.query({ from: '2026-09-14' }).days[0].week, 1)
        assert.equal(c3.academicCalendar.courses({ institution: 'example-university', account: 'student-a' }).length, 1)
        const manualUids = c3.calendar.snapshot().events.filter(item => item.source === 'manual').map(item => item.uid).sort()
        assert.deepEqual(manualUids, ['cycle-personal-1', 'cycle-personal-2'])
        const restoredLessons = c3.calendar.occurrences({ from: '2026-10-26', to: '2026-10-26' }).occurrences.filter(item => item.title === '线性代数')
        assert.equal(restoredLessons.length, 1, 're-enabling must not duplicate course occurrences')
        assert.equal(c3.calendar.personalFor(persistedLessonRef).note.text, '跨启停保留的课程笔记')
      } finally {
        await c3.fiber.dispose()
      }
    }
  } finally {
    hooks.deregister()
    const target = resolve(root)
    assert.ok(target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith('eduwork-seam-e2e-'))
    await rm(target, { recursive: true, force: true })
  }
})
