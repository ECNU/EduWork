import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeSessionReferenceUri } from '../lib/core.js'
import { bindMemoryCitations } from '../src/client/citations.js'

function fixture(catalog = {}) {
  const handlers = new Set()
  const opened = []
  const byId = { '来源 📖': {}, 'old-thread': {}, blank: { blank: true } }
  const archivedSessionIds = []
  const root = {
    addEventListener(name, fn) { assert.equal(name, 'click'); handlers.add(fn) },
    removeEventListener(name, fn) { assert.equal(name, 'click'); handlers.delete(fn) },
  }
  const dispose = bindMemoryCitations(root, {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    workspaces: { environments: catalog.items && {}, list: { getSnapshot: () => ({ archivedSessionIds, ...catalog }) } },
    uiWorkspace: { openSession: id => opened.push(id) },
  })
  function click(href, props = {}) {
    const target = { closest(selector) {
      assert.equal(selector, '[data-chat-flow] [data-chat-node-key] a[href^="dsh-session:"]')
      return href.startsWith('dsh-session:') ? { getAttribute: () => href } : null
    } }
    let prevented = false
    for (const fn of handlers) fn({ button: 0, target, preventDefault() { prevented = true }, ...props })
    return prevented
  }
  return { click, opened, byId, archivedSessionIds, dispose }
}

test('Memory citations resolve the original session by id, including Unicode and unloaded history', () => {
  const { click, opened, dispose } = fixture()
  for (const id of ['来源 📖', 'old-thread']) assert.equal(click(encodeSessionReferenceUri(id)), true)
  assert.deepEqual(opened, ['来源 📖', 'old-thread'])
  dispose()
  assert.equal(click(encodeSessionReferenceUri('old-thread')), false)
  assert.equal(opened.length, 2)
})

test('multi-directory citations follow unique live ownership instead of a shared folder or title', () => {
  const row = (id, ...sessionIds) => ({ workspaceId: id, defaultEnvironmentId: id, title: 'same', path: '/same', sessionIds })
  const catalog = { phase: 'ready', items: [row('A', 'caller', '来源 📖'), row('B', 'old-thread')] }
  const { click, opened, byId } = fixture(catalog)
  byId.caller = { retainedBy: { mainView: 1 } }
  click(encodeSessionReferenceUri('来源 📖'))
  click(encodeSessionReferenceUri('old-thread'))
  catalog.phase = 'pending'
  click(encodeSessionReferenceUri('来源 📖'))
  catalog.phase = 'ready'
  catalog.items[1].sessionIds.push('来源 📖')
  click(encodeSessionReferenceUri('来源 📖'))
  catalog.items[1].sessionIds.pop()
  const saved = catalog.items
  catalog.items = []
  click(encodeSessionReferenceUri('来源 📖'))
  catalog.items = saved
  byId.caller.retainedBy = {}
  click(encodeSessionReferenceUri('来源 📖'))
  assert.deepEqual(opened, ['来源 📖'])
})

test('the live session catalog controls navigation even if an old reply is still visible', () => {
  const { click, byId, opened, archivedSessionIds } = fixture()
  const href = encodeSessionReferenceUri('old-thread')
  archivedSessionIds.push('old-thread')
  click(href)
  archivedSessionIds.pop()
  delete byId['old-thread']
  click(href)
  for (const id of ['blank', 'missing', '__proto__', 'constructor']) click(encodeSessionReferenceUri(id))
  assert.deepEqual(opened, [])
})

test('ignore malformed or noncanonical references, unrelated links and handled or modified clicks', () => {
  const { click, opened } = fixture()
  const uri = encodeSessionReferenceUri('old-thread')
  const raw = text => 'dsh-session:' + Buffer.from(text).toString('base64url')
  for (const href of ['dsh-session:', uri + '=', uri + '#tail', uri + '?x', 'dsh-session:a', raw('null'),
    raw('["old-thread"]'), raw(' "old-thread"'), raw('\uFEFF"old-thread"'), raw('not json')]) click(href)
  for (const option of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey', 'defaultPrevented']) click(uri, { [option]: true })
  click(uri, { button: 1 })
  assert.equal(click('https://example.org'), false)
  assert.equal(click(uri, { target: { closest: () => null } }), false)
  assert.deepEqual(opened, [])
})
