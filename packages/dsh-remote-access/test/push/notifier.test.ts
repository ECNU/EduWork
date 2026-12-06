import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HostStore } from '../../src/devices/store.ts'
import { PushNotifier, type PushMessage } from '../../src/push/notifier.ts'
import type { PushOutcome } from '../../src/push/web-push.ts'
import { pushTarget } from './target.ts'

async function setup(outcome: () => PushOutcome | Promise<PushOutcome> = () => ({ outcome: 'sent' })) {
  const store = await HostStore.open(join(await mkdtemp(join(tmpdir(), 'push-')), 'state.json'))
  await store.add({ key: 'phone', name: 'Phone', pairedAt: '2026-12-06T00:00:00Z' })
  await store.add({ key: 'tablet', name: 'Tablet', pairedAt: '2026-12-06T00:00:00Z' })
  const sent: { endpoint: string; message: PushMessage; topic: string; subject: string }[] = []
  const warnings: string[] = []
  const notifier = new PushNotifier({
    store, hostName: 'Lab PC', relay: 'https://relay.example/', warn: message => warnings.push(message),
    send: async (target, message, { topic, subject }) => {
      sent.push({ endpoint: target.subscription.endpoint, message: message as PushMessage, topic, subject })
      return outcome()
    },
  })
  return { store, notifier, sent, warnings }
}

const on = { attention: true, completed: true, failed: true }

test('each new notice goes once to the devices that turned them on, saying what kind it is and nothing more', async () => {
  const { store, notifier, sent } = await setup()
  await notifier.keep('phone', pushTarget())
  assert.ok(store.device('phone')?.push, 'the target is kept')
  assert.equal(sent.length, 0)
  await notifier.test('phone', 'nonce-123')
  assert.deepEqual(sent.splice(0).map(({ message, subject }) => [message.kind, message.tag, message.test, message.host, subject]), [['test', 'test:nonce-123', 'nonce-123', 'Lab PC', 'https://relay.example/']])

  notifier.notices([{ key: 'approval:s1:1', kind: 'approval', sessionId: 's1' }], on)
  assert.equal(sent.length, 0, 'the first list only marks what is already there')
  notifier.notices([
    { key: 'approval:s1:1', kind: 'approval', sessionId: 's1' },
    { key: 'completed:s2', kind: 'completed', sessionId: 's2' },
    { key: 'mail:inbox', kind: 'plugin', label: '收到新邮件', alert: 1 },
  ], on)
  assert.deepEqual(sent.splice(0).map(({ message, topic, subject }) => ({ ...message, topic, subject })), [
    { v: 1, hostId: store.identity.hostId, host: 'Lab PC', kind: 'completed', tag: 'completed:s2', sessionId: 's2', topic: store.identity.hostId, subject: 'https://relay.example/' },
    { v: 1, hostId: store.identity.hostId, host: 'Lab PC', kind: 'plugin', label: '收到新邮件', tag: 'mail:inbox#1', topic: store.identity.hostId, subject: 'https://relay.example/' },
  ])
  notifier.notices([{ key: 'mail:inbox', kind: 'plugin', label: '收到新邮件', alert: 1 }], on)
  assert.equal(sent.length, 0, 'a notice already sent, or updated without alerting again, is not sent again')
  notifier.notices([{ key: 'mail:inbox', kind: 'plugin', label: '收到新邮件', alert: 2 }], on)
  assert.equal(sent.splice(0).length, 1, 'a plugin notice that alerts again goes out again')
})

test('phone notices follow the desktop notice settings', async () => {
  const { notifier, sent } = await setup()
  await notifier.keep('phone', pushTarget())
  notifier.notices([], on)
  notifier.notices([{ key: 'question:s1:1', kind: 'question', sessionId: 's1' }, { key: 'failed:s2', kind: 'failed', sessionId: 's2' }], { ...on, attention: false })
  assert.deepEqual(sent.splice(0).map(({ message }) => message.kind), ['failed'])
  notifier.notices([{ key: 'failed:s3', kind: 'failed', sessionId: 's3' }], { ...on, failed: false })
  assert.equal(sent.length, 0)
  notifier.notices([{ key: 'failed:s3', kind: 'failed', sessionId: 's3' }], on)
  assert.equal(sent.length, 0, 'a notice that came while its kind was off is not sent later')
  notifier.notices([{ key: 'failed:s4', kind: 'failed', sessionId: 's4' }], { ...on, enabled: false } as typeof on)
  assert.equal(sent.length, 1, 'turning desktop pop-ups off leaves phone notices on')
})

