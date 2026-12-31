import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHost, authenticate } from './host-transport.mjs'
import { sameExecutable } from './desktop-paths.mjs'
import { productRuntimeRelativePath } from './runtime-layout.mjs'
import { forwardWebRequest, serveWebDocument } from './web-document.mjs'
import { classifyDesktopRequest } from './desktop-web-paths.mjs'
export { createDesktopSharedTextures } from './host-transport.mjs'

// The static frontend is shell-owned and already present in the product tree.
// It must not wait for the Host process that the same page is about to boot.
export function staticDesktopResponse(request, webRoot) {
  const route = classifyDesktopRequest(request)
  if (route.kind === 'forbidden') return Promise.resolve(new Response(null, { status: 403 }))
  if (route.kind === 'static') return serveWebDocument(request, webRoot)
  return undefined
}

// Preserve the product shell's lifecycle contract while the pinned official
// Host owns Web transport. Credentials never cross the renderer bridge.
export class DesktopHostProcess {
  #host; #ready; #cookie; #runtime; #webRoot; #frames
  constructor(node, projectDir, inspectPort, options = {}) {
    if (!process.env.EDUWORK_PRODUCT_ROOT) throw new Error('Product Runtime location is unavailable')
    let identity = null
    try { identity = JSON.parse(readFileSync(join(process.env.EDUWORK_PRODUCT_ROOT, 'assembly.json'), 'utf8')) }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
    this.#runtime = join(process.env.EDUWORK_PRODUCT_ROOT, productRuntimeRelativePath(identity))
    this.#webRoot = join(this.#runtime, 'node_modules/@deepseek-ai/dsh-web-frontend/dist')
    this.#frames = options.frames
    this.#host = createHost(node, this.#runtime, projectDir, {
      ...this.#frames?.hostOptions,
      inspectPort, environment: options.environment ?? process.env, onFailure: options.onFailure,
      packageManager: { pnpm: join(this.#runtime, 'node_modules/pnpm/bin/pnpm.mjs'), nodeBin: options.nodeBin ?? dirname(node) },
    }, { bootstrap: options.bootstrap, onLog: options.onLog, electronNode: sameExecutable(node, process.execPath) })
  }
  async start() {
    const ready = await this.#host.start()
    try {
      const url = new URL(ready.url)
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || !url.port) {
        throw new Error('Host reported an invalid loopback address')
      }
      this.#cookie = await authenticate(ready)
      this.#ready = { origin: url.origin, injections: ready.injections ?? [] }
      return this.boot()
    } catch (error) {
      await this.stop()
      throw error
    }
  }
  boot() {
    if (!this.#ready) throw new Error('Desktop Host has not finished starting')
    return { injections: this.#ready.injections, streamBaseUrl: this.#ready.origin }
  }
  get origin() { return this.#ready?.origin }
  inspectQuit() { return this.#host.inspectQuit() }
  async readLocalePreference() {
    const rpcId = randomUUID(), method = 'settings/describe'
    const response = await this.fetch(new Request(`dsh-app://app/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: {} } }),
    }))
    const envelope = await response.json()
    if (!response.ok || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || envelope.result?.ok !== true) throw new Error('Desktop locale unavailable')
    const preference = envelope.result.value?.namespaces?.find(item => item.ns === 'locale')?.value?.preference
    if (preference != null && typeof preference !== 'string') throw new Error('Invalid desktop locale preference')
    return preference ?? null
  }
  fetch(request) {
    const staticResponse = staticDesktopResponse(request, this.#webRoot)
    if (staticResponse) return staticResponse
    if (!this.#ready) return Promise.resolve(new Response(null, { status: 503 }))
    return forwardWebRequest(request, this.#ready.origin, this.#cookie)
  }
  socketHeaders(details, ownerId) {
    if (!this.#ready || new URL(details.url).host !== new URL(this.#ready.origin).host) return {}
    const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([key, value]) => [key.toLowerCase(), value]))
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || details.webContentsId !== ownerId || headers.origin !== 'dsh-app://app') {
      return { cancel: true }
    }
    return { requestHeaders: { ...headers, origin: this.#ready.origin, cookie: this.#cookie, 'sec-fetch-site': 'same-origin' } }
  }
  updateTasks(action) { return this.#host.updateTasks(action) }
  resolveDragResource(address, signal) { return this.#host.resolveDragResource(address, signal) }
  async stop(requireGraceful = false) {
    this.#ready = undefined
    this.#cookie = undefined
    try { await this.#host.stop(requireGraceful) }
    finally { await this.#frames?.disposeHost() }
  }
}
