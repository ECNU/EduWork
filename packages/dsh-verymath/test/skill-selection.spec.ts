import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import { mountRootInclude, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import VeryMath from '../src/core/index.ts'
import { parseFrontmatter } from '../src/core/skills.ts'

let directory: string | undefined
let context: Context | undefined
afterEach(async () => { await context?.fiber.dispose(); if (directory) await rm(directory, { recursive: true, force: true }) })

describe('official skills selection in a real native profile', () => {
  it('persists selection without remounting, reloads it, and unloads the provider', async () => {
    directory = await mkdtemp(join(tmpdir(), 'verymath-selection-'))
    const dir = directory
    const patchPath = join(dir, 'cordis.patch.yml')
    await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, dsh: { profile: { bundles: [] } } }))
    await writeFile(join(dir, 'cordis.yml'), '[]\n')
    await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'custom-verymath', name: 'cordis:verymath', config: { queryMaxHits: 9 } }] }]))
    const start = async () => {
      const ctx = new Context()
      ctx.provide('profileContext', { name: 'test', dir, patchPath, installAnchor: join(dir, 'package.json'), cwd: dir, home: join(dir, 'isolated-home'), startedBundles: [], overlays: [], telemetryDisabledEnv: undefined })
      await ctx.plugin(Loader)
      ctx.loader.builtins.verymath = VeryMath
      await ctx.plugin(SkillRegistry)
      await ctx.plugin(ConfigEditor)
      await ctx.plugin(Settings)
      await mountRootInclude(ctx, join(dir, 'cordis.yml'), readProfilePatches('dsh', ctx.profileContext))
      await ctx.loader.await()
      return ctx
    }
    context = await start()
    const initial = context.verymath
    const fiberId = [...context.loader.entries()].find(row => row.options.id === 'custom-verymath')!.fiber!.uid
    expect(initial).toBeDefined()
    expect((await initial.skillSelection()).writable).toBe(true)
    expect((await context.skills.list()).some(row => row.name === 'math-glossary')).toBe(true)
    await initial.selectSkill('math-glossary', false)
    expect([...context.loader.entries()].find(row => row.options.id === 'custom-verymath')!.fiber!.uid).toBe(fiberId)
    expect(await context.skills.get('math-glossary')).toBeUndefined()
    expect((await context.skills.list()).some(row => row.name === 'paper-writing')).toBe(true)
    expect(await readFile(patchPath, 'utf8')).toContain('math-glossary')
    expect(context.verymath.config.queryMaxHits).toBe(9)
    await context.fiber.dispose()
    context = await start()
    expect(await context.skills.get('math-glossary')).toBeUndefined()
    await context.verymath.selectSkill('math-glossary', true)
    expect(await context.skills.get('math-glossary')).toBeDefined()
    const entry = [...context.loader.entries()].find(row => row.options.id === 'custom-verymath')!
    await entry.parent.tree.update(entry.options.id, { disabled: true })
    await context.loader.await()
    expect((await context.skills.list()).filter(row => row.provider === 'verymath-bundled')).toEqual([])
  }, 30_000)

  it('parses official folded YAML descriptions without rewriting the skill', () => {
    expect(parseFrontmatter('---\nname: sample\ndescription: >\n  First line\n  second line\n---\nOriginal body').data.description).toBe('First line second line\n')
  })
})
