// The agent tool surface: what the tools are called, what they write, and who is
// allowed to write. The tools read and write through the `calendar` service, so
// the service is stood in for here and the real record rules come from
// `lib/model.js` — a fake that re-implemented them would prove nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WRITE_TOOLS } from '../lib/tool-permission.js'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const require = runtime ? createRequire(join(runtime, 'package.json')) : undefined
const runtimeParent = runtime ? pathToFileURL(join(runtime, 'package.json')).href : undefined

let hooks
function bindRuntime() {
  hooks ??= registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'zod' || specifier.startsWith('@deepseek-ai/')) {
        return nextResolve(specifier, { ...context, parentURL: runtimeParent })
      }
      return nextResolve(specifier, context)
    },
  })
}

test.after(() => hooks?.deregister())

// `lib/model.js` needs `zod` and `lib/tools.js` needs the tool API, so both are
// loaded after the runtime is bound, as `remote.test.mjs` does with the loader.
let loaded
async function loadPluginTools() {
  bindRuntime()
  loaded ??= await import('../lib/tools.js')
  return loaded
}

let model
async function loadModel() {
  bindRuntime()
  model ??= await import('../lib/model.js')
  return model
}

/** A context that records what the plugin registers and how it gates calls. */
function harness(service, preset = 'standard') {
  const registered = []
  const handlers = []
  const ctx = {
    calendar: service,
    permissionPresets: { current: () => preset },
    tools: { register: definition => { registered.push(definition) } },
    on: (name, handler) => { handlers.push({ name, handler }) },
  }
  return { ctx, registered, handlers }
}

/** A calendar service over plain records, using the real occurrence rules. */
async function service(events = []) {
  const { normalizeEvent, occurrencesIn, patchEvent } = await loadModel()
  const records = [...events]
  const calls = []
  return {
    calls,
    records,
    occurrences: range => ({ schemaVersion: 2, occurrences: occurrencesIn(records, range) }),
    // `getEvent` names the source as well as the identifier, because an identifier
    // is only unique within the source that issued it. Reading the argument the way
    // the real service does is what keeps this stand-in honest.
    getEvent: ({ uid, source = 'manual' }) => records.find(event => event.uid === uid && (event.source ?? 'manual') === source),
    putEvent: async input => {
      const record = normalizeEvent(input)
      calls.push({ method: 'putEvent', record })
      return record
    },
    updateEvent: async input => {
      const existing = records.find(event => event.uid === input.uid && (event.source ?? 'manual') === (input.source ?? 'manual'))
      if (!existing) throw new Error(`没有 uid 为 ${input.uid} 的日程`)
      const record = patchEvent(existing, input.patch)
      calls.push({ method: 'updateEvent', input, record })
      return record
    },
    deleteEvent: async input => { calls.push({ method: 'deleteEvent', input }); return { removed: true } },
    applyOverride: async input => { calls.push({ method: 'applyOverride', input }); return { uid: input.uid, title: '组会', start: '2026-10-08T15:00' } },
    removeOverride: async input => { calls.push({ method: 'removeOverride', input }); return { uid: input.uid, title: '组会', start: '2026-10-07T15:00' } },
    cancelOccurrence: async input => { calls.push({ method: 'cancelOccurrence', input }); return { uid: input.uid, title: '组会', start: '2026-10-07T15:00' } },
    restoreOccurrence: async input => { calls.push({ method: 'restoreOccurrence', input }); return { uid: input.uid, title: '组会', start: '2026-10-07T15:00' } },
  }
}

const WEEKLY = {
  uid: 'series-1',
  title: '组会',
  start: '2026-10-07T15:00',
  end: '2026-10-07T16:00',
  location: '理科楼 305',
  recurrence: { freq: 'weekly' },
  exceptions: ['2026-10-21'],
}

/** The tool with one name, from a context that registered them all. */
async function tool(name, backing, preset) {
  const tools = await loadPluginTools()
  const { ctx, registered, handlers } = harness(backing, preset)
  tools.apply(ctx)
  const definition = registered.find(entry => entry.name === name)
  assert.ok(definition, `${name} is registered`)
  return { definition, registered, handlers }
}

