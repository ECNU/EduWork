import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBundledSkillProvider, parseSkillFrontmatter, registerBundledSkill } from '../lib/skills.js'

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

test('calendar bundled skill provider reads SKILL.md and yields when host manages it', async t => {
  const prev = process.env.DSH_BUNDLED_SKILL_DIR
  delete process.env.DSH_BUNDLED_SKILL_DIR
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_BUNDLED_SKILL_DIR
    else process.env.DSH_BUNDLED_SKILL_DIR = prev
  })

  const provider = createBundledSkillProvider()
  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].name, 'calendar-management')
  assert.equal(candidates[0].rank, 600)
  const loaded = await provider.get(candidates[0])
  assert.match(loaded.content, /calendar_list_events/)

  const dir = await mkdtemp(join(tmpdir(), 'calendar-host-skills-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'calendar-management'), { recursive: true })
  await writeFile(join(dir, 'calendar-management/SKILL.md'), '---\nname: calendar-management\ndescription: host\n---\nhost\n')
  process.env.DSH_BUNDLED_SKILL_DIR = dir
  assert.deepEqual(await provider.list(), [])
  assert.equal(await provider.get(candidates[0]), undefined)
})

test('calendar bundled skill registration is idempotent on real DSH SkillRegistry', { skip: !runtime }, async t => {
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
    assert.deepEqual((await ctx.skills.list()).map(item => item.name), ['calendar-management'])
    second()
    assert.deepEqual((await ctx.skills.list()).map(item => item.name), ['calendar-management'])
    first()
    assert.deepEqual(await ctx.skills.list(), [])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('parseSkillFrontmatter handles YAML multiline block scalars and provider memoizes SKILL.md', async () => {
  const literal = parseSkillFrontmatter([
    '---',
    'name: demo-literal',
    'description: |-',
    '  First line',
    '  Second line',
    'when-to-use: >-',
    '  Folded line one',
    '  folded line two',
    '',
    '  Paragraph two',
    '---',
    '# Body',
  ].join('\n'))
  assert.equal(literal.data.name, 'demo-literal')
  assert.equal(literal.data.description, 'First line\nSecond line')
  assert.equal(literal.data['when-to-use'], 'Folded line one folded line two\n\nParagraph two')
  assert.equal(literal.body, '# Body')

  const prev = process.env.DSH_BUNDLED_SKILL_DIR
  delete process.env.DSH_BUNDLED_SKILL_DIR
  try {
    const provider = createBundledSkillProvider()
    const [first, second] = await Promise.all([provider.list(), provider.list()])
    assert.equal(first[0].description, second[0].description)
    const ac = new AbortController()
    ac.abort(new Error('cancelled'))
    await assert.rejects(() => provider.list({ signal: ac.signal }), /cancelled/)
  } finally {
    if (prev !== undefined) process.env.DSH_BUNDLED_SKILL_DIR = prev
  }
})
