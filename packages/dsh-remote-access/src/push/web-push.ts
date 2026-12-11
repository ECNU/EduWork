/**
 * Web Push from the Host straight to the push service of a phone's browser:
 * the message encrypted for the subscription (RFC 8291, the aes128gcm
 * encoding of RFC 8188) and signed with the application server key the phone
 * made for it (VAPID, RFC 8292). The relay is not involved.
 */
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto'
import { base64url, fromBase64url } from '../protocol/bytes.ts'

export interface PushSubscription {
  /** The push service URL, https. */
  readonly endpoint: string
  /** The browser's P-256 public key and authentication secret, base64url. */
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/** An EC key as a JWK, as both Web Crypto and node:crypto take it; a type alias, since an interface would not fit node:crypto's indexed JsonWebKey. */
export type EcJwk = { readonly kty?: string; readonly crv?: string; readonly x?: string; readonly y?: string; readonly d?: string }

/** What a phone gives each paired computer so it can push to it. */
export interface PushTarget {
  readonly subscription: PushSubscription
  /** The phone's application server key, an ES256 private JWK. */
  readonly vapid: EcJwk
}

const RECORD_SIZE = 4096
/** Push services accept 4096 bytes of body; the header takes 86 and the tag 16. */
export const MAX_PAYLOAD = 3000

const bytes = (label: string, ...parts: Uint8Array[]): Buffer => Buffer.concat([Buffer.from(label), ...parts])
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

/**
 * The body of one push message to a subscription.
 * @param fixed - the sender's key and the salt, only to check against RFC 8291's example.
 */
export function encryptPush(plaintext: Uint8Array, keys: PushSubscription['keys'], fixed?: { senderKey: Uint8Array; salt: Uint8Array }): Buffer<ArrayBuffer> {
  if (plaintext.length > MAX_PAYLOAD) throw new RangeError(`push payload over ${MAX_PAYLOAD} bytes`)
  const receiver = fromBase64url(keys.p256dh), auth = fromBase64url(keys.auth)
  const ecdh = createECDH('prime256v1')
  if (fixed) ecdh.setPrivateKey(fixed.senderKey)
  else ecdh.generateKeys()
  const sender = ecdh.getPublicKey()
  const ikm = hkdf(ecdh.computeSecret(receiver), auth, bytes('WebPush: info\0', receiver, sender), 32)
  const salt = fixed?.salt ?? randomBytes(16)
  const cipher = createCipheriv('aes-128-gcm', hkdf(ikm, salt, bytes('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, bytes('Content-Encoding: nonce\0'), 12))
  // One record, ended by the padding delimiter 2.
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.update(Buffer.of(2)), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(21)
  header.set(salt, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(sender.length, 20)
  return Buffer.concat([header, sender, sealed])
}

/** The Authorization header that names the application server to the push service, valid for 12 hours. */
export function vapidAuthorization(endpoint: string, vapid: EcJwk, subject: string, now = Date.now()): string {
  const json = (value: object): string => base64url(Buffer.from(JSON.stringify(value)))
  const unsigned = `${json({ typ: 'JWT', alg: 'ES256' })}.${json({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`
  const signature = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey({ key: vapid, format: 'jwk' }), dsaEncoding: 'ieee-p1363' })
  const publicKey = Buffer.concat([Buffer.of(4), fromBase64url(vapid.x ?? ''), fromBase64url(vapid.y ?? '')])
  return `vapid t=${unsigned}.${base64url(signature)}, k=${base64url(publicKey)}`
}

/** Whether a phone's push target is one this Host can send to. */
export function validTarget(value: unknown): value is PushTarget {
  const target = value as PushTarget | undefined
  try {
    const keys = target?.subscription?.keys, vapid = target?.vapid
    return new URL(target!.subscription.endpoint).protocol === 'https:' && fromBase64url(keys!.p256dh).length === 65 && fromBase64url(keys!.auth).length === 16 &&
      vapid?.kty === 'EC' && vapid.crv === 'P-256' && typeof vapid.d === 'string' && typeof vapid.x === 'string' && typeof vapid.y === 'string' &&
      createPrivateKey({ key: vapid, format: 'jwk' }).asymmetricKeyType === 'ec'
  } catch {
    return false
  }
}

/** sent; gone when the push service no longer knows the subscription; failed otherwise. */
export type PushOutcome = { readonly outcome: 'sent' | 'gone' } | { readonly outcome: 'failed'; readonly reason: string }

export interface SendOptions {
  /** The contact push services may use: the relay's address. */
  readonly subject: string
  /** Notices from one computer share a topic, so a push service holding them for an offline phone keeps the latest only. */
  readonly topic: string
  readonly signal?: AbortSignal
}

/** Send one message. */
export async function sendPush(target: PushTarget, payload: object, options: SendOptions): Promise<PushOutcome> {
  const { endpoint } = target.subscription
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization(endpoint, target.vapid, options.subject),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(24 * 3600),
        urgency: 'high',
        topic: options.topic.slice(0, 32),
      },
      body: encryptPush(Buffer.from(JSON.stringify(payload)), target.subscription.keys),
      redirect: 'error',
      signal: options.signal ?? AbortSignal.timeout(15_000),
    })
    if (response.ok) return { outcome: 'sent' }
    if (response.status === 404 || response.status === 410) return { outcome: 'gone' }
    return { outcome: 'failed', reason: `HTTP ${response.status}` }
  } catch (error) {
    return { outcome: 'failed', reason: String(error) }
  }
}