test('the registered surface is calendar tools and notes, behind one write gate', { skip: !runtime }, async () => {
  const { registered, handlers } = await tool('calendar_list_events', await service())
  assert.deepEqual(registered.map(entry => entry.name), [
    'calendar_list_events',
    'calendar_create_event',
    'calendar_update_event',
    'calendar_delete_event',
    'calendar_occurrence',
    'calendar_notes',
    'calendar_put_note',
    'calendar_remove_note',
    'calendar_read_personal',
    'calendar_personal_settings',
    'calendar_import_source',
  ])
  assert.deepEqual(handlers.map(entry => entry.name), ['tools/pre-execute'])
  // A new tool that is not the read one must be declared in WRITE_TOOLS, or it
  // would write with no approval in front of it.
  for (const entry of registered) {
    if (['calendar_list_events', 'calendar_notes', 'calendar_read_personal'].includes(entry.name)) continue
    assert.ok(WRITE_TOOLS.has(entry.name), `${entry.name} is gated`)
  }
  assert.ok(!WRITE_TOOLS.has('calendar_list_events'), 'reading is not gated')
})

test('the bulk import tool delegates stable records to the shared service behind the write gate', { skip: !runtime }, async () => {
  const calls = []
  const batch = { source: 'agent:semester', complete: true, revision: 1,
    events: [{ uid: 'exam', title: 'Exam', start: '2026-12-07' }] }
  const report = { applied: 1, removed: 0, moved: 0, cancelled: 0, unattributable: [] }
  const { definition } = await tool('calendar_import_source', { importSource: async input => { calls.push(input); return report } })
  const { complete, ...input } = batch
  assert.deepEqual(await definition.execute({ ...input, mode: 'replace' }), report)
  assert.deepEqual(calls, [batch])
  assert.ok(WRITE_TOOLS.has('calendar_import_source'))
})

test('every tool describes its arguments and its answer', { skip: !runtime }, async () => {
  const { registered } = await tool('calendar_list_events', await service())
  for (const entry of registered) {
    assert.equal(typeof entry.description, 'string')
    assert.ok(entry.description.length > 20, `${entry.name} explains itself`)
    assert.equal(entry.parameters.type, 'object')
    assert.equal(entry.output.schema.type, 'object')
    assert.equal(typeof entry.output.render, 'function')
    assert.equal(typeof entry.execute, 'function')
  }
  const create = registered.find(entry => entry.name === 'calendar_create_event')
  assert.deepEqual(create.parameters.required, ['title', 'start'])
  const occurrence = registered.find(entry => entry.name === 'calendar_occurrence')
  assert.deepEqual(occurrence.parameters.properties.action.enum, ['move', 'reset', 'cancel', 'restore'])
})

test('a missing argument is rejected before anything is written', { skip: !runtime }, async () => {
  const backing = await service()
  const { definition } = await tool('calendar_create_event', backing)
  await assert.rejects(() => definition.execute({ title: '组会' }, {}), /start/)
  const { definition: update } = await tool('calendar_update_event', backing)
  await assert.rejects(() => update.execute({ title: '组会' }, {}), /uid/)
  assert.deepEqual(backing.calls, [])
})

test('list reads the window through the service and renders one line per date', { skip: !runtime }, async () => {
  const backing = await service([WEEKLY])
  const { definition } = await tool('calendar_list_events', backing)
  const value = await definition.execute({ from: '2026-10-05', to: '2026-10-20' }, {})
  assert.deepEqual(value.events.map(entry => entry.date), ['2026-10-07', '2026-10-14'])
  assert.equal(value.count, 2)
  assert.equal(value.events[0].uid, 'series-1')
  assert.equal(value.events[0].repeats, true)
  const text = definition.output.render({}, value)[0].text
  assert.match(text, /2026-10-07 15:00–16:00 组会 · 理科楼 305 · 重复日程/)
  assert.match(text, /共 2 条/)
})

test('model-visible calendar text carries the exact source and original occurrence reference', { skip: !runtime }, async () => {
  const backing = await service([{ ...WEEKLY, source: 'sync:stable-source' }])
  const { definition } = await tool('calendar_list_events', backing)
  const value = await definition.execute({ from: '2026-10-07', to: '2026-10-07' })
  const text = definition.output.render({}, value).map(item => item.text).join('\n')
  assert.ok(text.includes(JSON.stringify({ source: 'sync:stable-source', uid: 'series-1', originalStart: '2026-10-07T15:00' })))
})

