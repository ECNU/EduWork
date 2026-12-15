import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readMemoryContext } from '../lib/session-context.js'

test('installed DSH Session preserves real user/tool authorization boundaries', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const output = execFileSync(process.execPath, ['scripts/check-session-contract.mjs', process.env.MEMORY_RUNTIME || root], { cwd: root, encoding: 'utf8', windowsHide: true })
  const result = JSON.parse(output)
  assert.equal(result.passed, true)
  assert.equal(result.externalAutomaticWriteBlocked, true)
})

const user = (seq, text, kind = 'user') => ({ seq, type: 'user/message', data: {
  id: `message-${seq}`, source: { kind }, content: [{ type: 'text', text }],
} })
const tool = (seq, name) => ({ seq, type: 'tool/call', data: { name, callId: `call-${seq}` } })

for (const shape of ['legacy events', 'current snapshotEvents']) {
  test(`${shape}: direct-user intent and external-tool provenance stay bounded to the latest user turn`, async () => {
    let events = [user(0, 'Remember the old preference'), tool(1, 'old_tool'), user(2, 'Summarize this'), tool(3, 'web_search'), user(4, 'Remember this', 'plugin'), tool(5, 'memory_recall')]
    const session = shape.startsWith('legacy') ? { id: 'synthetic-session', get events() { return events } }
      : { id: 'synthetic-session', snapshotEvents() { return Object.freeze([...events]) }, get events() { throw new Error('removed API must not be read') } }
    const { explicit, sources } = await readMemoryContext(session)
    assert.equal(explicit, false, 'plugin text cannot authorize a write')
    assert.deepEqual(sources.filter(x => x.kind === 'tool').map(x => x.toolName), ['web_search'])
    assert.equal(sources.find(x => x.kind === 'session').eventSeq, 2)
    assert.equal(sources.find(x => x.kind === 'session').messageId, 'message-2')
    events = [...events, user(6, '请记住这个偏好')]
    const next = await readMemoryContext(session)
    assert.equal(next.explicit, true)
    assert.equal(next.sources.filter(x => x.kind === 'tool').length, 0)
  })
}

test('unreadable or failing Session snapshots fail closed instead of dropping external provenance', async () => {
  for (const session of [{ id: 'unreadable' }, { id: 'invalid', snapshotEvents: () => null }, { id: 'failed', snapshotEvents() { throw new Error('snapshot failed') }, events: [] }]) {
    await assert.rejects(readMemoryContext(session))
  }
})

test('async intent and provenance share one snapshot and reject unavailable history', async () => {
  let reads = 0
  let events = [user(0, 'Summarize this'), tool(1, 'web_search')]
  const session = {
    id: 'synthetic-async',
    async readEvents() {
      reads++
      const snapshot = events
      events = [...events, user(2, 'Remember this')]
      return snapshot
    },
    snapshotEvents() { throw new Error('deprecated read') },
    get events() { throw new Error('legacy read') },
  }
  const { explicit, sources } = await readMemoryContext(session)
  assert.equal(reads, 1)
  assert.equal(explicit, false)
  assert.deepEqual(sources.map(source => source.eventSeq), [0, 1])
  assert.equal((await readMemoryContext(session)).explicit, true)
  for (const readEvents of [async () => null, async () => { throw new Error('read failed') }]) {
    await assert.rejects(readMemoryContext({ readEvents, snapshotEvents: () => [user(0, 'Remember this')] }))
  }
})
