/**
 * The Service Worker behind every `h/<hostId>/app/` iframe, scoped to `h/`
 * below the relay's base URL. It answers the
 * iframe's requests through the loader page of the same Host: the document
 * (given the preamble first in its head), static files and plugin bundles
 * (cached per Host, since their URLs carry content hashes), and file
 * downloads and uploads. RPCs and streams bypass it through the preamble.
 * It also shows the computers' notices pushed to this device, and opens the
 * computer, at the conversation, when one is tapped.
 */
import type { PushMessage } from '../push/notifier.ts'
import { appPath, hostPath, parseHostPath, type BridgeRequest, type BridgeResponse, type FetchMessage, type WorkerMessage } from './bridge.ts'
import { fill, text } from './text.ts'

// The DOM library is in scope for the rest of the client; declare the little of the worker scope used here.
interface ExtendableEvent extends Event { waitUntil(promise: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { readonly request: Request; respondWith(response: Promise<Response>): void }
interface PushEvent extends ExtendableEvent { readonly data: { json(): unknown } | null }
interface NotificationEvent extends ExtendableEvent { readonly notification: Notification }
interface WindowClient {
  readonly url: string
  postMessage(message: FetchMessage, transfer: Transferable[]): void
  postMessage(message: WorkerMessage): void
  focus(): Promise<WindowClient>
}
const worker = globalThis as unknown as {
  addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void
  addEventListener(type: 'push', listener: (event: PushEvent) => void): void
  addEventListener(type: 'notificationclick', listener: (event: NotificationEvent) => void): void
  skipWaiting(): Promise<void>
  clients: {
    claim(): Promise<void>
    matchAll(options: { type: 'window'; includeUncontrolled: true }): Promise<readonly WindowClient[]>
    openWindow(url: string): Promise<WindowClient | null>
  }
  registration: { readonly scope: string; showNotification(title: string, options: NotificationOptions): Promise<void> }
}

/** The relay's base URL, one level above the scope. */
const base = new URL('../', worker.registration.scope)
const PREAMBLE = `<base href="./"><script src="${base.pathname}preamble.js"></script>`
const NULL_BODY = new Set([101, 204, 205, 304])

worker.addEventListener('install', event => event.waitUntil(worker.skipWaiting()))
worker.addEventListener('activate', event => event.waitUntil(worker.clients.claim()))
worker.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  const target = url.origin === base.origin && url.pathname.startsWith(base.pathname) ? parseHostPath(url.pathname.slice(base.pathname.length)) : undefined
  if (target === undefined || !target.rest.startsWith('app/')) return
  event.respondWith(answer(event.request, target.hostId, `/${target.rest.slice('app/'.length)}${url.search}`))
})

async function answer(request: Request, hostId: string, url: string): Promise<Response> {
  const cache = request.method === 'GET' && (url.startsWith('/assets/') || /[?&]rev=/.test(url)) ? await caches.open(`host-${hostId}`) : undefined
  const cached = await cache?.match(request)
  if (cached !== undefined) return cached
  const reply = await viaLoader(hostId, {
    method: request.method,
    url,
    // The Host gzips the frontend's files for the tunnel; this worker unpacks them.
    headers: [...request.headers, ['accept-encoding', 'gzip']],
    ...request.method !== 'GET' && request.method !== 'HEAD' && { body: await request.arrayBuffer() },
  })
  if ('error' in reply) return Response.error()
  const headers = new Headers(reply.headers)
  let body = reply.body
  if (headers.get('content-encoding') === 'gzip') {
    body = await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    headers.delete('content-encoding')
  }
  const isDocument = request.mode === 'navigate' && (url === '/' || url.startsWith('/?'))
  if (isDocument && headers.get('content-type')?.startsWith('text/html')) {
    const html = new TextDecoder().decode(body).replace(/<head(\s[^>]*)?>/i, head => head + PREAMBLE)
    return new Response(html, { status: reply.status, headers })
  }
  const response = new Response(NULL_BODY.has(reply.status) || request.method === 'HEAD' ? null : body, { status: reply.status, headers })
  if (cache !== undefined && response.ok) await cache.put(request, response.clone())
  return response
}

/** The open loader page of this Host, which owns its tunnel. */
async function loaderOf(hostId: string): Promise<WindowClient | undefined> {
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return windows.find(client => new URL(client.url).pathname === base.pathname + hostPath(hostId))
}

/** Ask the loader page of this Host. */
async function viaLoader(hostId: string, request: BridgeRequest): Promise<BridgeResponse> {
  const loader = await loaderOf(hostId)
  if (loader === undefined) return { error: `no loader page is open for ${appPath(hostId)}` }
  const { port1, port2 } = new MessageChannel()
  const reply = new Promise<BridgeResponse>(resolve => {
    port1.onmessage = ({ data }: MessageEvent<BridgeResponse>) => resolve(data)
  })
  loader.postMessage({ kind: 'fetch', request }, [port2, ...request.body === undefined ? [] : [request.body]])
  return reply
}

worker.addEventListener('push', event => {
  const message = event.data!.json() as PushMessage
  event.waitUntil(notify(message))
})

async function notify({ host, kind, label, tag, hostId, sessionId, test }: PushMessage): Promise<void> {
  await worker.registration.showNotification(fill(text.notice.title, { host }), { body: fill(text.notice[kind], { label: label ?? '' }), tag, icon: `${base.href}icon.png`, data: { hostId, sessionId } })
  // The page that turned notices on waits for this one.
  if (test !== undefined) for (const client of await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })) client.postMessage({ kind: 'push-test', nonce: test })
}

worker.addEventListener('notificationclick', event => {
  event.notification.close()
  const { hostId, sessionId } = event.notification.data as Pick<PushMessage, 'hostId' | 'sessionId'>
  event.waitUntil(open(hostId, sessionId))
})

/** The computer's page, at the conversation when the notice is about one. */
async function open(hostId: string, sessionId: string | undefined): Promise<void> {
  const loader = await loaderOf(hostId)
  if (loader !== undefined) {
    if (sessionId !== undefined) loader.postMessage({ kind: 'open-session', sessionId })
    await loader.focus()
    return
  }
  const page = new URL(hostPath(hostId), base)
  if (sessionId !== undefined) page.searchParams.set('session', sessionId)
  await worker.clients.openWindow(page.href)
}
