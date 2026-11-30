import { WebContentsView, session } from 'electron'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { EMBED_MESSAGE, embeddedDescriptor, officialPage, allowedNavigation, allowedDownload, surfaceBounds } from './embedded-policy.mjs'

// Each view is independent of ordinary/Agent browser tabs and their cookies.
export function createEmbeddedViews({ getWindow, openExternal, preload = fileURLToPath(new URL('./preload-embedded.cjs', import.meta.url)), now = Date.now, diagnose = () => {} }) {
  const views = new Map()
  let closed = false, latestVisibleRevision = -1
  const enqueue = (row, message) => {
    if (!views.has(row.id)) return
    if (row.events.length >= 32) { void destroy(row); return }
    row.events.push({ ...message, document: row.document, eventID: randomUUID() })
  }
  async function destroy(row, reason = 'closed') {
    if (!views.delete(row.id)) return
    diagnose({ event: 'closed', target: row.descriptor.target, reason })
    if (!views.size) latestVisibleRevision = -1
    row.document++
    row.view.setVisible(false)
    row.window?.contentView.removeChildView(row.view)
    row.downloads.forEach(item => { try { item.cancel() } catch {} })
    if (!row.view.webContents.isDestroyed()) row.view.webContents.close({ waitForBeforeUnload: false })
    await row.partition.clearStorageData()
    await row.partition.clearCache()
    await row.partition.closeAllConnections()
  }
  const sweep = setInterval(() => { for (const row of views.values()) if (now() - row.heartbeat > 15000) void destroy(row, 'host_timeout').catch(() => {}) }, 5000)
  sweep.unref?.()
  function create(raw) {
    if (closed || views.size >= 8) throw Error('Embedded application unavailable')
    const descriptor = embeddedDescriptor(raw), id = randomUUID(), partition = session.fromPartition(`eduwork-embedded-${id}`, { cache: false })
    partition.setPermissionCheckHandler(() => false)
    partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    const publicSpec = { origin: descriptor.origin, pathname: descriptor.pathname, hash: descriptor.hash, bridgeName: descriptor.bridgeName }
    const view = new WebContentsView({ webPreferences: { session: partition, preload, contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      navigateOnDragDrop: false, additionalArguments: ['--eduwork-embedded=' + encodeURIComponent(JSON.stringify(publicSpec))] } })
    const row = { id, descriptor, partition, view, events: [], document: 0, heartbeat: now(), downloads: new Set(), ready: false, challenge: null }
    views.set(id, row)
    view.setVisible(false)
    const contents = view.webContents
    const external = rawURL => { try { const url = new URL(rawURL); if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) void Promise.resolve(openExternal(url.href)).catch(() => {}) } catch {} }
    // A normal attachment link navigates before Content-Disposition is known.
    // Route allowed sources through the same isolated session's downloader;
    // HTML responses are handed to the system browser in will-download below.
    const leave = url => { if (allowedDownload(descriptor, url)) contents.downloadURL(url); else external(url) }
    const navigation = (event, url) => { if (!allowedNavigation(descriptor, url)) { event.preventDefault(); leave(url) } }
    contents.on('will-navigate', navigation)
    contents.on('will-redirect', (event, url) => { if (!allowedNavigation(descriptor, url)) event.preventDefault() })
    contents.setWindowOpenHandler(({ url }) => { leave(url); return { action: 'deny' } })
    contents.on('did-start-navigation', (_event, _url, inPlace, main) => {
      if (main && !inPlace) { row.document++; row.challenge = null; row.ready = false }
    })
    contents.on('did-navigate-in-page', (_event, url, main) => { if (main && !officialPage(descriptor, url)) void destroy(row, 'untrusted_navigation').catch(() => {}) })
    contents.on('did-fail-load', (_event, code, _description, _url, main) => { if (main && code !== -3) enqueue(row, { type: 'host-error', code: 'load_failed' }) })
    contents.on('render-process-gone', () => { enqueue(row, { type: 'host-error', code: 'renderer_gone' }); view.setVisible(false) })
    // Listener is installed before navigation. Metadata is Electron's, not the payload's.
    contents.on('ipc-message', (event, channel, rawMessage) => {
      if (channel !== EMBED_MESSAGE || event.senderFrame !== contents.mainFrame || !officialPage(descriptor, event.senderFrame.url) || !officialPage(descriptor, contents.getURL()) || typeof rawMessage !== 'string' || rawMessage.length > 8192) return
      let message; try { message = JSON.parse(rawMessage) } catch { return }
      if (!message || message.protocol !== descriptor.protocol || message.target !== descriptor.target) return
      if (message.type === 'authorization-required' && /^[0-9a-f]{64}$/u.test(message.challenge)) {
        row.challenge = { value: message.challenge, until: now() + 60000, document: row.document }
        enqueue(row, { type: message.type, challenge: message.challenge })
      } else if (message.type === 'ready') {
        diagnose({ event: 'identity_check', target: descriptor.target, matched: message.userid === descriptor.subject, matchedAsString: String(message.userid) === descriptor.subject, receivedType: typeof message.userid })
        if (message.userid !== descriptor.subject) { void destroy(row, 'identity_mismatch').catch(() => {}); return }
        row.ready = true; row.challenge = null; enqueue(row, { type: 'ready' })
      } else if (message.type === 'session-expired') { row.ready = false; row.challenge = null; enqueue(row, { type: message.type }) }
      else if (message.type === 'close') { void destroy(row, 'page_closed').catch(() => {}) }
      else if (message.type === 'error') enqueue(row, { type: 'host-error', code: 'page_error' })
    })
    // Ordinary and Blob downloads use Electron's standard Save dialog. Never
    // forward Cookie/Authorization into a separate arbitrary downloader.
    partition.on('will-download', (event, item, owner) => {
      if (owner !== contents || !officialPage(descriptor, contents.getURL()) || !item.getURLChain().every(url => allowedDownload(descriptor, url))) { event.preventDefault(); return }
      if (['text/html', 'application/xhtml+xml'].includes(item.getMimeType())) { event.preventDefault(); external(item.getURL()); return }
      row.downloads.add(item); item.once('done', () => row.downloads.delete(item))
    })
    // Strip embedded credentials on cross-origin subresource/download requests.
    partition.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders }
      try { if (new URL(details.url).origin !== descriptor.origin) for (const key of Object.keys(headers)) if (['cookie', 'authorization'].includes(key.toLowerCase()) || /csrf/iu.test(key)) delete headers[key] } catch {}
      callback({ requestHeaders: headers })
    })
    void contents.loadURL(descriptor.entryURL).catch(() => enqueue(row, { type: 'host-error', code: 'load_failed' }))
    return { supported: true, handle: id }
  }
  return {
    async handle(body) {
      if (closed) throw Error('Embedded service stopped')
      if (body.action === 'supported') return { supported: true }
      if (body.action === 'open') return create(body.application)
      const row = views.get(body.handle)
      if (!row) return { supported: true, state: 'closed' }
      row.heartbeat = now()
      if (body.action === 'events') return { state: 'available', ready: row.ready, events: row.events.splice(0) }
      if (body.action === 'layout') {
        if (!Number.isSafeInteger(body.revision) || body.revision < (row.layoutRevision ?? -1)) return { state: 'stale' }
        if (body.visible === true && body.revision < latestVisibleRevision) return { state: 'stale' }
        row.layoutRevision = body.revision
        if (body.visible === true) latestVisibleRevision = body.revision
        if (body.visible === true) for (const other of views.values()) if (other !== row) other.view.setVisible(false)
        const window = getWindow()
        if (!window || window.isDestroyed()) { diagnose({ event: 'layout_rejected', target: row.descriptor.target, reason: 'missing_window' }); return { state: 'closed' } }
        if (row.window !== window) { row.window?.contentView.removeChildView(row.view); window.contentView.addChildView(row.view); row.window = window }
        const zoom = window.webContents.getZoomFactor()
        const bounds = surfaceBounds(Object.fromEntries(Object.entries(body.bounds).map(([key, value]) => [key, value * zoom])), window.getContentSize())
        row.view.setBounds(bounds)
        row.view.setVisible(body.visible === true && bounds.width > 0 && bounds.height > 0)
        return { state: 'available' }
      }
      if (body.action === 'reply') {
        const challenge = row.challenge
        if (!challenge || body.document !== row.document || body.challenge !== challenge.value || now() >= challenge.until || !officialPage(row.descriptor, row.view.webContents.getURL())) return { state: 'stale' }
        if (body.ticket !== undefined && !/^[A-Za-z0-9_-]{43}$/u.test(body.ticket)) throw Error('Invalid embedded ticket')
        const method = body.ticket ? 'acceptTicket' : 'authorizationFailed'
        const argument = body.ticket ?? String(body.message ?? '连接失败，请重试').slice(0, 300)
        row.challenge = null
        const document = row.document
        try { await row.view.webContents.executeJavaScript(`window[${JSON.stringify(row.descriptor.controllerName)}]?.${method}(${JSON.stringify(argument)})`) }
        catch (error) {
          // The page may navigate to its consume endpoint before an async
          // controller return crosses IPC. That old document is now obsolete.
          if (!views.has(row.id) || row.document !== document) return { state: 'stale' }
          throw error
        }
        return { state: 'available' }
      }
      if (body.action === 'close') {
        row.view.setVisible(false)
        if (!row.view.webContents.isDestroyed() && officialPage(row.descriptor, row.view.webContents.getURL())) {
          await Promise.race([row.view.webContents.executeJavaScript(`window[${JSON.stringify(row.descriptor.controllerName)}]?.close()`).catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))])
        }
        await destroy(row); return { state: 'closed' }
      }
      throw Error('Unsupported embedded operation')
    },
    async close() { closed = true; clearInterval(sweep); await Promise.allSettled([...views.values()].map(row => destroy(row, 'shutdown'))) },
  }
}
