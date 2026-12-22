/**
 * The computers' notices on this device. One push subscription and one
 * application server key (VAPID) serve every computer paired through this
 * relay: each gets both through its tunnel, again on every connection, and
 * pushes straight to the browser's push service. Turning notices off, or
 * removing a computer here, ends the subscription, so pushes signed with the
 * old key go nowhere. Every page of the relay shares the subscription, so each
 * change of it, and each handing of it to a computer, runs alone.
 */
import { base64url, concat, equalBytes, fromBase64url, utf8 } from '../protocol/bytes.ts'
import type { PushTarget } from '../push/web-push.ts'
import type { PushState, RemotePush, WorkerMessage } from './bridge.ts'
import type { HostLink } from './connection.ts'
import { pairedHost } from './hosts.ts'
import { showGuide } from './install-guide.ts'
import { currentAgent, isIos, platformOf, standalone } from './platform.ts'

/** The application server key while notices are on, per relay like the paired computers. */
const SAVED = `eduwork-remote-push ${new URL(document.baseURI).pathname}`
/** How long the test notice may take to arrive, and the browser's push service to subscribe. */
const TEST_MS = 30_000
/** A computer trusts what a device says it shows for 45 s; a suspended page cannot say it went away. */
const PRESENCE_MS = 20_000

const savedKey = (): JsonWebKey | undefined => JSON.parse(localStorage.getItem(SAVED) ?? 'null') as JsonWebKey | null ?? undefined
const registration = (): Promise<ServiceWorkerRegistration | undefined> => navigator.serviceWorker.getRegistration('h/')
const exclusive = <T>(work: () => Promise<T>): Promise<T> => navigator.locks.request(SAVED, work)
/** Where this is false notices can never have been on: connecting and removing a computer have nothing to do about them. */
const supported = (): boolean => 'PushManager' in window && 'Notification' in window && 'locks' in navigator

export async function pushState(): Promise<PushState> {
  if (!supported()) return isIos(currentAgent()) && !standalone() ? 'install' : 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  return await target() === undefined ? 'off' : 'on'
}

/** Where computers push while notices are on: the subscription made under the saved key, which a subscribing that gave up can replace when it ends after all. */
async function target(): Promise<PushTarget | undefined> {
  const vapid = savedKey()
  if (vapid === undefined || Notification.permission !== 'granted') return undefined
  const subscription = await (await registration())?.pushManager.getSubscription()
  const key = subscription?.options.applicationServerKey
  if (!key || !equalBytes(new Uint8Array(key), concat(Uint8Array.of(4), fromBase64url(vapid.x!), fromBase64url(vapid.y!)))) return undefined
  return { subscription: subscription!.toJSON() as PushTarget['subscription'], vapid }
}

/** End the subscription; with `renew`, start another under a new key. Needs notification permission already granted. */
async function resubscribe(renew: boolean): Promise<PushTarget | undefined> {
  const worker = await registration()
  await (await worker?.pushManager.getSubscription())?.unsubscribe()
  localStorage.removeItem(SAVED)
  if (!renew || worker === undefined) return undefined
  const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
  const applicationServerKey = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))
  const subscription = await settled(worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }))
  if (subscription === undefined) return undefined
  const vapid = await crypto.subtle.exportKey('jwk', key.privateKey)
  localStorage.setItem(SAVED, JSON.stringify(vapid))
  return { subscription: subscription.toJSON() as PushTarget['subscription'], vapid }
}

/**
 * A push service the browser cannot reach can leave subscribing pending for good, as with Edge and Chrome on Android
 * where Google's servers are blocked: the page stops waiting after TEST_MS. Should the subscription come after all, it
 * replaces whatever is subscribed then, so notices are turned off unless the subscription is still the saved key's.
 */
function settled(subscribing: Promise<PushSubscription>): Promise<PushSubscription | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(undefined)
      subscribing.then(() => exclusive(async () => { if (await target() === undefined) await resubscribe(false) }), () => {})
    }, TEST_MS)
    subscribing.then(subscription => { clearTimeout(timer); resolve(subscription) }, (error: unknown) => { clearTimeout(timer); reject(error) })
  })
}

/** A computer was removed here: the others get the new subscription as they connect. */
export async function forgetPush(): Promise<void> {
  if (!supported()) return
  await exclusive(async () => {
    if (savedKey() === undefined) return
    try {
      await resubscribe(true)
    } catch (error) {
      console.warn('notices are off: no new push subscription', error)
    }
  })
}

