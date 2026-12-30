import assert from 'node:assert/strict'
import test from 'node:test'
import { historyAccess, historyGuard, projectOf, searchWorkspace, visibleRecord } from '../lib/workspace.js'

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
