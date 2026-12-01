import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const require = runtime ? createRequire(join(runtime, 'package.json')) : undefined
const runtimeParent = runtime ? pathToFileURL(join(runtime, 'package.json')).href : undefined
const pkgRoot = fileURLToPath(new URL('../', import.meta.url))
const repoRoot = resolve(pkgRoot, '../..')
const calendarDir = join(repoRoot, 'dsh-plugins/calendar')
const subscriptionsDir = join(repoRoot, 'dsh-plugins/calendar-subscriptions')
const load = name => import(pathToFileURL(require.resolve(name)).href)

let hooks
function bindRuntime() {
  hooks ??= registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@eduwork/dsh-calendar' || specifier.startsWith('@eduwork/dsh-calendar/')) {
        const file = specifier === '@eduwork/dsh-calendar' ? 'lib/index.js' : specifier === '@eduwork/dsh-calendar/ics' ? 'lib/ics.js' : null
        if (file) return { url: pathToFileURL(join(calendarDir, file)).href, shortCircuit: true }
      }
      if (specifier === 'zod' || specifier.startsWith('@deepseek-ai/')) {
        return nextResolve(specifier, { ...context, parentURL: runtimeParent })
      }
      return nextResolve(specifier, context)
    },
  })
}

test.after(() => hooks?.deregister())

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

async function loadStackModules() {
  bindRuntime()
  const [cordis, hub, json, domain, skillMod, calendarMod, subsMod, academicMod] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/dsh-storage'),
    load('@deepseek-ai/dsh-storage-json'),
    load('@deepseek-ai/dsh-storage-domain'),
    load('@deepseek-ai/dsh-skill'),
    import(pathToFileURL(join(calendarDir, 'lib/index.js')).href),
    import(pathToFileURL(join(subscriptionsDir, 'lib/index.js')).href),
    import('../lib/index.js'),
  ])
  return {
    Context: cordis.Context,
    storageHub: hub,
    storageJson: json,
    storageDomain: domain,
    SkillRegistry: skillMod.default ?? skillMod.SkillRegistry,
    CalendarService: calendarMod.CalendarService,
    CalendarSubscriptions: subsMod.default,
    AcademicCalendar: academicMod.default,
  }
}

async function withFullStack(root, body, { pluginConfig = {} } = {}) {
  const mods = await loadStackModules()
  const ctx = new mods.Context()
  try {
    await ctx.plugin(mods.storageHub.default ?? mods.storageHub)
    await ctx.plugin(mods.storageJson, { root: join(root, 'storages') })
    await ctx.plugin(mods.storageDomain, { backend: 'json' })
    await ctx.plugin(mods.SkillRegistry)
    await ctx.plugin(mods.CalendarService, pluginConfig.calendar ?? {})
    await ctx.plugin(mods.CalendarSubscriptions, pluginConfig.subscriptions ?? {})
    await ctx.plugin(mods.AcademicCalendar, pluginConfig.academic ?? {})
    await ctx.calendarSubscriptions.ready
    await ctx.academicCalendar.ready
    return await body(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

async function withJsonServer(initialBody, body) {
  let payload = initialBody
  let status = 200
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(status === 200 ? payload : '')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}/calendar.json`
  try {
    return await body({
      url,
      set(nextPayload, nextStatus = 200) {
        payload = nextPayload
        status = nextStatus
      },
    })
  } finally {
    await new Promise(done => { server.close(done); server.closeAllConnections() })
  }
}

test('all three packages register bundled Skills automatically, idempotently, and yield to EduWork host assembly', { skip: !runtime }, async () => {
  await withRoot('academic-skills-', async root => {
    const previousDir = process.env.DSH_BUNDLED_SKILL_DIR
    delete process.env.DSH_BUNDLED_SKILL_DIR
    try {
      // 1. Clean DSH profile: all 3 bundled skills register and load cleanly.
      await withFullStack(root, async ctx => {
        const listed = await ctx.skills.list()
        assert.deepEqual(listed.map(item => item.name), [
          'academic-calendar',
          'calendar-management',
          'calendar-subscriptions',
        ])
        for (const summary of listed) {
          assert.equal(summary.source, 'bundled')
          assert.equal(summary.resourceBase?.kind, 'directory')
          const loaded = await ctx.skills.get(summary.name)
          assert.ok(loaded?.content.length > 40, `${summary.name} body should load`)
        }

        // 2. Idempotency: re-calling registerBundledSkill does not throw or tear down the winner.
        const { registerBundledSkill } = await import('../lib/skills.js')
        const duplicateDispose = registerBundledSkill(ctx.skills)
        duplicateDispose()
        assert.ok(await ctx.skills.get('academic-calendar'), 'disposing duplicate registration keeps active skill')

        // 3. Higher-priority user override (rank 400) wins cleanly over bundled rank (600).
        const removeOverride = ctx.skills.registerProvider(() => ({
          name: 'user-override-test',
          async list() {
            return [{
              name: 'academic-calendar',
              description: 'User custom academic calendar guidance',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'user-dsh',
              provider: 'user-override-test',
              rank: 400,
              locator: 'custom',
            }]
          },
          async get() {
            return {
              name: 'academic-calendar',
              description: 'User custom academic calendar guidance',
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'user-dsh',
              provider: 'user-override-test',
              content: 'Custom override content',
            }
          },
        }))
        const overridden = await ctx.skills.get('academic-calendar')
        assert.equal(overridden?.provider, 'user-override-test')
        assert.equal(overridden?.content, 'Custom override content')
        removeOverride()
        const restored = await ctx.skills.get('academic-calendar')
        assert.equal(restored?.provider, 'eduwork-academic-calendar-bundled')
      })

      // 4. EduWork assembly compatibility: when DSH_BUNDLED_SKILL_DIR already holds the 3 skills,
      // package providers yield so host skill-control-native remains sole owner (and disable toggles work).
      const hostSkillDir = join(root, 'eduwork-product-skills')
      for (const name of ['calendar-management', 'calendar-subscriptions', 'academic-calendar']) {
        await mkdir(join(hostSkillDir, name), { recursive: true })
        await writeFile(join(hostSkillDir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Host managed ${name}\n---\nHost edition body.\n`)
      }
      process.env.DSH_BUNDLED_SKILL_DIR = hostSkillDir
      await withFullStack(root, async ctx => {
        const listed = await ctx.skills.list()
        assert.deepEqual(listed, [], 'package providers yield when host manages bundled skills under DSH_BUNDLED_SKILL_DIR')
      })
      delete process.env.DSH_BUNDLED_SKILL_DIR

      // 5. Explicit config opt-out { skills: false } skips registration.
      await withFullStack(root, async ctx => {
        const listed = await ctx.skills.list()
        assert.deepEqual(listed, [])
      }, { pluginConfig: { calendar: { skills: false }, subscriptions: { skills: false }, academic: { skills: false } } })
    } finally {
      if (previousDir === undefined) delete process.env.DSH_BUNDLED_SKILL_DIR
      else process.env.DSH_BUNDLED_SKILL_DIR = previousDir
    }
  })
})

