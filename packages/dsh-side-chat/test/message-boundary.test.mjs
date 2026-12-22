import assert from 'node:assert/strict'
import test from 'node:test'
import { messageActionSlots, messageBoundary } from '../src/client/message-boundary.js'

const snapshot = (...nodes) => ({
  views: new Map([['chat', { nodes: new Map(nodes.map((node, index) => [index, node])) }]]),
})

test('side chat supports both user action slots and assistant actions', () => {
  assert.deepEqual(messageActionSlots, [
    'conversation.chat.user.actions', 'conversation.chat.user-actions', 'conversation.chat.assistant-actions',
  ])
  assert.equal(messageBoundary(undefined, 0), 0)
  assert.equal(messageBoundary(undefined, 42), 42)
})

test('message IDs select their own user event or completed turn, including earlier turns', () => {
  const chat = snapshot(
    { kind: 'user', data: { messageId: 'first', seq: 4 } },
    { kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'reply' } }, seq: 9 } },
    { kind: 'user', data: { messageId: 'later', seq: 16 } },
  )
  assert.equal(messageBoundary(chat, undefined, 'first'), 4)
  assert.equal(messageBoundary(chat, undefined, 'reply'), 9)
  assert.equal(messageBoundary(chat, undefined, 'later'), 16)
  assert.equal(messageBoundary(chat, undefined, 'missing'), undefined)
})

test('synthetic, steering and incomplete messages do not select a nearby boundary', () => {
  const chat = snapshot(
    { kind: 'user', data: { seq: 1 } },
    { kind: 'steering', data: { seq: 2, messageId: 'steer' } },
    { kind: 'user', data: { seq: -1, messageId: 'invalid' } },
    { kind: 'turn-tail', data: { seq: 3 } },
  )
  for (const id of [undefined, '', 'steer', 'invalid']) assert.equal(messageBoundary(chat, undefined, id), undefined)
  assert.equal(messageBoundary(undefined, undefined, 'later'), undefined)
})