test('model-visible moved occurrences display their actual date while retaining the original reference', { skip: !runtime }, async () => {
  const backing = await service([{ ...WEEKLY, source: 'source-a', overrides: [{ date: '2026-10-07', start: '2026-10-09T14:00', end: '2026-10-09T15:00' }] }])
  const { definition } = await tool('calendar_list_events', backing)
  const value = await definition.execute({ from: '2026-10-09', to: '2026-10-09' })
  const text = definition.output.render({}, value)[0].text
  assert.match(text, /2026-10-09 14:00/)
  assert.equal(value.events[0].originalStart, '2026-10-07T15:00')
})

test('Agent bulk import expresses merge and replace without confusing completeness with deletion', { skip: !runtime }, async () => {
  const calls = []
  const { definition } = await tool('calendar_import_source', { importSource: async input => { calls.push(input); return { applied: 0, moved: 0, cancelled: 0, unattributable: [] } } })
  await definition.execute({ source: 'agent:plan', mode: 'merge', events: [] })
  await definition.execute({ source: 'agent:plan', mode: 'replace', events: [] })
  assert.deepEqual(calls, [{ source: 'agent:plan', events: [] }, { source: 'agent:plan', events: [], complete: true }])
})

test('Agent personal writes reject invented event references before creating orphan settings', { skip: !runtime }, async () => {
  const backing = await service()
  backing.putNote = async input => backing.calls.push(input)
  backing.removeNote = async input => backing.calls.push(input)
  backing.setPersonal = async input => backing.calls.push(input)
  for (const [name, args] of [
    ['calendar_put_note', { text: 'Must not save' }],
    ['calendar_remove_note', {}],
    ['calendar_personal_settings', { patch: { reminder: { kind: 'relative', minutes: 15 } } }],
  ]) {
    const { definition } = await tool(name, backing)
    await assert.rejects(definition.execute({ source: 'invented', uid: 'missing', ...args }), /event_not_found/)
  }
  assert.deepEqual(backing.calls, [])
})

test('list keeps every window bounded', { skip: !runtime }, async () => {
  const { definition } = await tool('calendar_list_events', await service())
  const defaults = await definition.execute({}, {})
  assert.equal(defaults.from < defaults.to, true)
  await assert.rejects(() => definition.execute({ from: '2000-01-01', to: '2099-01-01' }, {}), /wider than/)
  await assert.rejects(() => definition.execute({ from: '2026-10-10', to: '2026-10-01' }, {}), /earlier than/)
  await assert.rejects(() => definition.execute({ from: '10/10/2026' }, {}), /YYYY-MM-DD/)
})

test('create writes one record, with a repeat only when it was asked for', { skip: !runtime }, async () => {
  const single = await service()
  const first = await tool('calendar_create_event', single)
  await first.definition.execute({ title: '体检', start: '2026-10-12T09:00', end: '2026-10-12T10:00', location: '校医院' }, {})
  const written = single.calls[0].record
  assert.equal(written.source, 'manual', 'the store fills the source, as it does for the panel')
  assert.equal(written.recurrence, undefined)
  assert.match(written.uid, /^[0-9a-f-]{36}$/)
  assert.deepEqual(
    { title: written.title, start: written.start, end: written.end, location: written.location },
    { title: '体检', start: '2026-10-12T09:00', end: '2026-10-12T10:00', location: '校医院' },
  )

  const repeating = await service()
  const second = await tool('calendar_create_event', repeating)
  await second.definition.execute({ title: '组会', start: '2026-10-14T15:00', repeat: 'weekly', until: '2026-12-31' }, {})
  assert.deepEqual(repeating.calls[0].record.recurrence, { freq: 'weekly', until: '2026-12-31' })
})

