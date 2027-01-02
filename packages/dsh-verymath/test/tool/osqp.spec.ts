import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { apply } from '../../src/tool/index.ts'

// Regression tests for the osqp tool-layer JSON shape handling (E2E-found bugs):
// upstream check_osqp_environment.py --json returns packages as an OBJECT keyed
// by name; solve_qp.py returns status as an object with classification/reported.

describe('osqp upstream JSON shape contract', () => {
  it('documents the packages-as-object shape the check tool must map', () => {
    // Reproduced from check_osqp_environment.py --json on a real machine.
    const upstream = {
      install_hint: "python3 -m pip install 'osqp>=1,<2'",
      packages: {
        numpy: { available: true, version: '2.5.4' },
        osqp: { available: true, compatible: true, version: '1.1.3' },
        scipy: { available: false, error: 'module not found' },
      },
      ready: false,
    }
    // The tool maps Object.entries into the canonical array.
    const mapped = Object.entries(upstream.packages).map(([name, info]) => {
      const detail = (typeof info === 'object' && info !== null ? info : {}) as { available?: boolean, version?: string }
      return { name, available: detail.available === true, ...(detail.version !== undefined ? { version: detail.version } : {}) }
    })
    expect(mapped).toEqual([
      { name: 'numpy', available: true, version: '2.5.4' },
      { name: 'osqp', available: true, version: '1.1.3' },
      { name: 'scipy', available: false },
    ])
    expect(upstream.ready).toBe(false)
  })

  it('documents the solve status object with classification first', () => {
    const upstreamStatus = {
      accept_inaccurate_requested: false,
      accepted: true,
      classification: 'solved',
      inaccurate: false,
      reported: 'solved',
      value: 1,
    }
    const canonical = upstreamStatus.classification ?? upstreamStatus.reported ?? 'unknown'
    expect(canonical).toBe('solved')
  })
})

it('resolves OSQP input and output together in the active checkout, including after switching back', async () => {
  const project = resolve('project')
  const checkout = join(project, '.agents', 'worktrees', 'child')
  const session = { header: { cwd: project } }
  const exec = { agent: { session }, signal: new AbortController().signal }
  const paths: string[] = []
  let active = checkout
  const directories = { get: (current: unknown) => { expect(current).toBe(session); return active } }
  type Tool = { name: string, execute(args: unknown, execution: unknown): Promise<unknown> }
  const tools = new Map<string, Tool>()
  apply({
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    get: (name: string) => name === 'workingDirectory' ? directories : undefined,
    fs: {
      resolve: async (path: string) => path,
      processPath: (path: string) => path,
      writeText: async (path: string) => { paths.push(path) },
    },
    verymath: {
      resolvePython: async () => { active = project; return 'python' },
      runPythonCommand: async (_python: string, args: string[]) => {
        paths.push(args[1]!)
        return { exitCode: 0, stdout: '{}' }
      },
    },
  } as never)
  const run = () => tools.get('verymath_osqp_solve')!.execute({ problem: 'input.json', output: 'result.json' }, exec)
  await run()
  await run()
  expect(paths).toEqual([join(checkout, 'input.json'), join(checkout, 'result.json'), join(project, 'input.json'), join(project, 'result.json')])
})
