import assert from 'node:assert/strict'
import test from 'node:test'

// A browser that has the Push API but not Web Locks.
Reflect.set(globalThis, 'document', { baseURI: 'https://relay.example/' })
Reflect.set(globalThis, 'addEventListener', () => {})
Reflect.set(globalThis, 'window', { PushManager: class {}, Notification: class {} })
Reflect.deleteProperty(Object.getPrototypeOf(navigator) as object, 'locks')
const { forgetPush } = await import('../../src/web/push.ts')

test('removing a computer goes on where notices are unavailable', async () => {
  assert.equal('locks' in navigator, false)
  await forgetPush()
})
