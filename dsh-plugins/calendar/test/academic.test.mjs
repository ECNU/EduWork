// Calendar annotations: week labels and range bands a data plugin supplies.
//
// These tests drive the registry the way the first provider — an institution's
// academic calendar — will: register, answer ranges, break, and dispose. What
// must hold is that annotations are only ever decoration: a provider that
// throws or answers outside the contract is dropped for that read while the
// others still show, and nothing a provider does can touch stored events.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

// `dsh-plugins/*` ships no node_modules: the Runtime pinned by the assembly
// provides storage and zod. Without one these tests skip, like the others.
const runtime = process.env.EDUWORK_TEST_RUNTIME
const require = runtime ? createRequire(join(runtime, 'package.json')) : undefined
const runtimeParent = runtime ? pathToFileURL(join(runtime, 'package.json')).href : undefined
const load = name => import(pathToFileURL(require.resolve(name)).href)

let hooks
function bindRuntime() {
  hooks ??= registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'zod' || specifier.startsWith('@deepseek-ai/')) return nextResolve(specifier, { ...context, parentURL: runtimeParent })
      return nextResolve(specifier, context)
    },
  })
}

let modules
async function loadModules() {
  bindRuntime()
  modules ??= (async () => {
    const [cordis, hub, json, domain, plugin] = await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-storage'),
      load('@deepseek-ai/dsh-storage-json'),
      load('@deepseek-ai/dsh-storage-domain'),
      import('../lib/index.js'),
    ])
    return { Context: cordis.Context, storageHub: hub, storageJson: json, storageDomain: domain, CalendarService: plugin.CalendarService }
  })()
  return await modules
}

test.after(() => hooks?.deregister())

/** The temporary tree a test owns; removed only after its path was verified. */
async function withRoot(prefix, body) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await body(root)
  } finally {
    const target = resolve(root)
    assert.ok(target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith(prefix))
    await rm(target, { recursive: true, force: true })
  }
}

