import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBundledSkillProvider, registerBundledSkill } from '../lib/skills.js'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const require = runtime ? createRequire(join(runtime, 'package.json')) : undefined
const runtimeParent = runtime ? pathToFileURL(join(runtime, 'package.json')).href : undefined
const load = name => import(pathToFileURL(require.resolve(name)).href)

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

test('subscriptions bundled skill provider reads SKILL.md and yields when host manages it', async t => {
  const prev = process.env.DSH_BUNDLED_SKILL_DIR
  delete process.env.DSH_BUNDLED_SKILL_DIR
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_BUNDLED_SKILL_DIR
    else process.env.DSH_BUNDLED_SKILL_DIR = prev
  })

  const provider = createBundledSkillProvider()
  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].name, 'calendar-subscriptions')
  assert.equal(candidates[0].rank, 600)
  const loaded = await provider.get(candidates[0])
  assert.match(loaded.content, /calendar_subscribe/)

  const dir = await mkdtemp(join(tmpdir(), 'subs-host-skills-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'calendar-subscriptions'), { recursive: true })
  await writeFile(join(dir, 'calendar-subscriptions/SKILL.md'), '---\nname: calendar-subscriptions\ndescription: host\n---\nhost\n')
  process.env.DSH_BUNDLED_SKILL_DIR = dir
  assert.deepEqual(await provider.list(), [])
  assert.equal(await provider.get(candidates[0]), undefined)
})

test('subscriptions bundled skill registration is idempotent on real DSH SkillRegistry', { skip: !runtime }, async t => {
  bindRuntime()
  const prev = process.env.DSH_BUNDLED_SKILL_DIR
  delete process.env.DSH_BUNDLED_SKILL_DIR
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_BUNDLED_SKILL_DIR
    else process.env.DSH_BUNDLED_SKILL_DIR = prev
  })

  const [{ Context }, skillMod] = await Promise.all([load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-skill')])
  const ctx = new Context()
  try {
    await ctx.plugin(skillMod.default ?? skillMod.SkillRegistry)
    const first = registerBundledSkill(ctx.skills)
    const second = registerBundledSkill(ctx.skills)
    assert.deepEqual((await ctx.skills.list()).map(item => item.name), ['calendar-subscriptions'])
    second()
    assert.deepEqual((await ctx.skills.list()).map(item => item.name), ['calendar-subscriptions'])
    first()
    assert.deepEqual(await ctx.skills.list(), [])
  } finally {
    await ctx.fiber.dispose()
  }
})