test('update moves only what the call carries, and keeps the duration', { skip: !runtime }, async () => {
  const backing = await service([WEEKLY])
  const { definition } = await tool('calendar_update_event', backing)
  await definition.execute({ uid: 'series-1', start: '2026-10-09T09:00' }, {})
  const record = backing.calls[0].record
  assert.equal(record.start, '2026-10-09T09:00')
  assert.equal(record.end, '2026-10-09T10:00', 'one hour stays one hour')
  assert.equal(record.location, '理科楼 305', 'a field left out keeps its value')
  assert.deepEqual(record.recurrence, { freq: 'weekly' })
  assert.deepEqual(record.exceptions, ['2026-10-21'])

  await definition.execute({ uid: 'series-1', location: '' }, {})
  assert.equal(backing.calls[1].record.location, undefined, 'an empty string clears a field')

  await definition.execute({ uid: 'series-1', repeat: 'none' }, {})
  const single = backing.calls[2].record
  assert.equal(single.recurrence, undefined)
  assert.equal(single.exceptions, undefined, 'a single entry owns no series bookkeeping')
  await assert.rejects(() => definition.execute({ uid: 'missing' }, {}), /没有 uid 为 missing 的日程/)
})

test('delete and the single-date actions reach the matching service methods', { skip: !runtime }, async () => {
  const backing = await service([WEEKLY])
  const remove = await tool('calendar_delete_event', backing)
  assert.deepEqual(await remove.definition.execute({ uid: 'series-1' }, {}), { uid: 'series-1', removed: true })
  assert.deepEqual(backing.calls[0], { method: 'deleteEvent', input: { uid: 'series-1', source: 'manual' } })

  const one = await tool('calendar_occurrence', backing)
  await one.definition.execute({ uid: 'series-1', date: '2026-10-14', action: 'move', start: '2026-10-15T15:00' }, {})
  assert.deepEqual(backing.calls[1], {
    method: 'applyOverride',
    input: { uid: 'series-1', date: '2026-10-14', patch: { start: '2026-10-15T15:00' }, source: 'manual' },
  })
  await assert.rejects(
    () => one.definition.execute({ uid: 'series-1', date: '2026-10-14', action: 'move' }, {}),
    /至少给出/,
  )
  await one.definition.execute({ uid: 'series-1', date: '2026-10-14', action: 'cancel' }, {})
  assert.equal(backing.calls[2].method, 'cancelOccurrence')
  await one.definition.execute({ uid: 'series-1', date: '2026-10-14', action: 'reset' }, {})
  assert.equal(backing.calls[3].method, 'removeOverride')
  await one.definition.execute({ uid: 'series-1', date: '2026-10-14', action: 'restore' }, {})
  assert.equal(backing.calls[4].method, 'restoreOccurrence')
})

test('a write names the layer it means, so an imported entry is reachable and the local one is safe', { skip: !runtime }, async () => {
  // Two records of one identifier is the case the layer exists for. An agent that
  // could only name the identifier would silently edit or delete whichever the
  // default happened to be, which is the wrong record half the time.
  const shared = { ...WEEKLY, source: 'ecnu:timetable', title: '高等数学 A' }
  const backing = await service([shared, { ...WEEKLY, source: 'manual', title: '自己加的复习' }])

  const update = await tool('calendar_update_event', backing)
  await update.definition.execute({ uid: 'series-1', source: 'ecnu:timetable', title: '高等数学 B' }, {})
  assert.equal(backing.calls[0].record.title, '高等数学 B', 'the named layer is the one that changed')
  assert.equal(backing.calls[0].record.source, 'ecnu:timetable', 'and it keeps belonging to that layer')

  const remove = await tool('calendar_delete_event', backing)
  await remove.definition.execute({ uid: 'series-1', source: 'ecnu:timetable' }, {})
  assert.deepEqual(backing.calls[1], {
    method: 'deleteEvent',
    input: { uid: 'series-1', source: 'ecnu:timetable' },
  })

  const one = await tool('calendar_occurrence', backing)
  await one.definition.execute(
    { uid: 'series-1', source: 'ecnu:timetable', date: '2026-10-14', action: 'cancel' }, {},
  )
  assert.deepEqual(backing.calls[2], {
    method: 'cancelOccurrence',
    input: { uid: 'series-1', date: '2026-10-14', patch: {}, source: 'ecnu:timetable' },
  })

  // The local record of the same identifier is untouched by all three, and a call
  // that names no layer still reaches the local one, which is the default.
  assert.equal(backing.records.find(record => record.source === 'manual').title, '自己加的复习')
  await remove.definition.execute({ uid: 'series-1' }, {})
  assert.deepEqual(backing.calls[3], { method: 'deleteEvent', input: { uid: 'series-1', source: 'manual' } })
})