/** Run one body against a started calendar service. */
async function withCalendar(root, body) {
  const { Context, storageHub, storageJson, storageDomain, CalendarService } = await loadModules()
  const ctx = new Context()
  try {
    await ctx.plugin(storageHub.default ?? storageHub)
    await ctx.plugin(storageJson, { root: join(root, 'storages') })
    await ctx.plugin(storageDomain, { backend: 'json' })
    await ctx.plugin(CalendarService)
    const { default: AcademicCalendar } = await import('../../../packages/dsh-academic-calendar/lib/index.js')
    await ctx.plugin(AcademicCalendar)
    await ctx.academicCalendar.ready
    return await body(ctx.academicCalendar, ctx.calendar, ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

const DATA = { schemaVersion: 2, academicYear: '2026-2027', terms: [{ id: 'autumn', name: '秋季学期', firstDay: '2026-09-14', lastDay: '2027-01-17', weekCount: 18, phases: [
  { kind: 'teaching', name: '教学', firstDay: '2026-09-14', lastDay: '2027-01-01', weeks: [1, 16] },
  { kind: 'examination', name: '考试', firstDay: '2027-01-04', lastDay: '2027-01-15', weeks: [17, 18] },
] }], breaks: [{ id: 'winter', name: '寒假', firstDay: '2027-01-18', lastDay: '2027-02-20' }] }
const timetable = (meetings) => ({ institution: 'example-school', account: 'student-a', dataset: {
  schemaVersion: 1, term: '2026-autumn', timeZone: 'Asia/Shanghai',
  courses: [{ teachingClassCode: 'SYNTHETIC.01', title: '示例课程', meetings }],
} })
const initial = { start: '2026-10-26T09:00', end: '2026-10-26T10:00', teacher: '教师甲', campus: '示例校区', room: '101' }

test('stable concrete occurrence anchors survive disappearance and restart', { skip: !runtime }, async () => {
  await withRoot('academic-anchor-history-', async root => {
    let ref
    await withCalendar(root, async (education, calendar) => {
      await education.importTimetable(timetable([{ ...initial, id: 'stable-lesson' }]))
      const occurrence = calendar.occurrences({ from: '2026-10-26', to: '2026-10-26' }).occurrences[0]
      ref = { scope: 'source', source: occurrence.source, uid: occurrence.uid, originalStart: occurrence.originalStart }
      await calendar.putNote({ ...ref, text: 'single occurrence note' })
      await calendar.setPersonal({ ...ref, patch: { reminder: { kind: 'relative', minutes: 15 } } })
      await education.importTimetable(timetable([]))
      assert.equal(calendar.snapshot().events.length, 0)
    })
    await withCalendar(root, async (education, calendar) => {
      await education.importTimetable(timetable([{ ...initial, id: 'stable-lesson', start: '2026-10-29T11:00', end: '2026-10-29T12:00' }]))
      const current = calendar.occurrences({ from: '2026-10-29', to: '2026-10-29' }).occurrences[0]
      assert.equal(current.uid, ref.uid)
      assert.equal(current.originalStart, ref.originalStart)
      assert.equal(calendar.personalFor({ ...ref, originalStart: current.originalStart }).note.text, 'single occurrence note')
      assert.equal(calendar.reminderPlan({ from: '2026-10-29', to: '2026-10-29' }).tasks[0].at, '2026-10-29T10:45')
    })
  })
})

test('clearing an owned concrete source retains its stable occurrence anchor', { skip: !runtime }, async () => {
  await withRoot('academic-anchor-clear-', async root => withCalendar(root, async (_education, calendar) => {
    const identity = { provider: 'synthetic-concrete', account: 'example', feed: 'lessons', replaceInstances: true }
    const first = calendar.registerSource(identity)
    // A rejected snapshot must not establish an anchor from its valid prefix.
    await assert.rejects(first.apply({ complete: true, events: [
      { uid: 'stable-id', title: '示例课', start: '2026-10-25T09:00', end: '2026-10-25T10:00' },
      { uid: 'invalid', title: '错误安排', start: initial.start, end: '2026-10-26T08:00' },
    ] }))
    await first.apply({ complete: true, events: [{ uid: 'stable-id', title: '示例课', start: initial.start, end: initial.end }] })
    await calendar.putNote({ scope: 'source', source: first.source, uid: 'stable-id', originalStart: initial.start, text: 'retained after unsubscribe' })
    await first.clear(); first.dispose()
    const second = calendar.registerSource(identity)
    await second.apply({ complete: true, events: [{ uid: 'stable-id', title: '示例课', start: '2026-10-29T11:00', end: '2026-10-29T12:00' }] })
    const current = calendar.occurrences({ from: '2026-10-29', to: '2026-10-29' }).occurrences[0]
    assert.equal(current.originalStart, initial.start)
    assert.equal(calendar.personalFor({ scope: 'source', source: second.source, uid: current.uid, originalStart: current.originalStart }).note.text, 'retained after unsubscribe')
  }))
})

test('calendar revisions protect the full education document across restart', { skip: !runtime }, async () => {
  await withRoot('academic-document-version-', async root => {
    const original = { ...structuredClone(DATA), revision: 4 }
    await withCalendar(root, async education => {
      const handle = await education.registerDataset({ id: 'versioned', label: '版本测试', dataset: original })
      handle.dispose()
      const changed = structuredClone(original)
      changed.breaks[0].name = '修改假期名称'
      await assert.rejects(education.registerDataset({ id: 'versioned', label: '版本测试', dataset: changed }), /revision_conflict/)
      changed.revision = 5
      const updated = await education.registerDataset({ id: 'versioned', label: '版本测试', dataset: changed, retainLastAccepted: true })
      assert.equal(education.query({ from: '2027-01-18' }).days[0].break.name, '修改假期名称')
      updated.dispose()
    })
    await withCalendar(root, async education => {
      await assert.rejects(education.registerDataset({ id: 'versioned', label: '版本测试', dataset: original }), /stale_revision/)
      const reopened = await education.registerDataset({ id: 'versioned', label: '版本测试', dataset: original, retainLastAccepted: true })
      assert.equal(reopened.dataset.revision, 5)
      assert.equal(education.query({ from: '2027-01-18' }).days[0].break.name, '修改假期名称')
    })
  })
})

test('notification clicks resolve a durable receipt to the source-scoped event', { skip: !runtime }, async () => {
  await withRoot('academic-notification-target-', async root => withCalendar(root, async (_education, calendar, ctx) => {
    const { localTime } = await import('../lib/reminders.js')
    const now = new Date()
    const event = await calendar.putEvent({ uid: 'future-notification', title: '示例提醒目标', start: localTime(new Date(+now + 7 * 86400000)) })
    let definition, published
    const controller = new AbortController()
    ctx.provide('notifications')
    ctx.set('notifications', { version: 1, register(_ctx, config) {
      definition = config
      return { signal: controller.signal, dispose() {}, withdraw() {}, async publish(input) { published = input; return { delivery: 'desktop', status: 'delivered' } } }
    } })
    await calendar.setPersonal({ scope: 'personal', source: event.source, uid: event.uid, patch: { reminder: { kind: 'fixed', at: localTime(new Date(+now - 60000)) } } })
    for (let i = 0; !definition && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10))
    await calendar.reminderDelivery.refresh()
    assert.ok(published)
    const target = definition.onAction({ target: published.target })
    assert.deepEqual(target.ref, { source: event.source, uid: event.uid })
    assert.equal(definition.onAction({ target: { reminderId: 'unknown' } }), false)
    await calendar.ackReminder({ id: published.target.reminderId })
    assert.equal(definition.onAction({ target: published.target }), false)
  }))
})

test('selected calendar drives annotations and queries; exam weekends and breaks agree', { skip: !runtime }, async () => {
  await withRoot('academic-selection-', async root => withCalendar(root, async (education, calendar) => {
    await education.registerDataset({ id: 'a', label: '校历 A', dataset: DATA })
    await education.registerDataset({ id: 'b', label: '校历 B', dataset: { ...structuredClone(DATA), academicYear: 'other' } })
    assert.equal(calendar.annotationChoices().find(x => x.selected).id, 'a')
    assert.equal(education.query({ from: '2027-01-17' }).days[0].phase.kind, 'examination')
    assert.equal(education.query({ from: '2027-01-18' }).days[0].week, undefined)
    assert.equal((await calendar.annotationsFor({ from: '2027-01-11', to: '2027-01-17' })).spans[0].lastDay, '2027-01-17')
    const exact = await calendar.annotationsFor({ from: '2027-01-11', to: '2027-01-17', includeOriginalSpan: true })
    assert.equal(exact.spans[0].lastDay, '2027-01-15')
    assert.equal(exact.spans[0].originalFirstDay, '2027-01-04')
    assert.match(exact.weeks[0].text, /第 18 周/)
    await calendar.selectAnnotations({ group: 'academic-calendar', id: 'b' })
    assert.equal(education.query({ from: '2026-10-26' }).days[0].academicYear, 'other')
    await calendar.selectAnnotations({ group: 'academic-calendar', id: null })
    assert.deepEqual(await calendar.annotationsFor({}), { weeks: [], spans: [] })
    assert.throws(() => education.query({ from: '2026-10-26' }), /选择/)
    assert.throws(() => education.query({ id: 'a', from: '2026-02-30' }), /日期/)
  }))
})

test('month annotations can retain the original dates of a clipped school phase', { skip: !runtime }, async () => {
  await withRoot('academic-original-span-', async root => withCalendar(root, async (education, calendar) => {
    await education.registerDataset({ id: 'school', label: '本科校历', dataset: DATA })
    const result = await calendar.annotationsFor({ from: '2027-01-18', to: '2027-01-24', includeOriginalSpan: true })
    assert.deepEqual(result.spans[0], {
      firstDay: '2027-01-18', lastDay: '2027-01-24', originalLastDay: DATA.breaks[0].lastDay,
      text: DATA.breaks[0].name, tone: 'quiet',
    })
  }))
})

test('academic year overview reads only the selected school calendar provider', { skip: !runtime }, async () => {
  await withRoot('academic-overview-provider-', async root => withCalendar(root, async (education, calendar) => {
    await education.registerDataset({ id: 'school', label: '本科校历', dataset: DATA })
    calendar.registerAnnotations({ id: 'other', annotationsFor: () => ({
      weeks: [], spans: [{ firstDay: '2027-01-04', lastDay: '2027-01-04', text: '其他背景' }],
    }) })
    const { spans } = await calendar.annotationsFor({ group: 'academic-calendar' })
    assert.deepEqual(spans.map(span => span.text), [
      `${DATA.academicYear} ${DATA.terms[0].name}`, `${DATA.academicYear} ${DATA.terms[0].name} · ${DATA.terms[0].phases[1].name}`,
      DATA.breaks[0].name,
    ])
  }))
})

test('calendar choice survives restart independent of provider order', { skip: !runtime }, async () => {
  await withRoot('academic-restart-', async root => {
    await withCalendar(root, async (education, calendar) => {
      await education.registerDataset({ id: 'a', label: 'A', dataset: DATA })
      await education.registerDataset({ id: 'b', label: 'B', dataset: DATA })
      await calendar.selectAnnotations({ group: 'academic-calendar', id: 'b' })
    })
    await withCalendar(root, async (education, calendar) => {
      await education.registerDataset({ id: 'a', label: 'A', dataset: DATA })
      assert.equal(calendar.annotationChoices().find(x => x.selected).id, 'a', 'a retired selection falls back to an available year')
      await education.registerDataset({ id: 'b', label: 'B', dataset: DATA })
      assert.equal(calendar.annotationChoices().find(x => x.selected).id, 'b')
    })
  })
})

test('full concrete timetable snapshots preserve stable instance notes and orphan unknown moves', { skip: !runtime }, async () => {
  await withRoot('academic-timetable-', async root => {
    await withCalendar(root, async (education, calendar) => {
      await education.importTimetable(timetable([{ ...initial, id: 'school-instance-1' }, { ...initial, start: '2026-10-27T09:00', end: '2026-10-27T10:00' }]))
      const originals = calendar.snapshot().events
      const stable = originals.find(x => x.start === initial.start)
      const unknown = originals.find(x => x.start !== initial.start)
      await calendar.putNote({ source: stable.source, uid: stable.uid, text: 'stable note' })
      await calendar.putNote({ source: unknown.source, uid: unknown.uid, text: 'keep for confirmation' })
      const moved = timetable([{ ...initial, id: 'school-instance-1', start: '2026-10-29T11:00', end: '2026-10-29T12:00' }, { ...initial, start: '2026-10-30T09:00', end: '2026-10-30T10:00' }])
      await education.importTimetable(moved)
      await education.importTimetable(moved)
      assert.equal(calendar.snapshot().events.length, 2)
      const occurrence = calendar.occurrences({ from: '2026-10-29', to: '2026-10-29' }).occurrences[0]
      assert.equal(occurrence.uid, stable.uid)
      assert.equal(occurrence.originalStart, initial.start)
      assert.equal(occurrence.extensions['eduwork.academic'].teachingClassCode, 'SYNTHETIC.01')
      assert.ok(calendar.notes({ scope: 'source' }).some(x => x.note?.text === 'stable note'))
      assert.ok(calendar.unlinkedNotes({}).some(x => x.note?.text === 'keep for confirmation'))
      const before = calendar.snapshot()
      await assert.rejects(education.importTimetable(timetable([{ ...initial, end: '2026-10-26T08:00' }])))
      assert.deepEqual(calendar.snapshot(), before)
      await education.importTimetable({ ...timetable([]), account: 'student-b' })
      assert.equal(calendar.snapshot().events.length, 2, 'another account cannot clear the first account')
    })
    await withCalendar(root, async (education, calendar) => {
      assert.equal(education.courses({ account: 'student-a' })[0].dataset.courses[0].meetings.length, 2)
      assert.equal(calendar.snapshot().events.length, 2)
    })
  })
})


test('academic Agent tools expose queries and gate complete timetable imports', { skip: !runtime }, async () => {
  bindRuntime()
  const { apply } = await import('../../../packages/dsh-academic-calendar/lib/tools.js')
  const definitions = new Map()
  let gate
  let imported
  const ctx = {
    on: (name, handler) => { if (name === 'tools/pre-execute') gate = handler },
    tools: { register: tool => definitions.set(tool.name, tool) },
    permissionPresets: { current: () => 'standard' },
    academicCalendar: { query: args => args, courses: () => [], importTimetable: async input => { imported = input; return { meetings: 1 } } },
  }
  apply(ctx)
  assert.equal(definitions.size, 3)
  assert.equal((await gate({ name: 'academic_import_timetable' }, () => ({ kind: 'allow' }))).kind, 'deny')
  const card = data => gate({ name: 'academic_import_timetable', agent: { session: 'x' }, arguments: { institution: 'demo', account: 'a1', data } }, () => ({ kind: 'allow' }))
  assert.deepEqual(await card(JSON.stringify({ schemaVersion: 1, term: '2026-autumn', courses: [{}, {}] })), { kind: 'ask', reason: '允许智能体导入 demo 账号 a1 2026-autumn 学期的课表（2 门课），替换这个学期原有的课程安排；个人笔记和提醒保留', displayReason: {
    zh: '允许智能体导入 demo 账号 a1 2026-autumn 学期的课表（2 门课），替换这个学期原有的课程安排；个人笔记和提醒保留',
    en: 'Allow the Agent to import the 2026-autumn timetable of demo account a1 (2 courses), replacing that term\'s classes; personal notes and reminders stay',
  }, reviewable: true })
  assert.equal((await card(JSON.stringify({ schemaVersion: 1, term: '2026-autumn', courses: [] }))).displayReason.zh, '允许智能体清空 demo 账号 a1 2026-autumn 学期的课表')
  assert.equal((await card('{')).displayReason.zh, '允许智能体导入 demo 账号 a1 的课表，但课表数据无法解析')
  assert.deepEqual(await gate({ name: 'academic_calendar_query' }, () => ({ kind: 'allow' })), { kind: 'allow' })
  const query = await definitions.get('academic_calendar_query').execute({ from: '2027-01-17' })
  assert.equal(JSON.parse(query.result).from, '2027-01-17')
  const data = timetable([initial])
  await definitions.get('academic_import_timetable').execute({ institution: data.institution, account: data.account, data: JSON.stringify(data.dataset) })
  assert.deepEqual(imported, data)
})


test('invalid calendar revisions, phase ranges and duplicate activity IDs never register', { skip: !runtime }, async () => {
  await withRoot('academic-invalid-', async root => withCalendar(root, async (education, calendar) => {
    for (const mutate of [data => { data.revision = 0 }, data => {
      delete data.terms[0].phases[0].weeks
      data.terms[0].phases[0].lastDay = '2026-09-01'
    }, data => { data.events = [{ uid: 'same', title: 'a', date: '2026-10-01' }, { uid: 'same', title: 'b', date: '2026-10-02' }] }]) {
      const data = structuredClone(DATA)
      mutate(data)
      await assert.rejects(education.registerDataset({ id: 'invalid', label: 'invalid', dataset: data }))
      assert.deepEqual(calendar.annotationChoices(), [])
      assert.equal(calendar.snapshot().events.length, 0)
    }
    await education.registerDataset({ id: 'valid', label: 'valid', dataset: DATA })
    await assert.rejects(education.registerDataset({ id: 'duplicate-source', label: 'duplicate', dataset: DATA,
      source: { provider: 'academic-calendar', account: 'public', feed: 'valid' } }))
    assert.deepEqual(calendar.annotationChoices().map(choice => choice.id), ['valid'], 'failed registration leaves no dangling selector option')
  }))
})

test('disposed education subscriptions ignore late setActive calls without disturbing core calendar', { skip: !runtime }, async () => {
  await withRoot('academic-subscription-dispose-', async root => withCalendar(root, async (education, calendar) => {
    await calendar.putEvent({ uid: 'manual-1', title: '个人日程', start: '2026-10-26T08:00' })
    const sub = education.openSubscription({
      kind: 'timetable',
      identity: { provider: 'example-university', account: 'user-1', feed: '2026-autumn' },
      label: '示例大学课表',
    })
    await sub.apply({ complete: true, data: { institution: 'example-university', dataset: timetable([initial]).dataset } })
    assert.equal(education.courses({ institution: 'example-university' }).length, 1)
    sub.dispose()
    assert.doesNotThrow(() => sub.setActive(false))
    assert.doesNotThrow(() => sub.setActive(true))
    assert.equal(education.courses({ institution: 'example-university' }).length, 0)

    const calSub = education.openSubscription({
      kind: 'calendar',
      identity: { provider: 'example-university', account: 'public', feed: '2026-2027' },
      label: '示例大学校历',
    })
    await calSub.apply({ complete: true, data: DATA })
    assert.equal(calendar.annotationChoices().length, 1)
    calSub.dispose()
    assert.doesNotThrow(() => calSub.setActive(false))
    assert.doesNotThrow(() => calSub.setActive(true))
    assert.deepEqual(calendar.annotationChoices(), [])
    assert.equal(calendar.snapshot().events.length, 1)
    assert.equal(calendar.snapshot().events[0].uid, 'manual-1')
  }))
})

test('corrupt or schema-incompatible cached education feeds recover cleanly on reopen', { skip: !runtime }, async () => {
  await withRoot('academic-subscription-corrupt-cache-', async root => withCalendar(root, async (education, calendar) => {
    const timetableId = { provider: 'example-university', account: 'cache-user', feed: '2026-autumn' }
    const timetableSeed = education.openSubscription({ kind: 'timetable', identity: timetableId, label: '损坏课表缓存' })
    const timetableSource = timetableSeed.source
    timetableSeed.dispose()
    await education.storage.table('feeds').put(timetableSource, { kind: 'timetable', data: { broken: true } })

    const recoveredTimetable = education.openSubscription({ kind: 'timetable', identity: timetableId, label: '损坏课表缓存' })
    await assert.doesNotReject(recoveredTimetable.ready)
    const timetableOutcome = await recoveredTimetable.apply({
      complete: true,
      data: { institution: 'example-university', dataset: timetable([initial]).dataset },
    })
    assert.equal(timetableOutcome.state, 'ready')
    assert.equal(education.courses({ institution: 'example-university', account: 'cache-user' }).length, 1)
    recoveredTimetable.dispose()

    const calendarId = { provider: 'example-university', account: 'public', feed: '2026-2027-corrupt' }
    const calendarSeed = education.openSubscription({ kind: 'calendar', identity: calendarId, label: '损坏校历缓存' })
    const calendarSource = calendarSeed.source
    calendarSeed.dispose()
    // Non-Monday firstDay violates strict date rules; cached entry must not brick ready or subsequent updates.
    const invalidCached = structuredClone(DATA)
    invalidCached.terms[0].firstDay = '2026-09-15'
    await education.storage.table('feeds').put(calendarSource, { kind: 'calendar', data: invalidCached })

    const recoveredCalendar = education.openSubscription({ kind: 'calendar', identity: calendarId, label: '损坏校历缓存' })
    await assert.doesNotReject(recoveredCalendar.ready)
    assert.equal(education.datasets.size, 0)
    assert.doesNotThrow(() => recoveredCalendar.setActive(true))
    const calendarOutcome = await recoveredCalendar.apply({ complete: true, data: DATA })
    assert.equal(calendarOutcome.state, 'ready')
    assert.equal(calendar.annotationChoices().length, 1)
    assert.equal(education.query({ from: '2026-09-14' }).days[0].week, 1)
    recoveredCalendar.dispose()

    // Non-object / null cached calendar payloads must also resolve ready cleanly and recover on apply().
    const nullCacheId = { provider: 'example-university', account: 'public', feed: '2026-2027-null' }
    const nullSeed = education.openSubscription({ kind: 'calendar', identity: nullCacheId, label: '空对象校历缓存' })
    const nullSource = nullSeed.source
    nullSeed.dispose()
    await education.storage.table('feeds').put(nullSource, { kind: 'calendar', data: null })
    const recoveredNull = education.openSubscription({ kind: 'calendar', identity: nullCacheId, label: '空对象校历缓存' })
    await assert.doesNotReject(recoveredNull.ready)
    assert.equal(education.datasets.size, 0)
    assert.equal((await recoveredNull.apply({ complete: true, data: DATA })).state, 'ready')
    assert.equal(calendar.annotationChoices().length, 1)
    recoveredNull.dispose()
  }))
})

test('openSubscription surfaces registration errors without leaving incomplete datasets or breaking retries', { skip: !runtime }, async () => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    await withRoot('academic-subscription-register-error-', async root => withCalendar(root, async (education, calendar) => {
      const originalRegisterAnnotations = calendar.registerAnnotations.bind(calendar)

      // 1. Valid cache + registerAnnotations() failure: ready rejects with the original error,
      //    datasets stays clean, setActive(true) never hits annotation.invalidate(), and retry recovers.
      const cachedId = { provider: 'example-university', account: 'public', feed: '2026-2027-valid-cache' }
      const seed = education.openSubscription({ kind: 'calendar', identity: cachedId, label: '有效缓存注册失败回归' })
      await seed.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } })
      seed.dispose()

      let failuresRemaining = 2
      calendar.registerAnnotations = provider => {
        if (failuresRemaining > 0) {
          failuresRemaining -= 1
          throw new Error('simulated registerAnnotations failure')
        }
        return originalRegisterAnnotations(provider)
      }
      let sub
      try {
        sub = education.openSubscription({ kind: 'calendar', identity: cachedId, label: '有效缓存注册失败回归' })
        const datasetId = `subscription:${sub.source}`
        await assert.rejects(sub.ready, /simulated registerAnnotations failure/)
        assert.equal(education.datasets.has(datasetId), false, 'failed registration must not leave an incomplete dataset entry')
        assert.deepEqual(calendar.annotationChoices(), [])
        assert.throws(() => education.query({ from: '2026-09-14' }), /选择/)

        // While registration still fails, setActive(true) surfaces the real error instead of annotation.invalidate().
        assert.throws(() => sub.setActive(true), /simulated registerAnnotations failure/)
        assert.equal(education.datasets.has(datasetId), false)
        assert.doesNotThrow(() => sub.setActive(false))

        // Once the fault clears, retrying setActive(true) recovers the cached calendar cleanly.
        assert.doesNotThrow(() => sub.setActive(true))
        assert.equal(education.datasets.has(datasetId), true)
        assert.equal(calendar.annotationChoices().length, 1)
        assert.equal(education.query({ from: '2026-09-14' }).days[0].week, 1)
        // Re-activating an already registered subscription still invalidates cleanly.
        assert.doesNotThrow(() => sub.setActive(true))
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        sub?.dispose()
      }

      // 2. Retry via apply() and clear() after failed ready, and clean dispose() after failure.
      const applyRetryId = { provider: 'example-university', account: 'public', feed: '2026-2027-apply-retry' }
      const seed2 = education.openSubscription({ kind: 'calendar', identity: applyRetryId, label: '应用重试回归' })
      await seed2.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } })
      seed2.dispose()

      let failOnce = true
      calendar.registerAnnotations = provider => {
        if (failOnce) {
          failOnce = false
          throw new Error('startup registerAnnotations failure')
        }
        return originalRegisterAnnotations(provider)
      }
      let sub2
      try {
        sub2 = education.openSubscription({ kind: 'calendar', identity: applyRetryId, label: '应用重试回归' })
        await assert.rejects(sub2.ready, /startup registerAnnotations failure/)
        assert.equal(education.datasets.has(`subscription:${sub2.source}`), false)
        const updated = { ...structuredClone(DATA), revision: 2 }
        const outcome = await sub2.apply({ complete: true, data: updated })
        assert.equal(outcome.state, 'ready')
        assert.equal(education.datasets.has(`subscription:${sub2.source}`), true)
        assert.equal(calendar.annotationChoices().length, 1)
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        sub2?.dispose()
      }

      // 3. Failed ready followed by clear() + dispose() cleans up without throwing.
      const clearAfterFailId = { provider: 'example-university', account: 'public', feed: '2026-2027-clear-after-fail' }
      const seed3 = education.openSubscription({ kind: 'calendar', identity: clearAfterFailId, label: '失败后清理回归' })
      await seed3.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } })
      seed3.dispose()
      calendar.registerAnnotations = () => { throw new Error('persistent registerAnnotations failure') }
      let sub3
      try {
        sub3 = education.openSubscription({ kind: 'calendar', identity: clearAfterFailId, label: '失败后清理回归' })
        await assert.rejects(sub3.ready, /persistent registerAnnotations failure/)
        assert.equal(education.datasets.has(`subscription:${sub3.source}`), false)
        await assert.doesNotReject(sub3.clear())
        assert.doesNotThrow(() => sub3.dispose())
        assert.equal(education.datasets.size, 0)
        assert.equal(education.handles.size, 0)
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        sub3?.dispose()
      }

      // 4. Registration failure during apply() (no prior cache) and syncSelection() rollback both leave state consistent.
      const applyFailId = { provider: 'example-university', account: 'public', feed: '2026-2027-apply-fail' }
      const sub4 = education.openSubscription({ kind: 'calendar', identity: applyFailId, label: '写入注册失败回归' })
      await sub4.ready
      let failApplyReg = true
      calendar.registerAnnotations = provider => {
        if (failApplyReg) {
          failApplyReg = false
          throw new Error('apply registerAnnotations failure')
        }
        return originalRegisterAnnotations(provider)
      }
      try {
        await assert.rejects(sub4.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } }), /apply registerAnnotations failure/)
        assert.equal(sub4.status().state, 'error', 'failed initial apply registration must not report ready')
        assert.equal(education.datasets.has(`subscription:${sub4.source}`), false)
        assert.deepEqual(calendar.annotationChoices(), [])
        assert.equal(education.storage.table('feeds').get(sub4.source), undefined)
        const retried = await sub4.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } })
        assert.equal(retried.state, 'ready')
        assert.equal(sub4.status().state, 'ready')
        assert.equal(education.datasets.has(`subscription:${sub4.source}`), true)
        assert.equal(calendar.annotationChoices().length, 1)
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        sub4.dispose()
      }

      // 4b. Active v1 -> v2 update where annotation.invalidate() throws stays atomically on v1 (zero split-brain).
      const invFailId = { provider: 'example-university', account: 'public', feed: '2026-2027-invalidate-fail' }
      let failInvalidateOnce = false
      calendar.registerAnnotations = provider => {
        const realHandle = originalRegisterAnnotations(provider)
        return Object.freeze({
          invalidate: () => {
            if (failInvalidateOnce) {
              failInvalidateOnce = false
              throw new Error('simulated annotation invalidate failure')
            }
            return realHandle.invalidate()
          },
          dispose: () => realHandle.dispose(),
        })
      }
      const subInv = education.openSubscription({ kind: 'calendar', identity: invFailId, label: '刷新失效回滚回归' })
      try {
        await subInv.ready
        const v1 = { ...structuredClone(DATA), revision: 1, events: [{ uid: 'v1-event', title: '第一版事项', date: '2026-09-14' }] }
        const v2 = { ...structuredClone(DATA), revision: 2, events: [{ uid: 'v2-event', title: '第二版事项', date: '2026-09-15' }] }
        v2.terms[0].name = '第二版秋季学期'
        await subInv.apply({ complete: true, data: v1 })
        assert.equal(calendar.snapshot().events.map(e => e.uid).join(','), 'v1-event')
        assert.equal(education.query({ from: '2026-09-14' }).days[0].term.name, '秋季学期')

        failInvalidateOnce = true
        await assert.rejects(subInv.apply({ complete: true, data: v2 }), /simulated annotation invalidate failure/)
        assert.equal(subInv.status().state, 'error')
        assert.equal(calendar.snapshot().events.map(e => e.uid).join(','), 'v1-event', 'CalendarStore events must remain on v1')
        assert.equal(education.query({ from: '2026-09-14' }).days[0].term.name, '秋季学期', 'education query must remain on v1')
        assert.equal(education.storage.table('feeds').get(subInv.source).data.revision, 1, 'feeds storage must remain on v1')
        assert.equal(education.storage.table('versions').get(subInv.source).revision, 1, 'versions storage must remain on v1')

        // Retry after fault clears atomically advances everything to v2.
        const recoveredV2 = await subInv.apply({ complete: true, data: v2 })
        assert.equal(recoveredV2.state, 'ready')
        assert.equal(calendar.snapshot().events.map(e => e.uid).join(','), 'v2-event')
        assert.equal(education.query({ from: '2026-09-14' }).days[0].term.name, '第二版秋季学期')
        assert.equal(education.storage.table('feeds').get(subInv.source).data.revision, 2)
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        subInv.dispose()
      }

      // 4c. setActive(true) called mid-apply() clears staged annotations cleanly instead of colliding on registerAnnotations().
      const midApplyId = { provider: 'example-university', account: 'public', feed: '2026-2027-mid-apply-activate' }
      const seedMid = education.openSubscription({ kind: 'calendar', identity: midApplyId, label: '中途激活竞态回归' })
      const midV1 = { ...structuredClone(DATA), revision: 1 }
      const midV2 = { ...structuredClone(DATA), revision: 2 }
      midV2.terms[0].name = '第二版学期'
      await seedMid.apply({ complete: true, data: midV1 })
      seedMid.dispose()
      let failStartupMid = true
      calendar.registerAnnotations = provider => {
        if (failStartupMid) {
          failStartupMid = false
          throw new Error('startup mid-apply failure')
        }
        return originalRegisterAnnotations(provider)
      }
      const origApplySource = calendar.store.applySource.bind(calendar.store)
      let holdApplySource = false
      let enterApplySource
      let releaseApplySource
      const applySourceEntered = new Promise(resolve => { enterApplySource = resolve })
      calendar.store.applySource = async (batch, guard) => {
        if (holdApplySource) {
          enterApplySource()
          await new Promise(resolve => { releaseApplySource = resolve })
        }
        return origApplySource(batch, guard)
      }
      let subMid
      try {
        subMid = education.openSubscription({ kind: 'calendar', identity: midApplyId, label: '中途激活竞态回归' })
        await assert.rejects(subMid.ready, /startup mid-apply failure/)
        assert.equal(education.datasets.has(`subscription:${subMid.source}`), false)

        holdApplySource = true
        const pendingApply = subMid.apply({ complete: true, data: midV2 })
        await applySourceEntered
        // Calling setActive(true) while apply(v2) is awaiting store write must dispose staged annotation and register v1 cleanly.
        assert.doesNotThrow(() => subMid.setActive(true))
        assert.equal(education.datasets.has(`subscription:${subMid.source}`), true)
        assert.equal(calendar.annotationChoices().length, 1)

        holdApplySource = false
        releaseApplySource?.()
        const applyOutcome = await pendingApply
        assert.equal(applyOutcome.state, 'superseded')
        // Superseded rollback must not dispose setActive(true)'s replacement annotation or clear the active dataset.
        assert.equal(education.datasets.has(`subscription:${subMid.source}`), true)
        assert.equal(calendar.annotationChoices().length, 1)
        assert.equal(education.query({ from: '2026-09-14' }).days[0].term.name, '秋季学期')
      } finally {
        calendar.store.applySource = origApplySource
        calendar.registerAnnotations = originalRegisterAnnotations
        subMid?.dispose()
      }

      const syncFailId = { provider: 'example-university', account: 'public', feed: '2026-2027-sync-fail' }
      const sub5 = education.openSubscription({ kind: 'calendar', identity: syncFailId, label: '选择同步回滚回归' })
      await sub5.ready
      const originalSyncSelection = education.syncSelection.bind(education)
      let failSync = true
      education.syncSelection = () => {
        if (failSync && education.datasets.has(`subscription:${sub5.source}`)) {
          throw new Error('simulated syncSelection failure')
        }
        return originalSyncSelection()
      }
      try {
        await assert.rejects(sub5.apply({ complete: true, data: { ...structuredClone(DATA), revision: 1 } }), /simulated syncSelection failure/)
        assert.equal(education.datasets.has(`subscription:${sub5.source}`), false, 'syncSelection failure must roll back dataset entry')
        assert.deepEqual(calendar.annotationChoices(), [], 'syncSelection failure must dispose registered annotation handle')
        failSync = false
        assert.doesNotThrow(() => sub5.setActive(true))
        assert.equal(education.datasets.has(`subscription:${sub5.source}`), true)
        assert.equal(calendar.annotationChoices().length, 1)
      } finally {
        education.syncSelection = originalSyncSelection
        sub5.dispose()
      }

      // 5. Direct registerDataset() failure rolls back cleanly and allows retry with the same id.
      let failDirectOnce = true
      calendar.registerAnnotations = provider => {
        if (failDirectOnce) {
          failDirectOnce = false
          throw new Error('direct registerAnnotations failure')
        }
        return originalRegisterAnnotations(provider)
      }
      let directHandle
      try {
        await assert.rejects(
          education.registerDataset({ id: 'direct-atomic', label: '直接注册回滚测试', dataset: DATA }),
          /direct registerAnnotations failure/,
        )
        assert.equal(education.datasets.has('direct-atomic'), false)
        assert.deepEqual(calendar.annotationChoices(), [])
        assert.deepEqual(calendar.sourceStatuses(), [])
        directHandle = await education.registerDataset({ id: 'direct-atomic', label: '直接注册回滚测试', dataset: DATA })
        assert.equal(education.datasets.has('direct-atomic'), true)
        assert.equal(calendar.annotationChoices().length, 1)
      } finally {
        calendar.registerAnnotations = originalRegisterAnnotations
        directHandle?.dispose()
      }
    }))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [], `Unexpected unhandledRejection(s): ${unhandled.map(String).join('; ')}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('calendar subscriptions survive concurrent clear/dispose, closed sources, and dispose before ready', { skip: !runtime }, async () => {
  await withRoot('academic-subscription-races-', async root => {
    // 1. Disposing while clear() is awaiting storage deletion must not throw invalid source visibility in hide().
    await withCalendar(root, async (education, calendar) => {
      const sub = education.openSubscription({
        kind: 'calendar',
        identity: { provider: 'example-university', account: 'public', feed: 'clear-dispose-race' },
        label: '并发清理回归',
      })
      await sub.apply({ complete: true, data: DATA })
      const feeds = education.storage.table('feeds')
      const originalDelete = feeds.delete.bind(feeds)
      feeds.delete = async key => {
        sub.dispose()
        return await originalDelete(key)
      }
      try {
        await assert.doesNotReject(sub.clear())
      } finally {
        feeds.delete = originalDelete
      }
      assert.deepEqual(calendar.annotationChoices(), [])
      assert.equal(education.datasets.size, 0)
    })

    // 2. Disposing after calendar.sources.close() must not throw and must release education maps.
    await withCalendar(root, async (education, calendar) => {
      const sub = education.openSubscription({
        kind: 'calendar',
        identity: { provider: 'example-university', account: 'public', feed: 'sources-closed-race' },
        label: '来源先关闭回归',
      })
      await sub.apply({ complete: true, data: DATA })
      calendar.sources.close()
      assert.doesNotThrow(() => sub.dispose())
      assert.equal(education.handles.size, 0)
      assert.equal(education.datasets.size, 0)
    })

    // 3. Disposing synchronously before education.ready settles must not touch storage.
    const { Context, storageHub, storageJson, storageDomain, CalendarService } = await loadModules()
    const ctx = new Context()
    try {
      await ctx.plugin(storageHub.default ?? storageHub)
      await ctx.plugin(storageJson, { root: join(root, 'pre-ready-storages') })
      await ctx.plugin(storageDomain, { backend: 'json' })
      await ctx.plugin(CalendarService)
      let releaseReady
      let storageTouched = false
      const stubEducation = {
        ctx,
        closed: false,
        datasets: new Map(),
        subscriptionCourses: new Map(),
        handles: new Map(),
        chains: new Map(),
        ready: new Promise(resolve => { releaseReady = resolve }),
        storage: {
          table() {
            storageTouched = true
            throw new Error('storage must not be read after dispose')
          },
        },
        syncSelection() {},
      }
      const { openSubscription } = await import('../../../packages/dsh-academic-calendar/lib/subscriptions.js')
      const sub = openSubscription(stubEducation, {
        kind: 'calendar',
        identity: { provider: 'example-university', account: 'public', feed: 'dispose-before-ready' },
        label: '就绪前卸载回归',
      })
      sub.dispose()
      releaseReady()
      await assert.doesNotReject(sub.ready)
      assert.equal(storageTouched, false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
