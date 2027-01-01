// Child of calendar.test.mjs. Only run against its private Web profile.
import assert from 'node:assert/strict'
import { realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bootModule } from './check.mjs'

const [runtime, phase] = process.argv.slice(2)
const home = process.env.DSH_HOME
assert.equal(home, join(process.cwd(), 'dsh'))
assert.ok(['create', 'disabled', 'reopen'].includes(phase))
const bundle = '@eduwork/dsh-academic-calendar'
const expected = ['calendar', 'calendar-subscriptions', 'academic-calendar'].flatMap(id => [
  [id, '@eduwork/dsh-' + id],
  [id + '-tools', '@eduwork/dsh-' + id + '/tools'],
])
const active = phase !== 'disabled'
const boot = await bootModule(runtime)
const { runProfile } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')))
const { ctx, shutdown } = await runProfile({
  profile: 'web', environment: boot.loadLayeredEnv('dsh'), patchFiles: [],
  args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
})

async function checkEntries() {
  const names = new Map(expected)
  const entries = [...ctx.loader.entries()].filter(e => names.has(e.options.id) || e.options.name.startsWith('@eduwork/'))
  const loaded = entries.filter(e => !e.disabled && e.fiber?.state === 2)
  assert.deepEqual(loaded.map(e => [e.options.id, e.options.name]).sort(), active ? [...expected].sort() : [])
  for (const entry of loaded) {
    const name = entry.options.name
    const resolved = ctx.pluginPackages.packageOf(name, entry.parent.tree.ctx.baseUrl)
    const local = join(ctx.profileContext.dir, 'node_modules', name.replace(/\/tools$/, ''), 'package.json')
    assert.equal(await realpath(resolved.manifestPath), await realpath(local), name)
  }
  const list = () => ctx.pluginManager.listBundles({ names: [bundle] })
  const [item] = await list()
  assert.equal(item.name, bundle)
  assert.equal(item.enabled, active)
  assert.equal((await list())[0].enabled, active)
  if (!active) {
    for (const tool of ['calendar_list_events', 'calendar_subscriptions', 'academic_courses']) {
      assert.equal(ctx.tools.get(tool), undefined, tool + ' survived bundle deactivation')
    }
  }
  return loaded.map(e => e.options.id)
}

async function exercise() {
  await Promise.all([ctx.calendarSubscriptions.ready, ctx.academicCalendar.ready])
  const day = '2027-07-05'
  const event = { uid: 'eduwork-test', title: '合成日程', start: day + 'T10:00' }
  if (phase === 'create') await ctx.calendar.putEvent(event)
  const denied = await ctx.tools.execute({
    calls: [{ id: 'write', name: 'calendar_create_event', arguments: JSON.stringify({ title: '无会话写入', start: day + 'T11:00' }) }],
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(denied.results[0].result.isError, true)
  assert.match(JSON.stringify(denied.results[0].result), /日历写入需要关联智能体会话/u)
  const calls = [
    ['calendar_list_events', { from: day, to: day }],
    ['calendar_subscriptions', {}],
    ['academic_courses', {}],
  ].map(([name, input]) => ({ id: name, name, arguments: JSON.stringify(input) }))
  const { results } = await ctx.tools.execute({ calls, signal: AbortSignal.timeout(15000) })
  const [calendar, subscriptions, courses] = results.map(({ result }, i) => {
    assert.ok(!result.isError, calls[i].name + ': ' + JSON.stringify(result))
    return result.value
  })
  assert.deepEqual(calendar.events.map(e => e.title), [event.title])
  assert.deepEqual(subscriptions.feeds, [])
  assert.deepEqual(JSON.parse(courses.result), [])
  return calls.map(c => c.name)
}

let code = 1
try {
  const entries = await checkEntries()
  const tools = active ? await exercise() : []
  if (phase !== 'reopen') {
    await ctx.pluginManager.setBundleEnabled(bundle, !active)
    const [updated] = await ctx.pluginManager.listBundles({ names: [bundle] })
    assert.equal(updated.enabled, !active)
  }
  await writeFile(join(home, phase + '.json'), JSON.stringify({ phase, entries, tools }))
  code = 0
} catch (error) {
  console.error(error)
} finally {
  await shutdown.shutdown(code)
}
process.exitCode = code
