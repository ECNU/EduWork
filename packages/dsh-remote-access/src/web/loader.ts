/**
 * The loader page. At the relay's base URL it lists the computers this browser
 * is paired with and pairs a new one from an invite link. At `h/<hostId>/` it
 * keeps that computer connected, shows its DSH interface in an iframe and
 * carries the iframe's traffic: RPCs and streams for the preamble, everything
 * else for the Service Worker. The relay names its base URL in the page's
 * `<base>`, so relative URLs here resolve below it.
 */
import './fallbacks.ts'
import { parsePairingLink, type PairingLink } from '../protocol/auth.ts'
import { ChannelClosed } from '../protocol/channel.ts'
import { Close } from '../protocol/close-codes.ts'
import { appPath, hostPath, parseHostPath, type BridgeRequest, type BridgeResponse, type FetchMessage, type RemoteTunnel } from './bridge.ts'
import { HostLink, pair, Refused, type HostLinkState } from './connection.ts'
import { copyText, h, note, type Child } from './dom.ts'
import { canKeepDeviceKey, forgetHost, pairedHost, pairedHosts, rememberHost, type PairedHost } from './hosts.ts'
import { isInAppBrowser } from './in-app.ts'
import { guideSteps, showGuide } from './install-guide.ts'
import { currentAgent, isIos, platformOf, standalone } from './platform.ts'
import { forgetPush, HostNotices } from './push.ts'
import { fill, text } from './text.ts'

const base = new URL(document.baseURI)
const main = document.querySelector('main')!
const show = (...children: Child[]): void => main.replaceChildren(h('div', { className: 'card' }, ...children))
/** Android shows the Home Screen steps once on its own, after pairing; per relay like the paired computers. */
const GUIDED = `eduwork-remote-guided ${base.pathname}`

function failure(error: unknown): string {
  if (error instanceof Refused) return text.refused[error.reason]
  if (error instanceof ChannelClosed && error.code === Close.hostOffline) return text.hostOffline
  console.warn(error)
  return text.connectFailed
}

// ---- the base URL: paired computers and pairing ----

/** @param open - open the only paired computer right away; not after removing one, while the page renews the push subscription. */
async function home(open = true): Promise<void> {
  const link = parsePairingLink(location.hash)
  if (link !== undefined) return showPairing(link, location.href)
  const hosts = await pairedHosts()
  if (open && hosts.length === 1 && !new URLSearchParams(location.search).has('list')) return location.replace(hostPath(hosts[0]!.hostId))
  const paste = h('input', { type: 'url', placeholder: text.pastePlaceholder, autocomplete: 'off' })
  const error = note('')
  const go = (): void => {
    const url = parseUrl(paste.value.trim())
    const pasted = url === undefined ? undefined : parsePairingLink(url.hash)
    if (url === undefined || pasted === undefined) return void (error.textContent = text.badLink)
    // A link to another relay opens there.
    if (url.origin + url.pathname !== base.href) return location.assign(url)
    void showPairing(pasted, url.href)
  }
  show(
    h('h1', { textContent: text.hosts }),
    hosts.length === 0 ? note(text.noHosts) : h('ul', {}, ...hosts.map(host => h('li', {},
      h('span', { textContent: host.name }),
      h('a', { className: 'button primary', href: hostPath(host.hostId), textContent: text.open }),
      // The list need not wait for the new subscription, which waits for any page turning notices on.
      h('button', { textContent: text.forget, onclick: () => void forgetHost(host.hostId).then(() => void forgetPush()).then(() => home(false)) }),
    ))),
    h('label', {}, text.pasteLabel, paste),
    h('button', { className: 'primary', textContent: text.pasteGo, onclick: go }),
    error,
  )
}

/** `URL.parse` is missing from Safari before 18. */
function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

function deviceName(): string {
  const agent = navigator.userAgent
  const device = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) || isIos(currentAgent()) ? 'iPad' : /Android/.test(agent) ? 'Android'
    : /Mac OS X/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : ''
  const browser = /EdgA?\/|EdgiOS/.test(agent) ? 'Edge' : /Firefox|FxiOS/.test(agent) ? 'Firefox' : /Chrome|CriOS/.test(agent) ? 'Chrome' : /Safari/.test(agent) ? 'Safari' : ''
  return [device, browser].filter(Boolean).join(' ') || 'Browser'
}

