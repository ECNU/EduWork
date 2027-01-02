import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_SOURCES, MemoryCore } from '../lib/core.js'
import { historyAccess, historyGuard, projectOf, searchWorkspace, sideBoundary, visibleRecord } from '../lib/workspace.js'

function fixture() {
  const a = { id: 'A', sessionIds: ['current', 'earlier', 'archived'] }
  const b = { id: 'B', sessionIds: ['other'] }
  const registry = { archivedSessionIds: ['archived'], resolveBySession: id => [a, b].find(w => w.sessionIds.includes(id)) }
  const search = { capabilities: () => ({ enabled: true, maxLimit: 1 }) }
  const ctx = { get: key => ({ workspaceRegistry: registry, sessionSearch: search })[key] }
  const agent = { session: { id: 'current', header: { cwd: '/same' } } }
  const core = { enabled: true, effectivePolicy: () => ({ search: core.enabled }) }
  return { ctx, core, agent, a, b, registry, search }
}

test('workspace allowlist precedes ranking, then surviving results are rechecked', async () => {
  const { ctx, core, agent, a, search } = fixture()
  const run = () => searchWorkspace(ctx, core, { agent }, '历史', 5)
  const hit = sessionId => ({ sessionId, title: 'history', match: { seq: 7, field: 'prompt', snippet: '历史' } })
  search.search = async request => {
    assert.deepEqual(request.includeSessionIds, ['earlier'])
    assert.deepEqual(request.fields, ['prompt', 'response'])
    assert.equal(request.limit, 1)
    return { complete: false, hasMore: true, items: ['other', 'archived', 'current', 'earlier'].map(hit) }
  }
  const page = await run()
  assert.equal(page.complete, false)
  assert.equal(page.hasMore, true)
  assert.deepEqual(page.results.map(row => row.sessionId), ['earlier'])
  search.search = async () => {
    a.sessionIds.splice(1, 1)
    return { items: [hit('earlier')] }
  }
  assert.deepEqual((await run()).results, [])
  search.search = () => assert.fail('must not run a search with no eligible sessions')
  assert.deepEqual(await run(), { query: '历史', scope: 'current-project', complete: true, hasMore: false, results: [] })
  a.sessionIds.push('earlier')
  search.search = async () => {
    core.enabled = false
    return { items: [] }
  }
  await assert.rejects(run(), { code: 'PRIOR_CHAT_SEARCH_DISABLED' })
})

test('unowned, archived, moved and stale targets fail closed, including citations', () => {
  const { ctx, core, agent, a, b } = fixture()
  const access = historyAccess(ctx, core, agent)
  const check = id => assert.throws(() => access.authorize(id), { code: 'PRIOR_CHAT_UNAVAILABLE' })
  assert.equal(projectOf(ctx, agent), 'workspace:A')
  for (const id of ['other', 'missing', 'current', 'archived']) check(id)
  const row = { sources: ['earlier', 'other', 'archived'].map(sessionId => ({ sessionId, kind: 'session', eventSeq: 9 })), citations: [] }
  assert.deepEqual(visibleRecord(ctx, core, agent, row).citations, ['earlier:9'])
  core.enabled = false
  assert.deepEqual(visibleRecord(ctx, core, agent, row).citations, [])
  core.enabled = true
  b.sessionIds.push(a.sessionIds.shift())
  check('earlier')
  check('other')
  b.sessionIds.pop()
  assert.equal(projectOf(ctx, agent), undefined)
  check('earlier')
})

test('cwd-only tools remain blocked in other presets even if offered after startup', () => {
  const { ctx } = fixture()
  for (const name of ['session_search', 'session_event_search', 'session_event_read', 'session_trace', 'session_event_trace']) {
    assert.ok(historyGuard(ctx, { name }))
  }
  assert.equal(historyGuard(ctx, { name: 'memory_open_thread' }), undefined)
  assert.equal(historyGuard(ctx, { name: 'read' }), undefined)
})

test('side forks exclude the live parent and other side histories before search, direct reads and citations', async () => {
  const { ctx, a, search, core, agent } = fixture()
  const side = { session: { id: 'side-early', header: { parentSession: 'current' } } }
  a.sessionIds.push('side-early', 'side-later')
  const blocked = ['current', 'side-later']
  search.search = async request => {
    assert.deepEqual(request.includeSessionIds, ['earlier'])
    return { items: [...blocked, 'earlier'].map(sessionId => ({ sessionId, match: { seq: 4, snippet: 'later' } })) }
  }
  const page = await searchWorkspace(ctx, core, { agent: side }, 'later', 5)
  assert.deepEqual(page.results.map(row => row.sessionId), ['earlier'])
  for (const id of blocked) assert.throws(() => historyAccess(ctx, core, side).authorize(id), { code: 'PRIOR_CHAT_UNAVAILABLE' })
  const row = { sources: [...blocked, 'earlier'].map(sessionId => ({ kind: 'session', sessionId, eventSeq: 4 })), citations: [] }
  assert.deepEqual(visibleRecord(ctx, core, side, row).citations, ['earlier:4'])
  agent.session.header.parentSession = 'earlier' // ordinary forks are unaffected
  historyAccess(ctx, core, agent).authorize('earlier')
  core.enabled = false
  await assert.rejects(searchWorkspace(ctx, core, { agent: side }, 'later', 5), { code: 'PRIOR_CHAT_SEARCH_DISABLED' })
})

test('side recall filters mixed-source records before ranking, access counts and duplicate merging', async () => {
  class Table extends Map {
    async put(key, value) { this.set(key, value) }
    async update(key, change) { this.set(key, change(this.get(key))) }
  }
  const core = new MemoryCore(new Table(), new Table(), () => ({}), new Table())
  const boundary = sideBoundary({ session: { id: 'side-early', header: { parentSession: 'parent' } } })
  const many = Array.from({ length: MAX_SOURCES }, (_, i) => ({ kind: 'session', sessionId: 'unrelated-' + i }))
  assert.equal(boundary.permitsRecord({ sources: many }), false)
  assert.equal(boundary.permitsRecord({ sources: many.slice(1) }), true)
  assert.equal(sideBoundary({ session: { id: 'ordinary', header: { parentSession: 'parent' } } }).permitsRecord, undefined)
  const hidden = { content: 'library future', scope: 'project', project: 'workspace:A', importance: 3,
    sources: ['other', 'parent'].map(sessionId => ({ kind: 'session', sessionId, eventSeq: 4 })) }
  const { stored } = await core.remember(hidden)
  const visible = await core.remember({ scope: 'user', content: 'library preference' })
  const query = { query: 'library', project: hidden.project, limit: 1 }
  const page = await core.recall({ ...query, ...boundary, touch: true })
  assert.deepEqual(page.results.map(row => row.id), [visible.stored.id])
  assert.equal(core.get(stored.id).accessCount, 0)
  assert.equal((await core.recall(query)).results[0].id, stored.id)
  const copy = await core.remember({ ...hidden, sources: [{ kind: 'session', sessionId: 'side-early' }] }, boundary)
  assert.equal(copy.merged, false)
  assert.equal(core.get(stored.id).revision, 1)
})
