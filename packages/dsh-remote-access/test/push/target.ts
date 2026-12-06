import { createECDH, generateKeyPairSync } from 'node:crypto'
import { base64url } from '../../src/protocol/bytes.ts'
import type { PushTarget } from '../../src/push/web-push.ts'

/** A push target as a phone would give it, with real keys. */
export function pushTarget(endpoint = 'https://push.example/a'): PushTarget {
  const receiver = createECDH('prime256v1'); receiver.generateKeys()
  return {
    subscription: { endpoint, keys: { p256dh: base64url(receiver.getPublicKey()), auth: base64url(Buffer.alloc(16, 1)) } },
    vapid: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
  }
}
