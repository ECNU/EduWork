// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'

// The browser half is a CJS bundle for the DSH module loader, so the only way to
// prove the panel actually renders is to load it the way the host does and drive
// it with real DOM events. Clicking through the running app is not reproducible
// (and on this machine it competes with other windows), so the render test is the
// regression gate: every tab has to mount, switch, and show what its route
// returned.

const BUNDLE = join(__dirname, '..', '..', 'client', 'verymath.js')

interface Registration {
  readonly slot: string
  readonly component: (props?: Record<string, unknown>) => unknown
}

function loadPanel(): (props?: Record<string, unknown>) => unknown {
  const code = readFileSync(BUNDLE, 'utf8')
  let entry: { id: string, factory: (req: (name: string) => unknown) => Record<string, unknown> } | undefined
  const fakeWindow = { __ModuleLoader__: { load: (loaded: typeof entry) => { entry = loaded } } }
  // eslint-disable-next-line no-new-func
  new Function('window', code)(fakeWindow)
  if (entry === undefined) throw new Error('bundle did not call window.__ModuleLoader__.load')
  const exports = entry.factory((name: string) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  })

  const registrations: Registration[] = []
  const ctx = {
    slots: {
      inject: (_slot: string, callback: () => unknown) => { callback(); return () => undefined },
      register: (options: Record<string, unknown>, component: Registration['component']) => {
        registrations.push({ slot: String(options.name), component })
        return () => undefined
      },
    },
    effect: (callback: () => unknown) => { callback(); return () => undefined },
  }
  ;(exports.apply as (ctx: unknown) => void)(ctx)
  const panel = registrations.find((item) => item.slot === 'main')
  if (panel === undefined) throw new Error('bundle did not register the main panel')
  return panel.component
}

const ENV_BODY = {
  ready: 5,
  total: 7,
  workspace: '/tmp/demo-workspace',
  rows: [
    { id: 'python', label: 'Python 3', enables: '术语库构建', state: 'ready', detail: 'Python 3.14.7' },
    { id: 'sage', label: 'SageMath', enables: '本机 Sage 执行', state: 'missing', hint: 'conda create -n sage sage=10.9' },
  ],
}

const GLOSSARY_BODY = {
  stats: {
    total: 3, withExamples: 1, aliases: 1, fields: ['代数学'],
    missingExamples: ['manifold'], missingField: ['cohomology'],
    missingExampleCount: 1, missingFieldCount: 1,
  },
  matched: 2,
  truncated: false,
  terms: [
    { term_id: 'manifold', en: 'manifold', cn: '流形', matchedBy: 'en', pos: '名词', field: ['拓扑学'], examples: [{ en: 'a smooth manifold', cn: '光滑流形' }] },
    { term_id: 'manifold__1', en: 'manifold', cn: '多样体', matchedBy: 'en' },
  ],
}

const PAPER_BODY = {
  title: 'Demo Paper',
  entities: 2,
  sharedNodes: [],
  cycles: [],
  isolated: [],
  longestChain: ['Theorem 1', 'Lemma 1'],
  topDownOrder: ['Theorem 1', 'Lemma 1'],
  bottomUpLevels: [['Lemma 1'], ['Theorem 1']],
  metrics: [],
  graph: {
    width: 400,
    height: 200,
    nodes: [
      { id: 'Lemma 1', label: 'Lemma 1', type: 'LEMMA', x: 20, y: 20, width: 176, height: 38, shared: false, inDegree: 1, outDegree: 0, supportsMainTheorem: true, statement: '辅助引理' },
      { id: 'Theorem 1', label: 'Theorem 1', type: 'THEOREM', x: 20, y: 90, width: 176, height: 38, shared: false, inDegree: 0, outDegree: 1, supportsMainTheorem: true, statement: '主定理陈述' },
    ],
    edges: [{ from: 'Theorem 1', to: 'Lemma 1', uncertain: false, external: false }],
  },
}

const SKILLS_BODY = {
  skills: [
    { name: 'math-glossary', description: '构建与查询双语术语库', files: 12 },
    { name: 'math-paper-reading', description: '论文结构化提取', files: 9 },
  ],
}

