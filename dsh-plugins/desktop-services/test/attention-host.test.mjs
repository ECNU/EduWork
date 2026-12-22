import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { startNativeBridge } from '../../../dsh-electron/src/native-vault.mjs'
import { TaskNotifications } from '../../../dsh-electron/src/task-notifications.mjs'
import { notificationDefaults } from '../lib/attention.js'

const runtime = process.env.EDUWORK_TEST_RUNTIME
// Announce real in-memory sessions so the same event and scope hooks run as on desktop.
async function sessionFactory(ctx, load) {
  const { SessionStore } = await load('@deepseek-ai/dsh-session-store')
  const { SessionDataService, ArraySessionData } = await load('@deepseek-ai/dsh-session-data')
  const { checkSessionLog, SESSION_FORMAT_VERSION } = await load('@deepseek-ai/dsh-session')
  await ctx.plugin(SessionDataService)
  await ctx.plugin(SessionStore)
  return (id, options) => {
    const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd: process.cwd(),
      isSeeded: false, delegationDepth: 0, ...options }
    const data = new ArraySessionData(checkSessionLog(id, header, [], 0, 'snapshot'), ctx.sessionData)
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    ctx.effect(() => ctx.sessions.enter(session))
    ctx.sessions.announce(session)
    return session
  }
}

// A fake offers only methods the Runtime's AgentRegistry has, so an API that DSH removes fails here.
async function fakeAgents(ctx, Service, load, methods) {
  const { AgentRegistry } = await load('@deepseek-ai/dsh-agent')
  for (const name of Object.keys(methods)) assert.equal(typeof AgentRegistry.prototype[name], 'function', `AgentRegistry has no ${name}()`)
  Object.assign(new Service(ctx, 'agents'), methods)
}