/** Notices while the page shows one computer, which its interface in the frame reaches as `window.remotePush`. */
export class HostNotices implements RemotePush {
  readonly #hostId: string
  readonly #link: HostLink
  readonly #tests = new Map<string, () => void>()
  #viewing: string | undefined
  #open: ((sessionId: string) => void) | undefined
  /** The conversation of a notice tapped before the interface could open it. */
  #pending: string | undefined

  constructor(hostId: string, link: HostLink, pending?: string) {
    this.#hostId = hostId
    this.#link = link
    this.#pending = pending
    navigator.serviceWorker.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) => {
      if (data?.kind === 'push-test') this.#tests.get(data.nonce)?.()
      if (data?.kind === 'open-session') this.#opening(data.sessionId)
    })
    document.addEventListener('visibilitychange', () => this.#present())
    setInterval(() => document.visibilityState === 'visible' && this.#present(), PRESENCE_MS)
  }

  /** Each time the link connects: the computer gets where to push, which may have changed, and what is shown. */
  async connected(): Promise<void> {
    if (!supported()) return
    await exclusive(async () => {
      const current = await target()
      // A page opened before its computer was removed here still connects; that computer must not get the new subscription.
      if (current !== undefined && await pairedHost(this.#hostId) !== undefined) await this.#call('PUT', 'push', { target: current })
    })
    this.#present()
  }

  async status(): Promise<{ state: PushState; guide: boolean }> {
    return { state: await pushState(), guide: !standalone() && platformOf(currentAgent()) !== undefined }
  }

  async enable(): Promise<{ state: PushState; failure?: 'offline' | 'unpaired' | 'unreachable' }> {
    const failure = await exclusive(async (): Promise<'offline' | 'unpaired' | 'unreachable' | undefined> => {
      // Checked once this page's turn has come: until then another page may have turned notices on.
      if (this.#link.tunnel === undefined) return 'offline'
      if (await pairedHost(this.#hostId) === undefined) return 'unpaired'
      let renewed: PushTarget | undefined
      try {
        renewed = await resubscribe(true)
      } catch (error) {
        console.warn('no push subscription', error)
      }
      if (renewed === undefined) return 'unreachable'
      // Removed on the home page meanwhile: the computer gets nothing. Removed after this, it loses the subscription when forgetPush renews it.
      if (await pairedHost(this.#hostId) === undefined) {
        await resubscribe(false)
        return 'unpaired'
      }
      const nonce = base64url(crypto.getRandomValues(new Uint8Array(12)))
      const arrived = new Promise<boolean>(resolve => {
        this.#tests.set(nonce, () => resolve(true))
        setTimeout(() => resolve(false), TEST_MS)
      })
      const reply = await this.#call('PUT', 'push', { target: renewed, nonce })
      const received = reply?.ok === true && (await reply.json() as { outcome: string }).outcome === 'sent' && await arrived
      this.#tests.delete(nonce)
      if (received) return undefined
      await resubscribe(false)
      return reply === undefined ? 'offline' : 'unreachable'
    })
    if (failure === undefined) this.#present()
    return { state: await pushState(), ...failure !== undefined && { failure } }
  }

  disable(): Promise<{ state: PushState }> {
    return exclusive(async () => {
      await resubscribe(false)
      await this.#call('DELETE', 'push')
      return { state: await pushState() }
    })
  }

  guide(): void {
    const platform = platformOf(currentAgent())
    // An iPhone's Home Screen app keeps its own storage: there the device pairs anew.
    if (platform !== undefined) showGuide(platform, isIos(currentAgent()) ? 'repair' : 'open')
  }

  viewing(sessionId: string | undefined): void {
    this.#viewing = sessionId
    this.#present()
  }

  onOpenSession(open: (sessionId: string) => void): () => void {
    this.#open = open
    if (this.#pending !== undefined) this.#opening(this.#pending)
    return () => { if (this.#open === open) this.#open = undefined }
  }

  #opening(sessionId: string): void {
    this.#pending = this.#open === undefined ? sessionId : undefined
    this.#open?.(sessionId)
  }

  #present(): void {
    if (savedKey() === undefined) return
    void this.#call('PUT', 'presence', { visible: document.visibilityState === 'visible', ...this.#viewing !== undefined && { sessionId: this.#viewing } })
  }

  /** A request about notices to the computer; undefined while it is not connected. */
  async #call(method: string, route: string, body?: object): Promise<Response | undefined> {
    const tunnel = this.#link.tunnel
    if (tunnel === undefined) return undefined
    try {
      return await tunnel.fetch({ method, url: `/__remote-access/${route}`, headers: { 'content-type': 'application/json' }, ...body !== undefined && { body: utf8(JSON.stringify(body)) } })
    } catch (error) {
      console.warn(`notices: ${method} ${route} failed`, error)
      return undefined
    }
  }
}
