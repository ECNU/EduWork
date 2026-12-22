/**
 * What a device says about its own notices through the tunnel, answered by
 * remote access itself, never by DSH: `PUT /__remote-access/push` with
 * `{ target }` says where to push them, and with a `nonce` as well asks for a
 * test message naming it; `DELETE` turns them off; `PUT /__remote-access/presence`
 * with `{ visible, sessionId }` says what the device shows.
 */
import type { PushNotifier } from './notifier.ts'
import { validTarget } from './web-push.ts'

export const PUSH_PREFIX = '/__remote-access/'

export function pushRoutes(notifier: PushNotifier, deviceKey: string, connection: object): (request: Request) => Promise<Response> {
  return async request => {
    const { pathname } = new URL(request.url)
    const route = `${request.method} ${pathname.slice(PUSH_PREFIX.length)}`
    if (route === 'DELETE push') {
      await notifier.disable(deviceKey)
      return new Response(null, { status: 204 })
    }
    if (route !== 'PUT push' && route !== 'PUT presence') return new Response('not found', { status: 404 })
    const body = await request.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (route === 'PUT presence') {
      if (typeof body?.visible !== 'boolean' || (body.sessionId !== undefined && typeof body.sessionId !== 'string')) return new Response('bad presence', { status: 400 })
      notifier.presence(deviceKey, connection, { visible: body.visible, ...typeof body.sessionId === 'string' && { sessionId: body.sessionId } })
      return new Response(null, { status: 204 })
    }
    const nonce = body?.nonce
    if (!validTarget(body?.target) || (nonce !== undefined && (typeof nonce !== 'string' || !/^[\w-]{8,64}$/.test(nonce)))) return new Response('bad push target', { status: 400 })
    await notifier.keep(deviceKey, body.target)
    return nonce === undefined ? new Response(null, { status: 204 }) : Response.json(await notifier.test(deviceKey, nonce))
  }
}