test('multi-school subscriptions switch cleanly, reject corrupted or conflicting feeds, and survive offline restart', { skip: !runtime }, async () => {
  const university = JSON.parse(await readFile(join(pkgRoot, 'examples/university-three-term.json'), 'utf8'))
  const college = JSON.parse(await readFile(join(pkgRoot, 'examples/college-two-semester.json'), 'utf8'))

  await withRoot('academic-multi-school-', async root => {
    await withJsonServer(JSON.stringify(university), async uniServer => {
      await withJsonServer(JSON.stringify(college), async colServer => {
        let uniFeedId
        await withFullStack(root, async ctx => {
          const uniAdded = await ctx.calendarSubscriptions.addFeed({
            label: '示例综合大学 2026-2027',
            url: uniServer.url,
            format: 'academic-calendar',
          })
          assert.equal(uniAdded.refresh.state, 'ready')
          uniFeedId = uniAdded.feed.id

          const colAdded = await ctx.calendarSubscriptions.addFeed({
            label: '示例理工学院 2026-2027',
            url: colServer.url,
            format: 'academic-calendar',
          })
          assert.equal(colAdded.refresh.state, 'ready')

          const choices = ctx.calendar.annotationChoices().filter(item => item.group === 'academic-calendar')
          assert.equal(choices.length, 2)
          const uniChoice = choices.find(item => item.label.includes('示例综合大学'))
          const colChoice = choices.find(item => item.label.includes('示例理工学院'))
          assert.ok(uniChoice && colChoice)

          // Default selection is University: 2027-07-05 is summer short term week 2.
          assert.equal(ctx.academicCalendar.query({ from: '2027-07-05' }).days[0].term.id, 'summer')
          assert.equal(ctx.academicCalendar.query({ from: '2027-07-05' }).days[0].week, 2)

          // Switch to College without modifying any plugin code.
          await ctx.calendar.selectAnnotations({ group: 'academic-calendar', id: colChoice.id })
          const colJuly = ctx.academicCalendar.query({ from: '2027-07-05' }).days[0]
          assert.equal(colJuly.status, 'break')
          assert.equal(colJuly.break.name, '暑假')
          const colOpen = ctx.academicCalendar.query({ from: '2026-09-02' }).days[0]
          assert.equal(colOpen.term.id, 'semester-1')
          assert.equal(colOpen.term.actualFirstDay, '2026-09-02')

          // Switch back to University and test corrupted + same-revision conflicting feeds.
          await ctx.calendar.selectAnnotations({ group: 'academic-calendar', id: uniChoice.id })
          uniServer.set('{not valid json')
          await assert.rejects(ctx.calendarSubscriptions.refresh(uniFeedId))
          assert.equal(ctx.academicCalendar.query({ from: '2027-07-05' }).days[0].term.id, 'summer')

          const conflicting = structuredClone(university)
          conflicting.terms[0].name = '同版本篡改学期名'
          uniServer.set(JSON.stringify(conflicting))
          await assert.rejects(ctx.calendarSubscriptions.refresh(uniFeedId), /revision_conflict/)
          assert.equal(ctx.academicCalendar.query({ from: '2026-09-07' }).days[0].term.name, '秋季学期')

          // Monotonic revision increment applies cleanly.
          conflicting.revision = 2
          conflicting.terms[0].name = '秋季学期（修订版）'
          uniServer.set(JSON.stringify(conflicting))
          await ctx.calendarSubscriptions.refresh(uniFeedId)
          assert.equal(ctx.academicCalendar.query({ from: '2026-09-07' }).days[0].term.name, '秋季学期（修订版）')
        })

        // Offline restart: both servers down, cached snapshots still queryable and switchable.
        uniServer.set('', 503)
        colServer.set('', 503)
        await withFullStack(root, async ctx => {
          for (const handle of ctx.calendarSubscriptions.handles.values()) await handle.ready
          assert.equal(ctx.academicCalendar.query({ from: '2026-09-07' }).days[0].term.name, '秋季学期（修订版）')
          const colChoice = ctx.calendar.annotationChoices().find(item => item.label.includes('示例理工学院'))
          await ctx.calendar.selectAnnotations({ group: 'academic-calendar', id: colChoice.id })
          assert.equal(ctx.academicCalendar.query({ from: '2027-07-05' }).days[0].status, 'break')
        })
      })
    })
  })
})
