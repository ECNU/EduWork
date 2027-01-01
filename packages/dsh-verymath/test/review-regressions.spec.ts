import { afterEach, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { registerHttp, withinWorkspace } from '../src/http.ts'
import { computeTopology, renderMermaid } from '../src/core/graph.ts'
import { recordGlossaryChanges } from '../src/core/glossary-journal.ts'
import { VeryMathRuntime, listWorkstreams, parsePaperStructure, resolveExecutable, resolvePythonExecutable, upsertTerms, VeryMathError } from '../src/core/index.ts'
import { registeredWorkspaces, resolveWorkspace } from '../src/index.ts'

const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'verymath-regression-')); directories.push(dir)
  const routes = new Map<string, (request: Request) => Promise<Response>>()
  registerHttp({ workspace: () => dir }, { fetch: { register: row => routes.set(row.path, row.fetch) } })
  const call = async (url: string, body?: unknown) => {
    const req = new Request('http://localhost' + url, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })
    const res = await routes.get(new URL(req.url).pathname)!(req)
    return { status: res.status, body: await res.json() }
  }
  return { dir, call }
}

it('keeps all examples on a source-only correction, supports clearing, and journals edits', async () => {
  const { dir, call } = await fixture()
  const examples = [{ en: 'first', cn: '一' }, { en: 'second', cn: '二' }]
  await writeFile(join(dir, 'glossary.json'), JSON.stringify([{ term_id: 'group', en: 'group', cn: '群', source: 'old', field: ['algebra'], examples, created_at: '2026-01-01', updated_at: '2026-01-01' }]))
  expect((await call('/api/verymath/glossary/upsert', { path: 'glossary.json', terms: [{ term_id: 'group', en: 'group', cn: '群', source: 'new' }] })).status).toBe(200)
  expect(JSON.parse(await readFile(join(dir, 'glossary.json'), 'utf8'))[0].examples).toEqual(examples)
  const clear = await call('/api/verymath/glossary/upsert', { path: 'glossary.json', terms: [{ term_id: 'group', en: 'group', cn: '群', source: '', field: [], examples: [] }] })
  expect(clear.status).toBe(200)
  const saved = JSON.parse(await readFile(join(dir, 'glossary.json'), 'utf8'))[0]
  expect(saved.source).toBe(''); expect(saved.field).toEqual([]); expect(saved.examples).toEqual([])
  expect(await readFile(join(dir, '修改记录.md'), 'utf8')).toContain('second')
})

it('lists partial batches, validates the merged paper, and renders external references as nodes', async () => {
  const { dir, call } = await fixture()
  const paper = { title: 'Same paper', authors: ['A'] }
  await writeFile(join(dir, 'first_structure.json'), JSON.stringify({ paper, entities: [{ type: 'LEMMA', label: 'L', statement: 'L', external_refs: ['[1] External result'] }] }))
  await writeFile(join(dir, 'second_structure.json'), JSON.stringify({ paper, entities: [{ type: 'THEOREM', label: 'T', statement: 'T', dependencies: ['L'] }] }))
  expect((await call('/api/verymath/structures')).body.structures).toHaveLength(2)
  expect((await call('/api/verymath/paper?path=second_structure.json')).status).toBe(400)
  const graph = await call('/api/verymath/paper?path=first_structure.json&path=second_structure.json')
  expect(graph.status).toBe(200)
  expect(graph.body.graph.nodes.map((node: { id: string }) => node.id)).toContain('EXT:[1] External result')
  const ids = new Set(graph.body.graph.nodes.map((node: { id: string }) => node.id))
  for (const edge of graph.body.graph.edges) expect(ids.has(edge.from) && ids.has(edge.to)).toBe(true)
})

it('retains both journal entries when separate glossaries share one directory', async () => {
  const { dir, call } = await fixture()
  for (const name of ['first', 'second']) await writeFile(join(dir, `${name}.json`), '[]')
  const results = await Promise.all(['first', 'second'].map(name => call('/api/verymath/glossary/upsert', { path: `${name}.json`, terms: [{ en: name, cn: name }] })))
  for (const result of results) expect(result.status).toBe(200)
  const journal = await readFile(join(dir, '修改记录.md'), 'utf8')
  expect(journal).toContain('first'); expect(journal).toContain('second')
})

