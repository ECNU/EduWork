import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { DesktopLifecycle } from '../../dsh-electron/src/lifecycle.mjs'
import { prepareNative } from '../prepare-native.mjs'

const upstream = process.env.EDUWORK_DSH040_UPSTREAM
const runtime = process.env.EDUWORK_DSH040_RUNTIME

test('compiled 0.4 task admission, cold reminders and quit consistency', {
  skip: !runtime || !upstream,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-tasks040-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'host')
  await prepareNative({ upstream, output, dsh040: true })
  const emitted = file => import(pathToFileURL(join(output, 'desktop-host/lib', file)))
  const { installDesktopUpdateTaskControl } = await emitted('update-tasks.js')
  const { installDesktopQuitInspection } = await emitted('quit-inspection.js')
  const require = createRequire(resolve(runtime, 'package.json'))
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const live = [], jobs = new Map(), reminders = [], activity = []
  ctx.provide('agents', { list: () => live })
  ctx.provide('jobs', { list: id => jobs.get(id) ?? [] })
  ctx.provide('schedule', { catalog: async () => reminders })
  ctx.on('workspace/session-activity', async () => activity)
  let handled = 0
  // A profile can handle requests without calling next(). Register it first.
  ctx.on('connection/request', async ({ wait }, response) => {
    handled++
    response.writeHead(200)
    if (wait) await wait
    response.end()
  })
  const control = installDesktopUpdateTaskControl(ctx)
  const inspect = installDesktopQuitInspection(ctx)
  const lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({ updateTasks: control, stop: () => assert.fail('unexpected update handoff') })
  async function request(wait) {
    let code, ended = false
    const response = { writeHead: status => { code = status }, end: () => { ended = true } }
    await ctx.waterfall('connection/request', { wait }, response, () => assert.fail('unhandled request'))
    assert.ok(ended)
    return code
  }
  async function check(active, scheduledTasks = false) {
    assert.equal(await control('inspect'), active)
    assert.deepEqual(await inspect(), { activeTasks: active !== null, scheduledTasks })
  }
  await check(null)
  reminders.push({ status: 'active' })
  await check(null, true)
  reminders[0].status = 'paused'
  await check(null)
  const agent = { id: 'A', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
  live.push(agent)
  activity.push({ kind: 'schedule' })
  await check(null, true)
  activity.pop()
  for (const queue of Object.values(agent.inbox)) {
    queue.push({})
    await check('session')
    queue.pop()
  }
  for (const owner of [undefined, agent.id]) {
    jobs.set(owner, [{ status: 'running' }])
    await check('background')
    jobs.get(owner)[0].status = 'stopping'
    await check('background')
    agent.status = 'running'
    await check('session')
    agent.status = 'idle'
    jobs.clear()
  }
  await check(null)
  const installing = lifecycle.prepareUpdateStop(null)
  agent.inbox.nextTurn.push({})
  await assert.rejects(installing, /New tasks started/)
  agent.inbox.nextTurn.pop()
  assert.equal(await request(), 200)
  const stream = Promise.withResolvers()
  const pending = request(stream.promise)
  try {
    // The upstream drain has a bounded wait. A long response must not bypass
    // admission or prevent checking for work that arrived during confirmation.
    const lock = control('lock')
    assert.equal(await request(), 503)
    assert.equal(handled, 2)
    jobs.set(agent.id, [{ status: 'running' }])
    assert.equal(await lock, 'background')
    assert.equal(await request(), 503)
    await control('unlock')
    assert.equal(await request(), 200)
  } finally {
    stream.resolve()
    assert.equal(await pending, 200)
  }
  const stale = control('lock')
  await control('unlock')
  await assert.rejects(stale, /superseded/)
  assert.equal(await request(), 200)
})