function mockFetch(overrides: Record<string, unknown> = {}): ReturnType<typeof vi.fn> {
  const table: Record<string, unknown> = {
    '/api/verymath/workspaces': { workspaces: [] },
    '/api/verymath/env': ENV_BODY,
    '/api/verymath/glossaries': { glossaries: [{ path: 'glossary/glossary.json', terms: 3, updatedAt: '2026-01-01' }] },
    '/api/verymath/glossary': GLOSSARY_BODY,
    '/api/verymath/structures': { structures: [{ path: 'demo_structure.json', title: 'Demo Paper', entities: 2 }] },
    '/api/verymath/paper': PAPER_BODY,
    '/api/verymath/skills': SKILLS_BODY,
    ...overrides,
  }
  const fetchMock = vi.fn(async (input: unknown, init?: unknown) => {
    const url = String(input)
    const base = url.split('?')[0] ?? url
    // A POST write echoes the patch it applied, which is enough for the panel.
    if (init !== undefined) return new Response(JSON.stringify({ added: [], updated: ['manifold'], stats: GLOSSARY_BODY.stats }), { status: 200 })
    const body = table[base]
    if (body === undefined) return new Response(JSON.stringify({ error: `no mock for ${base}` }), { status: 404 })
    return new Response(JSON.stringify(body), { status: 200 })
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

beforeEach(() => {
  mockFetch()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('panel renders', () => {
  it('preserves every example when only the source changes, and sends explicit empty fields', async () => {
    const examples = [{ en: 'first', cn: '一' }, { en: 'second', cn: '二' }]
    mockFetch({ '/api/verymath/glossary': { ...GLOSSARY_BODY, terms: [{ ...GLOSSARY_BODY.terms[0], examples, source: 'original' }] } })
    render(React.createElement(loadPanel()))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    await screen.findByPlaceholderText(/查术语/)
    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0])
    expect((screen.getByLabelText('例句 2 英文') as HTMLInputElement).value).toBe('second')
    fireEvent.change(screen.getByLabelText('来源（可选）'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('子领域（逗号分隔）'), { target: { value: '代数拓扑，微分几何' } })
    fireEvent.click(screen.getByRole('button', { name: '添加例句' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const call = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'POST')
      expect(call).toBeDefined()
      expect(JSON.parse(String(call![1]!.body)).terms[0]).toMatchObject({
        examples,
        source: '',
        field: ['代数拓扑', '微分几何'],
      })
    })
  })

  it('saves a skill toggle and reflects the reloaded registry selection', async () => {
    let loaded = true
    const base = mockFetch()
    globalThis.fetch = vi.fn(async (input, init) => {
      if (String(input).split('?')[0] !== '/api/verymath/skills') return base(input, init)
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        expect(body).toEqual({ name: 'math-glossary', loaded: false })
        loaded = body.loaded
      }
      return new Response(JSON.stringify({ writable: true, skills: [{ name: 'math-glossary', description: 'Glossary', loaded }] }))
    }) as typeof fetch
    render(React.createElement(loadPanel()))
    fireEvent.click(screen.getByRole('button', { name: '技能' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'math-glossary' }))
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'math-glossary' }) as HTMLInputElement).checked).toBe(false))
  })

  it('distinguishes shared main folders and resets the selected directory on workspace switch', async () => {
    const workspaces = ['alpha', 'beta'].map(id => ({ id, title: '项目', path: '/main',
      directories: [{ id: id + '-main', path: '/main' }, { id: id + '-dir', path: '/' + id }] }))
    const calls = mockFetch({ '/api/verymath/workspaces': { workspaces } })
    render(React.createElement(loadPanel()))
    await screen.findByRole('option', { name: '项目 · /main · beta' })
    const project = screen.getByRole('combobox', { name: 'VeryMath 工作区' })
    fireEvent.change(project, { target: { value: 'beta' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'VeryMath 资料目录' }), { target: { value: 'beta-dir' } })
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    await waitFor(() => expect(calls.mock.calls.some(([url]) => String(url) === '/api/verymath/glossaries?workspace=beta&directory=beta-dir')).toBe(true))
    fireEvent.change(project, { target: { value: 'alpha' } })
    await waitFor(() => expect(calls.mock.calls.some(([url]) => String(url) === '/api/verymath/glossaries?workspace=alpha')).toBe(true))
    expect(screen.queryByRole('option', { name: '/beta' })).toBeNull()
  })

  it('scopes panel reads and writes to the selected workspace', async () => {
    const calls = mockFetch({ '/api/verymath/workspaces': { workspaces: [{ id: 'alpha', path: '/workspace/alpha' }, { id: 'beta', path: '/workspace/beta' }] } })
    render(React.createElement(loadPanel()))
    await screen.findByRole('option', { name: '/workspace/beta' })
    fireEvent.change(screen.getByRole('combobox', { name: 'VeryMath 工作区' }), { target: { value: 'beta' } })
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    fireEvent.click((await screen.findAllByRole('button', { name: '编辑' }))[0])
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(calls.mock.calls.some(([url, init]) => String(url) === '/api/verymath/glossary/upsert?workspace=beta' && init)).toBe(true))
    fireEvent.change(screen.getByRole('combobox', { name: 'VeryMath 工作区' }), { target: { value: 'alpha' } })
    await waitFor(() => expect(calls.mock.calls.some(([url]) => String(url) === '/api/verymath/glossaries?workspace=alpha')).toBe(true))
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })

  it('shows the environment tab with real probe rows first', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))

    expect(screen.getByText('VeryMath 数学科研')).toBeTruthy()
    for (const tab of ['环境', '术语库', '论文图', '技能']) {
      expect(screen.getByRole('button', { name: tab })).toBeTruthy()
    }
    await waitFor(() => expect(screen.getByText('5/7')).toBeTruthy())
    expect(screen.getByText(/\/tmp\/demo-workspace/)).toBeTruthy()
    expect(screen.getByText('Python 3.14.7')).toBeTruthy()
    // A missing tool must carry an actionable, copyable command.
    expect(screen.getByText('conda create -n sage sage=10.9')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '复制' }).length).toBeGreaterThan(0)
  })

  it('switches to the glossary tab and shows stats, gaps and terms', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))

    await waitFor(() => expect(screen.getByText('glossary/glossary.json（3 条）')).toBeTruthy())
    // Stats strip.
    expect(screen.getByText('别名行')).toBeTruthy()
    expect(screen.getByText('缺例句')).toBeTruthy()
    // The gap list is a to-do, reachable by one click.
    const gapButton = await screen.findByRole('button', { name: /看缺口清单/ })
    fireEvent.click(gapButton)
    // '缺例句' labels both the stat and the gap block, so count rather than get.
    expect((await screen.findAllByText('缺例句')).length).toBeGreaterThan(1)
    expect(screen.getByText('cohomology')).toBeTruthy()

    // Search drives the query route; the term cards show examples.
    const search = screen.getByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('a smooth manifold — 光滑流形')).toBeTruthy())
    expect(screen.getByText('多样体')).toBeTruthy()
  })

  it('opens the editor for a term and for a new one', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    const search = await screen.findByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('流形')).toBeTruthy())

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0])
    // Locate the form inputs by placeholder: the search box has its own, so these
    // can only be the editor's en/cn fields.
    const enField = (await screen.findByPlaceholderText('manifold')) as HTMLInputElement
    const cnField = screen.getByPlaceholderText('流形') as HTMLInputElement
    expect(enField.value).toBe('manifold')
    expect(cnField.value).toBe('流形')
    expect(screen.getByText(/带 term_id 提交/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '新增术语' }))
    expect(await screen.findByText(/不带 term_id = 新增/)).toBeTruthy()
    expect((screen.getByPlaceholderText('manifold') as HTMLInputElement).value).toBe('')
  })

  it('posts an edit to the write route', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    const search = await screen.findByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('流形')).toBeTruthy())

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0])
    const cnField = (await screen.findByPlaceholderText('流形')) as HTMLInputElement
    fireEvent.change(cnField, { target: { value: '流形（几何）' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      const calls = (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
      const write = calls.find((call) => String(call[0]) === '/api/verymath/glossary/upsert')
      expect(write, 'the panel must POST to the upsert route').toBeDefined()
      const payload = JSON.parse(String((write![1] as { body: string }).body))
      expect(payload).toMatchObject({ path: 'glossary/glossary.json' })
      expect(payload.terms[0]).toMatchObject({ term_id: 'manifold', cn: '流形（几何）' })
    })
  })

  it('keeps a single editor open at a time', async () => {
    // Two open forms on one document invite saving a stale draft over a fresh edit,
    // so opening another row's editor must close the first (and vice versa for 新增).
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    const search = await screen.findByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('流形')).toBeTruthy())

    const editButtons = screen.getAllByRole('button', { name: '编辑' })
    fireEvent.click(editButtons[0]!)
    expect(screen.getAllByText(/带 term_id 提交/)).toHaveLength(1)

    fireEvent.click(editButtons[1]!)
    await waitFor(() => expect(screen.getAllByText(/带 term_id 提交/)).toHaveLength(1))
    // The second row's draft is the one now on screen.
    expect((screen.getByPlaceholderText('流形') as HTMLInputElement).value).toBe('多样体')

    // 新增 closes the row editor instead of stacking a second form.
    fireEvent.click(screen.getByRole('button', { name: '新增术语' }))
    await waitFor(() => expect(screen.queryByText(/带 term_id 提交/)).toBeNull())
    expect(screen.getByText(/不带 term_id = 新增/)).toBeTruthy()
  })

  it('keeps the draft when the list refreshes with new objects for the same term', async () => {
    // The list reloads after every save, and 刷新 reloads it on demand: each reload
    // delivers the same terms as fresh objects. Resetting the draft on the object
    // (rather than on term_id) threw away whatever the user had typed.
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    const search = await screen.findByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('流形')).toBeTruthy())

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!)
    const cnField = (await screen.findByPlaceholderText('流形')) as HTMLInputElement
    fireEvent.change(cnField, { target: { value: '流形（正在输入）' } })
    expect(cnField.value).toBe('流形（正在输入）')

    // This is what actually re-fetches: the tab's own 刷新 button.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    const after = screen.getByPlaceholderText('流形') as HTMLInputElement
    expect(after.value).toBe('流形（正在输入）')
  })

  it('renders the delete button with the danger style', async () => {
    // `S.deleteBtn` did not exist, so the destructive action rendered as an ordinary
    // button with no visual warning.
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '术语库' }))
    const search = await screen.findByPlaceholderText(/查术语/)
    fireEvent.change(search, { target: { value: 'manifold' } })
    await waitFor(() => expect(screen.getByText('流形')).toBeTruthy())

    const remove = screen.getAllByRole('button', { name: '删除' })[0]!
    expect(remove.style.color).toBe('rgb(220, 38, 38)')
  })

  it('renders the dependency graph and shows a node on click', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '论文图' }))

    await waitFor(() => expect(screen.getByText('复现顺序（自底向上）')).toBeTruthy())
    const svg = document.querySelector('svg')
    expect(svg).toBeTruthy()
    expect(screen.getAllByText('Lemma 1').length).toBeGreaterThan(0)

    // Clicking a node opens its detail card with statement and degree.
    fireEvent.click(screen.getAllByText('Theorem 1')[0])
    await waitFor(() => expect(screen.getByText('主定理陈述')).toBeTruthy())
    expect(screen.getByText(/被引用 0 · 依赖 1/)).toBeTruthy()
    expect(screen.getByText('依赖 Lemma 1')).toBeTruthy()

    fireEvent.click(screen.getAllByText('Lemma 1')[0])
    await waitFor(() => expect(screen.getByText('被 Theorem 1 依赖')).toBeTruthy())
  })

  it('filters paper batch candidates to the active paper title and labels external nodes accurately', async () => {
    mockFetch({
      '/api/verymath/structures': {
        structures: [
          { path: 'p1_a_structure.json', title: 'Demo Paper', entities: 2 },
          { path: 'p1_b_structure.json', title: 'Demo Paper', entities: 3 },
          { path: 'other_structure.json', title: 'Unrelated Paper', entities: 4 },
        ],
      },
      '/api/verymath/paper': {
        ...PAPER_BODY,
        focus: { label: 'Theorem 1', found: true, closure: ['Lemma 1', 'Theorem 1'], levels: [['Theorem 1'], ['Lemma 1']] },
        graph: {
          ...PAPER_BODY.graph,
          nodes: [
            ...PAPER_BODY.graph.nodes,
            { id: 'EXT:[1] Ref', label: '[1] Ref', type: 'EXTERNAL', x: 20, y: 150, width: 176, height: 38, shared: false, inDegree: 1, outDegree: 0, supportsMainTheorem: false, statement: '外部文献：[1] Ref' },
          ],
          edges: [
            ...PAPER_BODY.graph.edges,
            { from: 'Lemma 1', to: 'EXT:[1] Ref', uncertain: false, external: true },
          ],
        },
      },
    })
    render(React.createElement(loadPanel()))
    fireEvent.click(screen.getByRole('button', { name: '论文图' }))
    await waitFor(() => expect(screen.getByText(/自顶向下依赖层：/)).toBeTruthy())
    expect(screen.getByText('EXTERNAL · 外部文献')).toBeTruthy()
    expect(screen.queryByText(/other_structure\.json/)).toBeNull()
    expect(screen.getByText(/p1_b_structure\.json/)).toBeTruthy()
  })

  it('lists bundled skills', async () => {
    const Panel = loadPanel()
    render(React.createElement(Panel))
    fireEvent.click(screen.getByRole('button', { name: '技能' }))

    await waitFor(() => expect(screen.getByText('math-glossary')).toBeTruthy())
    expect(screen.getByText('构建与查询双语术语库')).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'math-glossary' })).toBeTruthy()
  })

  it('surfaces a route failure instead of a blank screen', async () => {
    mockFetch({})
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'boom from the host' }), { status: 500 })) as unknown as typeof fetch
    const Panel = loadPanel()
    render(React.createElement(Panel))

    await waitFor(() => expect(screen.getByText('读不到数据')).toBeTruthy())
    expect(screen.getByText('boom from the host')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy()
  })
})
