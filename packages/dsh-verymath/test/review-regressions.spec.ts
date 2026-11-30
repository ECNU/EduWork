import { afterEach, expect, it } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHttp } from '../src/http.ts'
import { renderMermaid } from '../src/core/graph.ts'
import { resolveWorkspace } from '../src/index.ts'
import type { Context } from '@deepseek-ai/cordis'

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

it('requires an explicit workspace for multi-workspace reads and refuses unknown ids', () => {
  const ctx = { get: () => ({ entities: new Map([['one', { path: '/work/one' }], ['two', { path: '/work/two' }]]) }) } as unknown as Context
  expect(() => resolveWorkspace(ctx, new Request('http://localhost/api'))).toThrow(/选择/)
  expect(resolveWorkspace(ctx, new Request('http://localhost/api?workspace=two'))).toBe('/work/two')
  expect(() => resolveWorkspace(ctx, new Request('http://localhost/api?workspace=../../../other'))).toThrow(/选择/)
})