it('does not collapse punctuation-distinct Mermaid labels into one node', () => {
  const mermaid = renderMermaid({ paper: { title: 'Collision', authors: [] }, entities: ['#Lemma-1.1', '#Lemma-11', '引理一'].map(label => ({ label, type: 'LEMMA', statement: label })) })
  const ids = [...mermaid.matchAll(/^\s+(n[0-9a-f]+)\[/gm)].map(match => match[1])
  expect(ids).toHaveLength(3); expect(new Set(ids).size).toBe(3)
})

it('binds additional directory choices to the registered project even when main directories and titles match', () => {
  const rows = ['one', 'two'].map(id => ({ id, title: 'Project', defaultEnvironmentId: id }))
  const registry = {
    list: () => rows,
    environments: {
      get: (id: string) => ({ resources: ['/shared', '/' + id].map(path => ({ kind: 'dir', path })) }),
      mainDirectory: () => '/shared',
    },
  }
  const ctx = { get: () => registry } as unknown as Context
  const projects = registeredWorkspaces(ctx)
  expect(projects.map(row => row.path)).toEqual(['/shared', '/shared'])
  const directory = projects[1]!.directories!.find(item => item.path === '/two')!.id
  const read = (id: string) => resolveWorkspace(ctx, new Request('http://localhost/?workspace=' + id + '&directory=' + directory))
  expect(read('two')).toBe('/two')
  expect(() => read('one')).toThrow(/失效/)
  rows.pop()
  expect(() => read('two')).toThrow(/选择/)
})

it('requires an explicit workspace for multi-workspace reads and refuses unknown ids', async () => {
  const ctx = { get: () => ({ entities: new Map([['one', { path: '/work/one' }], ['two', { path: '/work/two' }]]) }) } as unknown as Context
  expect(() => resolveWorkspace(ctx, new Request('http://localhost/api'))).toThrow(/选择/)
  expect(resolveWorkspace(ctx, new Request('http://localhost/api?workspace=two'))).toBe('/work/two')
  expect(() => resolveWorkspace(ctx, new Request('http://localhost/api?workspace=../../../other'))).toThrow(/选择/)

  const routes = new Map<string, (request: Request) => Promise<Response>>()
  registerHttp({ workspace: req => resolveWorkspace(ctx, req) }, { fetch: { register: row => routes.set(row.path, row.fetch) } })
  for (const url of ['/api/verymath/glossaries', '/api/verymath/glossary?path=a.json&q=x', '/api/verymath/structures', '/api/verymath/paper?path=a.json']) {
    const res = await routes.get(new URL('http://localhost' + url).pathname)!(new Request('http://localhost' + url))
    expect(res.status, url).toBe(400)
    const body = await res.json()
    expect(body.error).toMatch(/选择/)
    expect(body.error).not.toMatch(/not a valid structure artifact/)
  }
})

it('hardens withinWorkspace against blank/root candidates and dangling symlinks', async () => {
  const { dir } = await fixture()
  expect(await withinWorkspace(dir, '')).toBeUndefined()
  expect(await withinWorkspace(dir, '   ')).toBeUndefined()
  expect(await withinWorkspace(dir, '.')).toBeUndefined()
  const outside = await mkdtemp(join(tmpdir(), 'verymath-outside-')); directories.push(outside)
  try {
    await symlink(join(outside, 'nonexistent.json'), join(dir, 'dangling.json'))
    expect(await withinWorkspace(dir, 'dangling.json')).toBeUndefined()
  } catch (error) {
    if (!(process.platform === 'win32' && ['EPERM', 'EACCES'].includes(String((error as { code?: string }).code)))) throw error
  }
})

it('returns all glossary examples via HTTP and keeps journal GFM table clean without idx spam or self-deadlock', async () => {
  const { dir, call } = await fixture()
  const examples = [{ en: 'e1', cn: '一' }, { en: 'e2', cn: '二' }, { en: 'e3', cn: '三' }]
  await writeFile(join(dir, 'glossary.json'), JSON.stringify([
    { idx: 1, term_id: 'ring', en: 'ring', cn: '环', examples, created_at: '2026-01-01', updated_at: '2026-01-01' },
  ]))
  const queried = await call('/api/verymath/glossary?path=glossary.json&q=ring')
  expect(queried.status).toBe(200)
  expect(queried.body.terms[0].examples).toHaveLength(3)

  // Inserting 'abelian' shifts 'ring' from idx 1 -> 2, which must NOT log 'ring' as modified.
  const added = await call('/api/verymath/glossary/upsert', { path: 'glossary.json', terms: [{ en: 'abelian', cn: '阿贝尔' }] })
  expect(added.status).toBe(200)
  const journal = await readFile(join(dir, '修改记录.md'), 'utf8')
  expect(journal).toContain('----------|\n| 1 |')
  const dataRows = journal.trim().split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| 序号') && !line.startsWith('|---'))
  expect(dataRows).toHaveLength(1)
  expect(dataRows[0]).toContain('abelian')

  // Guard against self-deadlock if a caller ever names the glossary `修改记录.md`.
  let lockCount = 0
  const warnings = await recordGlossaryChanges(
    join(dir, '修改记录.md'),
    [],
    [{ idx: 1, term_id: 'x', en: 'x', cn: 'x', created_at: '2026-01-01', updated_at: '2026-01-01' }],
    {
      withLock: async (_path, task) => { lockCount += 1; return await task() },
      read: async () => '',
      write: async () => undefined,
    },
  )
  expect(lockCount).toBe(0)
  expect(warnings).toHaveLength(1)
})

it('deduplicates repeated entity dependencies in Kahn layers and renders valid single-pass Mermaid', () => {
  const doc = {
    paper: { title: 'Dedup', authors: ['A'] },
    main_theorems: [{ label: 'Thm 1', statement: 'Main' }],
    entities: [
      { type: 'DEFINITION' as const, label: 'Def 1', statement: 'Base', external_refs: ['[9] GPY (2009)'] },
      { type: 'LEMMA' as const, label: 'Lem 1', statement: 'Mid [0,1]', dependencies: ['Def 1', 'Def 1'] },
      { type: 'THEOREM' as const, label: 'Thm 1', statement: 'Main', dependencies: ['Def 1', 'Lem 1'], uncertain_dependencies: ['Def 1 [UNCERTAIN: dup]'] },
    ],
  }
  const topology = computeTopology(doc)
  expect(topology.bottomUpLevels).toEqual([['Def 1'], ['Lem 1'], ['Thm 1']])
  const mermaid = renderMermaid(doc)
  expect(mermaid.match(/-\.->\|📎 EXTERNAL\|/g)).toHaveLength(1)
  expect(mermaid).not.toMatch(/\]\s+\[\*\]/)
  expect(mermaid).toContain('[*]"')
})