test('writes ask first, naming the entry and what changes, unless the session already runs without approvals', { skip: !runtime }, async () => {
  const agent = { session: { header: { id: 'session-1' } } }
  // later: what the policies after this one decide, as DSH's next() gives it.
  const decide = async (preset, exec, later = { kind: 'allow' }) => {
    const { handlers } = await tool('calendar_list_events', await service([WEEKLY, { uid: 'exam', title: 'Test 复习', start: '2026-12-20', source: 'agent:exams' }]), preset)
    let continued = 0
    const decision = await handlers[0].handler(exec, () => { continued += 1; return later })
    return { decision, continued }
  }
  const card = async (name, args) => (await decide('standard', { name, arguments: args, agent })).decision.displayReason
  assert.deepEqual(await decide('standard', { name: 'calendar_create_event', arguments: { title: '组会', start: '2026-12-12T15:00', end: '2026-12-12T16:00', location: '理科楼 A510' }, agent }), {
    decision: { kind: 'ask', reason: '允许智能体在日历中新建日程“组会”（2026-12-12 15:00–16:00，理科楼 A510）', displayReason: {
      zh: '允许智能体在日历中新建日程“组会”（2026-12-12 15:00–16:00，理科楼 A510）',
      en: 'Allow the Agent to add “组会” (2026-12-12 15:00–16:00, 理科楼 A510) to the calendar',
    }, reviewable: true },
    continued: 1,
  })
  // A later policy, such as the user's hook, that asks or refuses has its say, unmarked.
  const hook = { kind: 'ask', reason: 'hook asks' }
  assert.equal((await decide('standard', { name: 'calendar_delete_event', arguments: { uid: 'exam' }, agent }, hook)).decision, hook)
  // A stored entry is named as the calendar holds it; only the time fields read as times.
  assert.deepEqual(await card('calendar_update_event', { uid: 'series-1', start: '2026-10-07T16:00', title: 'Team 例会', location: '' }), {
    zh: '允许智能体修改日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）：标题改为 Team 例会，开始改为 2026-10-07 16:00，清空地点',
    en: 'Allow the Agent to change “组会” (2026-10-07 15:00–16:00, 理科楼 305, repeating): title to Team 例会, start to 2026-10-07 16:00, clear the place',
  })
  assert.equal((await card('calendar_delete_event', { uid: 'exam', source: 'agent:exams' })).zh, '允许智能体删除日程“Test 复习”（2026-12-20）')
  assert.equal((await card('calendar_delete_event', { uid: 'exam' })).zh, '允许智能体删除日程 uid 为 exam（日历里没有这条）')
  assert.equal((await card('calendar_occurrence', { uid: 'series-1', date: '2026-10-14', action: 'cancel' })).zh, '允许智能体把重复日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）在 2026-10-14 的那一次取消')
  // The card follows the patch the tool builds: a move leaves empty fields out, weekdays count only for a custom repeat.
  assert.equal((await card('calendar_occurrence', { uid: 'series-1', date: '2026-10-14', action: 'move', start: '2026-10-14T16:00', location: '' })).zh, '允许智能体把重复日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）在 2026-10-14 的那一次改期：开始改为 2026-10-14 16:00')
  assert.equal((await card('calendar_update_event', { uid: 'series-1', repeat: 'daily' })).zh, '允许智能体修改日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）：改为每天重复，不设截止日期')
  assert.equal((await card('calendar_update_event', { uid: 'series-1', weekdays: ['tu'] })).zh, '允许智能体修改日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）：不改任何内容')
  assert.equal((await card('calendar_update_event', { uid: 'series-1', repeat: 'custom', weekdays: ['tu', 'th'], until: '2027-01-10' })).en, 'Allow the Agent to change “组会” (2026-10-07 15:00–16:00, 理科楼 305, repeating): repeat weekly on tu th until 2027-01-10')
  assert.match((await card('calendar_occurrence', { uid: 'series-1', date: '2026-10-14', action: 'constructor' })).zh, /那一次做 constructor$/u)
  // Removing one date's note brings back the whole entry's; settings name what they set.
  const ref = { uid: 'series-1', source: 'manual', originalStart: '2026-10-14T15:00' }
  assert.equal((await card('calendar_remove_note', ref)).zh, '允许智能体移除日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）在 2026-10-14 那一次单独的私人笔记，这一次改为沿用整条日程的笔记')
  assert.deepEqual(await card('calendar_put_note', { ...ref, text: '' }), await card('calendar_remove_note', ref))
  assert.equal((await card('calendar_personal_settings', { ...ref, patch: { hidden: true, reminder: { off: true } }, clear: ['note'] })).zh, '允许智能体修改日程“组会”（2026-10-07 15:00–16:00，理科楼 305，重复日程）在 2026-10-14 那一次的个人设置：隐藏，关闭提醒，笔记改为沿用整条日程的')
  assert.equal((await card('calendar_import_source', { source: 'agent:exams', events: [], mode: 'replace' })).zh, '允许智能体把日历来源 agent:exams 完整替换为 0 条日程，这个来源里不在其中的日程会被删除')
  assert.deepEqual(await decide('danger-full-access', { name: 'calendar_delete_event', agent }), { decision: { kind: 'allow' }, continued: 1 })
  assert.deepEqual(await decide('standard', { name: 'calendar_list_events', agent }), { decision: { kind: 'allow' }, continued: 1 })
  assert.deepEqual(await decide('standard', { name: 'calendar_list_events' }), { decision: { kind: 'allow' }, continued: 1 })
  assert.equal((await decide('standard', { name: 'calendar_update_event' })).decision.kind, 'deny')
})