test('real Cordis session events and authenticated desktop bridge preserve pending decisions under both configuration APIs', { skip: !runtime }, async t => {
  const req = createRequire(join(runtime, 'package.json')), load = name => import(pathToFileURL(req.resolve(name)))
  const [{ Context, Service }, { default: Settings }] = await Promise.all([load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-settings')])
  const hook = registerHooks({ resolve(name, context, next) { return next(name, name.startsWith('@deepseek-ai/') ? { ...context, parentURL: pathToFileURL(join(runtime, 'package.json')).href } : context) } })
  const { default: Desktop } = await import('../lib/index.js')
  const { default: Notifications } = await import('../../notifications/lib/index.js')
  hook.deregister()
  const shell = new TaskNotifications({ foreground: () => false, show() {}, publish() {}, dismiss() {}, changed() {} })
  let bridgeUnavailable = true
  const bridge = await startNativeBridge({ vault: { flush: async () => {} }, attention: value => {
    if (bridgeUnavailable) throw new Error('fixture bridge unavailable')
    return shell.handle(value)
  } })
  t.after(() => bridge.close())
  class MemorySettings extends Settings {
    writable = true
    async load() { return {} }
    async persist(ns, value) { this.publish({ [ns]: value }) }
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const boundary = new Service(ctx, 'desktopBoundary'); boundary.ready = Promise.resolve(bridge.bootstrap)
  const createSession = await sessionFactory(ctx, load)
  await fakeAgents(ctx, Service, load, { get: id => id === 'fixture' ? { id } : undefined })
  const nativeSettings = typeof Settings.prototype.register !== 'function'
  if (nativeSettings) {
    // Native forms belong to Loader; this test supplies its presentation seam.
    // Full Loader/configuration wiring is exercised in desktop acceptance.
    const presentation = new Service(ctx, 'settings')
    presentation.configure = () => () => {}
  } else await ctx.plugin(MemorySettings)
  const notificationPlugin = await ctx.plugin(Notifications, { events: {} })
  const preferences = { ...notificationDefaults, preview: !nativeSettings }
  await ctx.plugin(Desktop, nativeSettings
    ? preferences
    : { notifications: { preview: true } })
  const service = ctx.desktopServices
  assert.ok(service?.attention)
  const listed = []
  ctx.on('desktop-services/notices', (items, preferences) => listed.push({ kinds: items.map(item => item.kind), preview: preferences.preview }))
  ctx.on('desktop-services/notices', () => { throw new Error('fixture listener fails') })
  if (!nativeSettings) {
    assert.equal(ctx.settings.get('eduwork-notifications').preview, true)
    await ctx.settings.update('eduwork-notifications', { preview: false })
    assert.equal(ctx.settings.get('eduwork-notifications').preview, false)
  }
  const notices = ctx.notifications.register(ctx, { version: 1, source: 'fixture', label: 'Fixture',
    events: [{ id: 'reminder', label: 'Reminder', level: 'info', requiresAction: false, actions: ['open'] }], onAction: ({ target }) => target })
  const publish = id => notices.publish({ id, event: 'reminder', title: 'Reminder', target: { id } })
  await assert.rejects(publish('unavailable'), /unavailable/)
  assert.ok(listed.length > 0, 'listeners hear the list while the desktop is unavailable')
  bridgeUnavailable = false
  const session = createSession('fixture')
  session.append('turn/start', { turn: 0 })
  session.append('approval/asked', { id: 'permit', toolName: 'fixture' })
  await service.attention.flush()
  assert.equal(shell.items.size, 1, 'a failing listener does not stop the desktop')
  assert.deepEqual(listed.at(-1), { kinds: ['approval'], preview: false })
  assert.equal(shell.preferences.preview, false)
  const entry = shell.menu()[0]; entry.click()
  const view = await service.attention.view({ sessionId: '' })
  assert.equal(view.target.sessionId, 'fixture')
  session.append('approval/decided', { id: 'permit', outcome: 'rejected' })
  await service.attention.flush()
  assert.equal(shell.items.size, 0)
  const { baseURL, token } = bridge.bootstrap.nativeBridge
  const call = (body, headers) => fetch(baseURL + '/v1/extensions/attention', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  assert.equal((await call({ action: 'view', sessionId: '' }, { origin: 'dsh-app://app', authorization: 'Bearer ' + token })).status, 403)
  assert.equal((await call({ action: 'view', sessionId: '' }, {})).status, 403)
  assert.equal((await call({ action: 'execute', command: 'bad' }, { authorization: 'Bearer ' + token })).status, 400)
  const { key } = await publish('one')
  assert.equal(shell.items.get(key).kind, 'plugin')
  notices.withdraw('one'); await service.attention.flush()
  assert.equal(shell.items.has(key), false)
  const nativeBridge = service.notificationBridge.bind(service)
  service.notificationBridge = async body => { const result = await nativeBridge(body); delete result.pluginNotifications; return result }
  await service.attention.flush()
  await assert.rejects(publish('unsupported'), /does not support/)
  service.attention.put({ key: 'still-works', kind: 'approval', sessionId: 'fixture', title: '' })
  await service.attention.flush()
  assert.equal(shell.items.get('still-works').kind, 'approval')
  await notificationPlugin.dispose()
  assert.ok(ctx.desktopServices.attention === service.attention, 'disabling plugin notices must not recreate the core observer')
  assert.equal(service.attention.notifications, undefined)
  session.append('turn/start', { turn: 1 })
  assert.equal(service.attention.closed, false)
  assert.equal(service.attention.turns.get('fixture'), 1)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.ok([...service.attention.items.values()].some(row => row.kind === 'completed'), 'completion reaches Host observer')
  await service.attention.flush()
  assert.equal([...shell.items.values()].some(row => row.kind === 'completed'), true)
})

test('real session headers attribute subagent turns to the conversation that delegated them', { skip: !runtime }, async t => {
  const req = createRequire(join(runtime, 'package.json')), load = name => import(pathToFileURL(req.resolve(name)))
  const [{ Context, Service }] = await Promise.all([load('@deepseek-ai/cordis')])
  const { DesktopAttention, notificationDefaults, observeDesktopAttention } = await import('../lib/attention.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const createSession = await sessionFactory(ctx, load)
  const live = new Map()
  await fakeAgents(ctx, Service, load, { get: id => live.get(id) })
  const attention = new DesktopAttention({ bridge: async () => ({ seen: [] }), preferences: () => notificationDefaults })
  observeDesktopAttention(ctx, attention)
  const open = (id, meta) => { const session = createSession(id, meta); live.set(id, { id, session }); return session }
  const root = open('root'), child = open('child', { parentSession: 'root', origin: 'subagent', delegationDepth: 1 })
  const grandchild = open('grandchild', { parentSession: child.id, origin: 'subagent', delegationDepth: 2 })
  // A fork shares the lineage field without the subagent origin.
  const fork = open('fork', { parentSession: 'root' })
  root.append('turn/start', { turn: 0 }); grandchild.append('turn/start', { turn: 0 }); fork.append('turn/start', { turn: 0 })
  assert.deepEqual([...attention.delegated], [['grandchild', 'root']])
  root.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  assert.equal(attention.items.size, 0)
  grandchild.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  root.append('turn/start', { turn: 1 }); root.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal([...attention.items.values()][0].kind, 'completed')
  // Neither a subagent nor a session without a live agent becomes a task; a fork is a conversation of its own.
  child.append('turn/start', { turn: 0 }); child.append('turn/end', { turn: 0, reason: { kind: 'failed' } })
  const detached = createSession('detached')
  detached.append('turn/start', { turn: 0 }); detached.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  fork.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  assert.deepEqual([...attention.items.values()].map(item => item.sessionId), ['root', 'fork'])
})

test('temporary side chats never become tray tasks', { skip: !runtime }, async t => {
  const req = createRequire(join(runtime, 'package.json')), load = name => import(pathToFileURL(req.resolve(name)))
  const [{ Context, Service }] = await Promise.all([load('@deepseek-ai/cordis')])
  const { DesktopAttention, notificationDefaults, observeDesktopAttention } = await import('../lib/attention.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const createSession = await sessionFactory(ctx, load)
  // The side chat is a top-level agent, so only the id prefix keeps it out.
  await fakeAgents(ctx, Service, load, { get: id => id === 'side-fixture' ? { id } : undefined })
  const attention = new DesktopAttention({ bridge: async () => ({ seen: [] }), preferences: () => notificationDefaults })
  observeDesktopAttention(ctx, attention)
  const session = createSession('side-fixture')
  session.append('turn/start', { turn: 0 })
  // A decision the side chat is waiting on still reaches the tray.
  session.append('approval/asked', { id: 'permit', toolName: 'fixture' })
  assert.deepEqual([...attention.items.values()].map(row => row.kind), ['approval'])
  session.append('approval/decided', { id: 'permit', outcome: 'approved' })
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  assert.equal(attention.items.size, 0)
})

test('real goal driver: a round-limit or queue-failure block after the held turn is reported once as needing attention', { skip: !runtime }, async t => {
  const req = createRequire(join(runtime, 'package.json')), load = name => import(pathToFileURL(req.resolve(name)))
  const [{ Context, Service }, { default: Projections }, { default: Goals }, driver] = await Promise.all([load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-goal'), load('@deepseek-ai/dsh-goal-round-driver')])
  const { DesktopAttention, notificationDefaults, observeDesktopAttention } = await import('../lib/attention.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const createSession = await sessionFactory(ctx, load); new Projections(ctx)
  const live = new Map()
  await fakeAgents(ctx, Service, load, { get: id => live.get(id), list: () => [...live.values()], withoutInitiator: run => run(), currentInitiator: () => undefined })
  await ctx.plugin(Goals); await ctx.plugin(driver)
  const attention = new DesktopAttention({ bridge: async () => ({ seen: [] }), preferences: () => notificationDefaults, goal: id => ctx.goals.get(live.get(id)) })
  observeDesktopAttention(ctx, attention)
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  // An idle root agent whose follow-up either queues the driver's round or throws.
  const open = id => {
    const agent = { id, session: createSession(id), status: 'idle', queued: [], refuse: false, inbox: { nextStep: [], nextTurn: [], prepend() {} },
      followup(message) { if (this.refuse) throw Error('queue closed'); this.queued.push(message) }, cancel() {}, whenIdle: async () => {} }
    live.set(id, agent); return agent
  }
  const turn = async (agent, n, run = () => {}) => {
    agent.status = 'running'; agent.session.append('turn/start', { turn: n }); run()
    agent.session.append('turn/end', { turn: n, reason: { kind: 'completed' } })
    agent.status = 'idle'; ctx.emit('agent/status', { agent, status: 'idle' }); await settle()
  }
  const kinds = () => [...attention.items.values()].map(item => item.kind)

  // Round limit: the first turn arms the goal, the driver queues round 1, and after it the driver blocks.
  const limited = open('limited')
  await turn(limited, 0, () => ctx.goals.create(limited, { objective: 'synthetic', maxGoalRounds: 1 }))
  assert.equal(limited.queued.length, 1); assert.deepEqual(kinds(), [])
  const [round] = limited.queued
  ctx.emit('agent/inbox/claimed', { agent: limited, message: round })
  await turn(limited, 1, () => limited.session.append('user/message', round, { surfaceOp: 'append' }))
  assert.equal(ctx.goals.get(limited).blockedReason.code, 'round-limit')
  assert.deepEqual(kinds(), ['failed'])

  // Queue failure: no further turn ends after the driver blocks the goal.
  const stuck = open('stuck'); stuck.refuse = true
  await turn(stuck, 0, () => ctx.goals.create(stuck, { objective: 'synthetic', maxGoalRounds: 3 }))
  assert.equal(ctx.goals.get(stuck).blockedReason.code, 'queue-failed')
  assert.deepEqual(kinds(), ['failed', 'failed'])

  // Without a goal a completed turn is reported at once, and only once.
  const plain = open('plain')
  await turn(plain, 0)
  ctx.emit('goal/changed', { agent: plain, change: { operation: 'block' } })
  assert.deepEqual(kinds(), ['failed', 'failed', 'completed'])
})