it('validates paper entity shapes, workstreamId traversal, term_id types, directory executables, and Python probe retry', async () => {
  expect(() => parsePaperStructure({ paper: { title: 'Bad' }, entities: 'nope' })).toThrow(VeryMathError)
  expect(() => parsePaperStructure({ paper: { title: 'Bad' }, entities: [{ type: 'LEMMA', label: '', statement: 'x' }] })).toThrow(VeryMathError)
  expect(() => upsertTerms([], [{ en: 'group', cn: '群', term_id: 123 as unknown as string }])).toThrow(VeryMathError)
  await expect(listWorkstreams('/tmp/ws', '../escape')).rejects.toThrow(VeryMathError)

  const { dir } = await fixture()
  const sub = join(dir, 'latexmk')
  await mkdir(sub)
  if (process.platform !== 'win32') await chmod(sub, 0o755)
  expect(resolveExecutable('latexmk', [dir])).toBeUndefined()

  const prevPath = process.env.PATH
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const prevHome = process.env[homeKey]
  const runtime = new VeryMathRuntime(new Context(), { pythonExecutable: join(dir, 'missing-python') })
  process.env.PATH = dir
  process.env[homeKey] = dir
  try {
    expect(await runtime.resolvePython()).toBeUndefined()
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = prevHome
  }
  const expectedPython = resolvePythonExecutable()
  if (expectedPython !== undefined) {
    expect(await runtime.resolvePython()).toBeTruthy()
  }

  const normalRuntime = new VeryMathRuntime(new Context())
  await expect(normalRuntime.runGlossaryScript('Glossary_Web.py', [])).rejects.toThrow(/interactive server/)
})

it('runs the Python Lean deleted-declaration patch regression suite cleanly without bytecode', () => {
  const python = resolvePythonExecutable()
  if (python === undefined) return
  const res = spawnSync(python, ['-B', join(__dirname, 'lean_patch_test.py')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  expect(res.status, res.stderr || res.stdout).toBe(0)
})