test('a device showing the conversation, or the app for a notice without one, gets no push', async () => {
  const { notifier, sent } = await setup()
  await notifier.keep('phone', pushTarget('https://push.example/phone'))
  await notifier.keep('tablet', pushTarget('https://push.example/tablet'))
  notifier.notices([], on)
  const tab = {}, background = {}
  notifier.presence('phone', tab, { visible: true, sessionId: 's1' })
  notifier.presence('phone', background, { visible: false })
  notifier.notices([{ key: 'approval:s1:1', kind: 'approval', sessionId: 's1' }, { key: 'approval:s2:1', kind: 'approval', sessionId: 's2' }, { key: 'mail', kind: 'plugin', label: '邮件', alert: 1 }], on)
  assert.deepEqual(sent.splice(0).map(({ endpoint, message }) => `${endpoint.split('/').pop()} ${message.tag}`), [
    'tablet approval:s1:1',
    'phone approval:s2:1', 'tablet approval:s2:1',
    'tablet mail#1',
  ])
  notifier.presence('phone', tab, undefined)
  notifier.notices([{ key: 'approval:s1:2', kind: 'approval', sessionId: 's1' }], on)
  assert.deepEqual(sent.splice(0).map(({ endpoint }) => endpoint.split('/').pop()), ['phone', 'tablet'], 'a closed connection no longer counts')
})

test('what a device shows counts only while it keeps saying so', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { notifier, sent } = await setup()
  await notifier.keep('phone', pushTarget())
  notifier.notices([], on)
  notifier.presence('phone', {}, { visible: true, sessionId: 's1' })
  t.mock.timers.tick(44_000)
  notifier.notices([{ key: 'approval:s1:1', kind: 'approval', sessionId: 's1' }], on)
  assert.equal(sent.length, 0)
  t.mock.timers.tick(1_000)
  notifier.notices([{ key: 'approval:s1:2', kind: 'approval', sessionId: 's1' }], on)
  assert.equal(sent.length, 1, 'a suspended page, silent for 45 s, gets the push')
})

test('a subscription the push service forgot is dropped, unless the device gave a new one meanwhile', async () => {
  let reply = Promise.withResolvers<PushOutcome>()
  const { store, notifier, warnings } = await setup(() => reply.promise)
  reply.resolve({ outcome: 'gone' })
  await notifier.keep('phone', pushTarget()); await notifier.test('phone', 'nonce-123')
  assert.equal(store.device('phone')?.push, undefined)

  reply = Promise.withResolvers()
  reply.resolve({ outcome: 'sent' })
  await notifier.keep('phone', pushTarget('https://push.example/old')); await notifier.test('phone', 'nonce-123')
  notifier.notices([], on)
  reply = Promise.withResolvers()
  notifier.notices([{ key: 'failed:s1', kind: 'failed', sessionId: 's1' }], on)
  await store.setPush('phone', pushTarget('https://push.example/new'))
  reply.resolve({ outcome: 'gone' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.device('phone')?.push?.subscription.endpoint, 'https://push.example/new')

  reply = Promise.withResolvers()
  reply.resolve({ outcome: 'failed', reason: 'HTTP 500' })
  notifier.notices([{ key: 'failed:s2', kind: 'failed', sessionId: 's2' }], on)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.device('phone')?.push?.subscription.endpoint, 'https://push.example/new', 'a failure keeps it')
  assert.deepEqual(warnings, ['push to a device failed: HTTP 500'])
})

test('the target outlives a restart and goes with the device', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'push-')), 'state.json')
  const store = await HostStore.open(path)
  await store.add({ key: 'phone', name: 'Phone', pairedAt: '2026-12-06T00:00:00Z' })
  const target = pushTarget()
  await store.setPush('phone', target)
  assert.deepEqual((await HostStore.open(path)).device('phone')?.push, target)
  await store.setPush('phone', undefined)
  assert.equal('push' in (await HostStore.open(path)).device('phone')!, false)
})
