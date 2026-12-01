import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as executor from '@deepseek-ai/dsh-tool-executor-native'
import type { ConfinedArgv, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import VeryMath from '../src/core/index.ts'
import * as tool from '../src/tool/index.ts'

const contexts: Context[] = [], directories: string[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'verymath-policy-')); directories.push(root)
  const workspace = join(root, 'workspace with spaces'); await mkdir(workspace)
  const ctx = new Context(); contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin({ apply: executor.apply, inject: executor.inject, name: executor.name })
  await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(VeryMath)
  await ctx.plugin({ apply: tool.apply, inject: tool.inject, Config: tool.Config, name: tool.name })
  const session = { header: { cwd: workspace } }
  const agent = { id: 'synthetic-policy-session', ctx, status: 'running', session }
  const execute = async (args: Record<string, unknown>) => {
    const result = await ctx.tools.execute({
      calls: [{ id: 'build', name: 'verymath_glossary_build', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal, agent: agent as never,
    })
    return result.results[0]!.result
  }
  const policy: SandboxExecutionPolicy = { mode: 'workspace-write', workspaceRoot: workspace }
  const resolve = vi.fn(() => ({ ...policy }))
  ctx.provide('sandboxPolicy', { defaultMode: 'workspace-write', resolve } as never)
  return { root, workspace, ctx, session, policy, resolve, execute }
}

function wrapped(code: string, args: string[] = []): ConfinedArgv {
  // Contract double: checks that only the returned argv executes, not OS isolation.
  return { argv: [process.execPath, '-e', code, ...args], enforcement: 'full', denialSignatures: ['permission denied'], runnerFailureRules: [{ fatalSignatures: ['runner unavailable'] }] }
}

it('resolves each calling session and rejects read-only before probing or spawning Python', async () => {
  const f = await fixture()
  f.policy.mode = 'read-only'
  const python = vi.spyOn(f.ctx.verymath, 'resolvePython')
  const result = await f.execute({ script: 'glossary_build.py', args: ['source.csv'] })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('FS_SANDBOX_DENIED')
  expect(f.resolve).toHaveBeenCalledWith({ session: f.session })
  expect(python).not.toHaveBeenCalled()
})

it('fails closed when a confined host has no process sandbox', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  await expect(f.ctx.verymath.runGlossaryScript('glossary_build.py', [])).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
})

it('does not retry an unsuccessful sandbox preparation without confinement', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  const confine = vi.fn(async () => { throw new Error('preparation refused') })
  f.ctx.provide('sandbox', { confine } as never)
  await expect(f.ctx.verymath.runGlossaryScript('glossary_build.py', [])).rejects.toThrow('preparation refused')
  expect(confine).toHaveBeenCalledTimes(1)
})

it('passes exact argv and current policy to the provider, executing only its returned argv', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  const args = ['source with spaces.csv', '--output', join(f.root, 'outside.json'), '--source-label', 'literal $() ; &']
  f.policy.additionalWritableRoots = [f.root]
  const confine = vi.fn(async () => wrapped('console.log(JSON.stringify({cwd:process.cwd(), bytecode:process.env.PYTHONDONTWRITEBYTECODE}))'))
  f.ctx.provide('sandbox', { confine } as never)
  const result = await f.execute({ script: 'glossary_build.py', args })
  expect(result.isError).toBe(false)
  expect(confine).toHaveBeenCalledTimes(1)
  const [argv, policy, signal] = confine.mock.calls[0] as unknown as [string[], SandboxExecutionPolicy, AbortSignal]
  expect(argv[0]).toBe(process.execPath)
  expect(argv[1]).toMatch(/glossary_build\.py$/)
  expect(argv.slice(2)).toEqual(args)
  expect(policy).toEqual(f.policy)
  expect(signal).toBeInstanceOf(AbortSignal)
  expect(JSON.stringify(result)).toContain('bytecode')
  await expect(readFile(join(f.root, 'outside.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reports sandbox refusals from stdout even when the official script exits 2', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  f.ctx.provide('sandbox', { confine: async () => wrapped('console.log("Permission denied");process.exit(2)') } as never)
  const result = await f.execute({ script: 'glossary_build.py' })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('FS_SANDBOX_DENIED')
  expect(JSON.stringify(result)).not.toContain('needs-force')
})

it('reports a failed runner instead of treating its exit code as a script outcome', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  f.ctx.provide('sandbox', { confine: async () => wrapped('console.error("runner unavailable");process.exit(2)') } as never)
  const result = await f.execute({ script: 'glossary_export.py' })
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).toContain('SANDBOX_UNAVAILABLE')
})

it('never starts a command cancelled before execution', async () => {
  const f = await fixture()
  const confine = vi.fn()
  f.ctx.provide('sandbox', { confine } as never)
  const controller = new AbortController(); controller.abort()
  await expect(f.ctx.verymath.runGlossaryScript('glossary_build.py', [], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(confine).not.toHaveBeenCalled()
})

it('also refuses to spawn if cancellation arrives during sandbox preparation', async () => {
  const f = await fixture()
  vi.spyOn(f.ctx.verymath, 'resolvePython').mockResolvedValue(process.execPath)
  const controller = new AbortController()
  const marker = join(f.root, 'must-not-be-created')
  f.ctx.provide('sandbox', { confine: async () => {
    controller.abort()
    return wrapped('require("node:fs").writeFileSync(process.argv[1], "unexpected")', [marker])
  } } as never)
  await expect(f.ctx.verymath.runGlossaryScript('glossary_build.py', [], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('allows explicitly unrestricted builds and re-resolves a later read-only session policy', async () => {
  const f = await fixture()
  if (!await f.ctx.verymath.resolvePython()) return
  await writeFile(join(f.workspace, 'source.csv'), 'en,cn\ngroup,群\n')
  const confine = vi.fn()
  f.ctx.provide('sandbox', { confine } as never)
  f.policy.mode = 'danger-full-access'
  const target = join(f.root, 'explicitly-allowed.json')
  const args = { script: 'glossary_build.py', args: ['source.csv', '--output', target, '--no-excel'] }
  const allowed = await f.execute(args)
  expect(allowed.isError).toBe(false)
  expect(JSON.parse(await readFile(target, 'utf8'))[0].en).toBe('group')
  expect(confine).not.toHaveBeenCalled()
  f.policy.mode = 'read-only'
  const denied = await f.execute(args)
  expect(denied.isError).toBe(true)
  expect(JSON.stringify(denied)).toContain('FS_SANDBOX_DENIED')
})
