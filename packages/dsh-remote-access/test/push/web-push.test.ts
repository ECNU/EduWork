import assert from 'node:assert/strict'
import { createDecipheriv, createECDH, createPublicKey, generateKeyPairSync, hkdfSync, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { base64url, fromBase64url } from '../../src/protocol/bytes.ts'
import { encryptPush, sendPush, validTarget, vapidAuthorization, type PushTarget } from '../../src/push/web-push.ts'

// RFC 8291, Appendix A.
const EXAMPLE = {
  plaintext: 'When I grow up, I want to be a watermelon',
  senderKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  receiverKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}

/** What the browser does with a push body: RFC 8291 from the receiving side. */
function decrypt(body: Uint8Array, receiverKey: Uint8Array, auth: Uint8Array): string {
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(receiverKey)
  const buffer = Buffer.from(body), salt = buffer.subarray(0, 16), length = buffer.readUInt8(20), sender = buffer.subarray(21, 21 + length)
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender]), 32))
  const key = (label: string, size: number): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(label), size))
  const sealed = buffer.subarray(21 + length)
  const decipher = createDecipheriv('aes-128-gcm', key('Content-Encoding: aes128gcm\0', 16), key('Content-Encoding: nonce\0', 12))
  decipher.setAuthTag(sealed.subarray(-16))
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
  assert.equal(plain.at(-1), 2, 'one record, ended by the delimiter')
  return plain.subarray(0, -1).toString()
}

test('a push body matches RFC 8291 and reads back as the browser reads it', () => {
  const body = encryptPush(Buffer.from(EXAMPLE.plaintext), { p256dh: EXAMPLE.p256dh, auth: EXAMPLE.auth }, { senderKey: fromBase64url(EXAMPLE.senderKey), salt: fromBase64url(EXAMPLE.salt) })
  assert.equal(base64url(body), EXAMPLE.body)
  const fresh = encryptPush(Buffer.from('提醒'), { p256dh: EXAMPLE.p256dh, auth: EXAMPLE.auth })
  assert.equal(decrypt(fresh, fromBase64url(EXAMPLE.receiverKey), fromBase64url(EXAMPLE.auth)), '提醒')
  assert.throws(() => encryptPush(new Uint8Array(3001), { p256dh: EXAMPLE.p256dh, auth: EXAMPLE.auth }), RangeError)
})

const vapid = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })

test('the VAPID header is an ES256 token for the push service origin, with the public key beside it', () => {
  const now = Date.UTC(2026, 11, 6)
  const header = vapidAuthorization('https://push.example/send/abc?x=1', vapid, 'https://relay.example/', now)
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!
  const [head, claims, signature] = token!.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(fromBase64url(head!)).toString()), { typ: 'JWT', alg: 'ES256' })
  assert.deepEqual(JSON.parse(Buffer.from(fromBase64url(claims!)).toString()), { aud: 'https://push.example', exp: now / 1000 + 12 * 3600, sub: 'https://relay.example/' })
  const raw = fromBase64url(key!)
  const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: base64url(raw.subarray(1, 33)), y: base64url(raw.subarray(33)) }, format: 'jwk' })
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, fromBase64url(signature!)))
})

test('only https subscriptions with whole keys and a private ES256 key are taken', () => {
  const target: PushTarget = { subscription: { endpoint: 'https://push.example/x', keys: { p256dh: EXAMPLE.p256dh, auth: EXAMPLE.auth } }, vapid }
  assert.ok(validTarget(target))
  assert.ok(!validTarget({ ...target, subscription: { ...target.subscription, endpoint: 'http://push.example/x' } }))
  assert.ok(!validTarget({ ...target, subscription: { ...target.subscription, keys: { ...target.subscription.keys, auth: 'AAAA' } } }))
  const { d: _, ...publicOnly } = vapid
  assert.ok(!validTarget({ ...target, vapid: publicOnly }))
  assert.ok(!validTarget(undefined))
})

test('a push goes out encrypted with its headers; a forgotten subscription reads as gone', async t => {
  const seen: { headers: Record<string, unknown>; body: Buffer }[] = []
  let status = 201
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    seen.push({ headers: request.headers, body: Buffer.concat(chunks) })
    response.writeHead(status).end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const receiver = createECDH('prime256v1'); receiver.generateKeys()
  const auth = Buffer.alloc(16, 7)
  const target: PushTarget = { subscription: { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/push`, keys: { p256dh: base64url(receiver.getPublicKey()), auth: base64url(auth) } }, vapid }
  assert.deepEqual(await sendPush(target, { title: 'EduWork' }, { subject: 'https://relay.example/', topic: 'a'.repeat(43) }), { outcome: 'sent' })
  const { headers, body } = seen[0]!
  assert.equal(headers['content-encoding'], 'aes128gcm')
  assert.equal(headers.urgency, 'high')
  assert.equal(headers.topic, 'a'.repeat(32))
  assert.match(String(headers.authorization), /^vapid t=/)
  assert.deepEqual(JSON.parse(decrypt(body, receiver.getPrivateKey(), auth)), { title: 'EduWork' })
  status = 410
  assert.deepEqual(await sendPush(target, {}, { subject: 'https://relay.example/', topic: 'a' }), { outcome: 'gone' })
  status = 500
  assert.deepEqual(await sendPush(target, {}, { subject: 'https://relay.example/', topic: 'a' }), { outcome: 'failed', reason: 'HTTP 500' })
})