/** Only a browser that can keep the device and open the computer pairs; otherwise the computer would list a device that never connects. */
async function showPairing(link: PairingLink, href: string): Promise<void> {
  const inApp = isInAppBrowser(navigator.userAgent)
  // An app's "open in browser" takes the page's address, so there the invite stays in it, pasted ones too, until the user pairs here.
  const dropInvite = (): void => history.replaceState(null, '', base)
  history.replaceState(null, '', inApp ? href : base)
  const missing = await missingCapability()
  if (missing !== undefined) {
    console.warn('remote access is unavailable here:', missing)
    return show(h('h1', { textContent: text.pairTitle }), note(inApp ? text.inAppUnsupported : text.noServiceWorker), ...linkActions(href))
  }
  if (inApp) {
    return show(
      h('h1', { textContent: text.pairTitle }), note(text.inApp), ...linkActions(href),
      h('button', { textContent: text.useHere, onclick: () => { dropInvite(); showPairingForm(link, text.inAppHere) } }),
      // The app's menu is above a page of its own, not above a frame in a portal.
      window === window.top && h('div', { className: 'pointer', ariaHidden: 'true', textContent: '↗' }),
    )
  }
  // On iOS the Home Screen app keeps its own storage, so a pairing made in Safari would not carry over to it.
  const platform = platformOf(currentAgent())
  if (platform !== undefined && isIos(currentAgent()) && !standalone()) {
    return show(
      h('h1', { textContent: text.pairTitle }), note(text.iosInstall), ...linkActions(href),
      ...guideSteps(platform, 'pair'),
      h('button', { textContent: text.pairHere, onclick: () => showPairingForm(link) }),
    )
  }
  showPairingForm(link)
}

/** What remote access needs and this browser lacks, if anything. */
async function missingCapability(): Promise<string | undefined> {
  if (!isSecureContext || crypto.subtle === undefined) return 'a secure context'
  if (!('serviceWorker' in navigator)) return 'Service Workers'
  try {
    await canKeepDeviceKey()
  } catch (error) {
    return `storing the device key: ${String(error)}`
  }
  try {
    // The worker that opening a computer needs; its scope leaves this page alone.
    await navigator.serviceWorker.register('sw.js', { scope: 'h/' })
  } catch (error) {
    return `registering the Service Worker: ${String(error)}`
  }
}

/** The link in a box the user can select by hand, and a button that copies it. */
function linkActions(href: string): Child[] {
  const box = h('p', { className: 'link', textContent: href })
  const copy = h('button', { className: 'primary', textContent: text.copyLink })
  copy.onclick = () => void copyText(href, box).then(copied => (copy.textContent = copied ? text.copied : text.copyByHand))
  return [box, copy]
}

function showPairingForm(link: PairingLink, hint?: string): void {
  const name = h('input', { value: deviceName(), maxLength: 64 })
  const start = async (): Promise<void> => {
    try {
      const host = await pair(link, name.value.trim() || deviceName(), code => show(
        h('h1', { textContent: text.confirmTitle }),
        h('p', { className: 'code', textContent: `${code.slice(0, 3)} ${code.slice(3)}` }),
        note(text.confirmHint),
      ))
      await rememberHost(host)
      show(note(text.paired))
      location.replace(hostPath(host.hostId))
    } catch (error) {
      show(note(failure(error)), h('a', { className: 'button', href: '?list', textContent: text.back }))
    }
  }
  show(
    h('h1', { textContent: text.pairTitle }),
    hint !== undefined && note(hint),
    h('label', {}, text.deviceName, name),
    note(text.deviceNameHint),
    note(text.pairOwn),
    h('button', { className: 'primary', textContent: text.pairGo, onclick: () => void start() }),
  )
}

// ---- `h/<hostId>/`: one connected computer ----

