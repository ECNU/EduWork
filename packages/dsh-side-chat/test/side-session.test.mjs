import assert from 'node:assert/strict'
import test from 'node:test'
import { sideSession } from '../src/client/side-session.js'

function fixture() {
  const events = []
  const abort = new AbortController()
  const reference = { binding: {}, release: () => events.push('released') }
  const sessions = {
    retain(id, options) {
      assert.equal(id, 'side-example')
      assert.deepEqual(options, { source: 'sidechat', facets: { conversation: true }, signal: abort.signal })
      return reference
    },
  }
  const ui = { binding(key) {
    assert.equal(key, reference.binding)
    return { setInheritedHistoryFolded: value => events.push(value) }
  } }
  return { events, reference, sessions, ui, abort }
}

test('a side tab subscribes to conversation history and unfolds on abort before another tab can open', async () => {
  const { sessions, ui, abort, reference, events } = fixture()
  const stream = sideSession(sessions, ui, 'side-example', abort.signal)
  assert.deepEqual((await stream.next()).value, { ok: true, value: { reference } })
  assert.deepEqual(events, [true])
  abort.abort()
  assert.deepEqual(events, [true, false])
  assert.equal((await stream.next()).done, true)
  assert.deepEqual(events, [true, false, 'released'])
})

test('early resource disposal releases the folded binding once, including on setup failure', async () => {
  const { sessions, ui, abort, events } = fixture()
  const stream = sideSession(sessions, ui, 'side-example', abort.signal)
  await stream.next()
  await stream.return()
  ui.binding = () => { throw new Error('binding unavailable') }
  await assert.rejects(sideSession(sessions, ui, 'side-example', abort.signal).next(), /binding unavailable/)
  abort.abort()
  assert.deepEqual(events, [true, false, 'released', 'released'])
})

test('legacy session scopes still work and cancelled resources acquire nothing', async () => {
  const { abort, events, reference } = fixture()
  const legacy = { retainAgentScope: () => reference }
  const stream = sideSession(legacy, undefined, 'side-example', abort.signal)
  assert.equal((await stream.next()).value.value.reference, reference)
  const end = stream.next()
  abort.abort()
  assert.equal((await end).done, true)
  assert.equal((await sideSession({}, undefined, 'side-example', abort.signal).next()).done, true)
  assert.deepEqual(events, ['released'])
})