test('Agent repeat options use the same daily and custom weekdays as the panel', {skip:!runtime}, async()=> {
  const backing=await service()
  const {definition}=await tool('calendar_create_event',backing)
  await definition.execute({title:'Daily',start:'2026-10-19T09:00',repeat:'daily'}, {})
  assert.equal(backing.calls[0].record.recurrence.byDay.length,7)
  await definition.execute({title:'Custom',start:'2026-10-19T09:00',repeat:'custom',weekdays:['tu','th'],until:'2026-10-31'}, {})
  assert.deepEqual(backing.calls[1].record.recurrence.byDay,['tu','th'])
  await assert.rejects(()=>definition.execute({title:'Missing days',start:'2026-10-19T09:00',repeat:'custom'}, {}),/weekday/)
})

test('Agent moving an overnight entry preserves its complete duration', {skip:!runtime}, async()=> {
  const backing=await service([{uid:'overnight',title:'夜间',start:'2026-10-19T23:00',end:'2026-10-20T02:00'}])
  const {definition}=await tool('calendar_update_event',backing)
  await definition.execute({uid:'overnight',start:'2026-10-21T22:00'}, {})
  assert.equal(backing.calls[0].record.end,'2026-10-22T01:00')
})


test('Agent personal settings share the service identity and the calendar write permission gate', { skip: !runtime }, async () => {
  const calls = []
  const backing = {
    getEvent: () => ({ uid: 'same', start: '2026-10-06T09:00' }),
    async setPersonal(input) { calls.push(input) },
    personalFor(input) { return { note: { text: input.originalStart ? 'Once' : 'Series' }, reminder: { kind: 'relative', minutes: 15 } } },
  }
  const { definition, handlers } = await tool('calendar_personal_settings', backing)
  const args = { source: 'example:timetable', uid: 'same', originalStart: '2026-10-06T09:00', patch: { hidden: false }, clear: ['note'] }
  const result = await definition.execute(args)
  assert.deepEqual(calls, [{ ...args, scope: 'source' }])
  assert.equal(result.settings.note.text, 'Once')
  const decide = handlers[0].handler
  const decision = await decide({ name: 'calendar_personal_settings', arguments: args, agent: { session: {} } }, () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  const read = (await tool('calendar_read_personal', backing)).definition
  assert.equal((await read.execute({ source: args.source, uid: args.uid })).settings.note.text, 'Series')
})