async function openHost(hostId: string): Promise<void> {
  const host = await pairedHost(hostId)
  if (host === undefined) return location.replace('?list')
  if (!('serviceWorker' in navigator)) return show(note(text.noServiceWorker))
  document.title = host.name
  const updating = navigator.serviceWorker.controller !== null
  // Scoped to this relay's computers, so the worker leaves other pages of a shared domain alone.
  const registration = await navigator.serviceWorker.register('sw.js', { scope: 'h/' })
  await activated(registration)
  // A worker replacing the one this page started with may speak a newer bridge; let the user reload when it suits them.
  if (updating) navigator.serviceWorker.addEventListener('controllerchange', () => banner(text.update, text.reload, () => location.reload()), { once: true })

  const link = new HostLink(host, state => {
    status(host, link, state)
    if (state.state === 'connected') void notices.connected()
  })
  // A tapped notice opens the page at its conversation; the interface opens it once it can.
  const session = new URLSearchParams(location.search).get('session') ?? undefined
  if (session !== undefined) history.replaceState(null, '', location.pathname)
  const notices = new HostNotices(hostId, link, session)
  Object.assign(window, { remotePush: notices })
  installBridge(link)
  link.start()
  const platform = platformOf(currentAgent())
  if (platform?.startsWith('android') && !standalone() && localStorage.getItem(GUIDED) === null) showGuide(platform, 'open', () => localStorage.setItem(GUIDED, '1'))
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && link.check())
  addEventListener('online', () => link.check())
}

/** Wait for this page's own worker to activate; `serviceWorker.ready` may still name an older one. */
async function activated(registration: ServiceWorkerRegistration): Promise<void> {
  const worker = registration.installing ?? registration.waiting ?? registration.active
  if (worker === null || worker.state === 'activated') return
  await new Promise<void>(resolve => worker.addEventListener('statechange', () => worker.state === 'activated' && resolve()))
}

function installBridge(link: HostLink): void {
  const fetchVia = async (request: BridgeRequest, signal?: AbortSignal | null): Promise<BridgeResponse> => {
    const tunnel = link.tunnel
    if (tunnel === undefined) return { error: 'not connected to the computer' }
    try {
      const response = await tunnel.fetch({
        method: request.method,
        url: request.url,
        headers: Object.fromEntries(request.headers),
        ...request.body !== undefined && { body: new Uint8Array(request.body) },
      }, signal ?? undefined)
      return { status: response.status, headers: [...response.headers], body: await response.arrayBuffer() }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      return { error: String(error) }
    }
  }
  const remoteTunnel: RemoteTunnel = {
    fetch: fetchVia,
    async *openStream(endpoint, payload, signal, uplink) {
      const tunnel = link.tunnel
      if (tunnel === undefined) throw new Error('not connected to the computer')
      yield* tunnel.openStream(endpoint, payload, signal, uplink)
    },
  }
  Object.assign(window, { remoteTunnel })
  navigator.serviceWorker.addEventListener('message', ({ data, ports }: MessageEvent<FetchMessage>) => {
    if (data?.kind !== 'fetch') return
    void fetchVia(data.request).then(reply => ports[0]!.postMessage(reply, 'body' in reply ? [reply.body] : []))
  })
  navigator.serviceWorker.startMessages()
}

const bar = h('div', { id: 'bar', hidden: true })
document.body.append(bar)
let ticker: ReturnType<typeof setInterval> | undefined

function status(host: PairedHost, link: HostLink, state: HostLinkState): void {
  clearInterval(ticker)
  bar.hidden = state.state === 'connected'
  if (state.state === 'connecting') bar.replaceChildren(fill(text.connecting, { name: host.name }))
  if (state.state === 'waiting') {
    const tick = (): void => bar.replaceChildren(
      fill(state.offline ? text.waitingOffline : text.waitingLost, { name: host.name, seconds: Math.max(0, Math.ceil((state.retryAt - Date.now()) / 1000)) }),
      h('button', { textContent: text.retry, onclick: () => link.check() }),
    )
    tick()
    ticker = setInterval(tick, 1000)
  }
  if (state.state === 'connected' && document.querySelector('iframe') === null) {
    main.replaceChildren(h('iframe', { src: appPath(host.hostId), title: state.host }))
  }
  if (state.state === 'unpaired') {
    bar.hidden = true
    void forgetHost(host.hostId)
    show(note(text.refused[state.reason]), h('a', { className: 'button', href: '?list', textContent: text.back }))
  }
}

function banner(message: string, action: string, onAction: () => void): void {
  document.body.append(h('div', { id: 'banner' }, message, h('button', { textContent: action, onclick: onAction })))
}

const target = parseHostPath(location.pathname.slice(base.pathname.length))
// The Service Worker unpacks the computer's interface with DecompressionStream (Safari from iOS 16.4);
// without it the interface would stay blank, so say so before the device is paired or opened.
if (typeof DecompressionStream === 'undefined') show(note(text.tooOld))
else void (target !== undefined && target.rest === '' ? openHost(target.hostId) : home()).catch(error => show(note(failure(error))))
