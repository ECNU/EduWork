// Local acceptance check of the built web client (not run in CI, which
// installs no browsers). A real relay serves lib/web; a Host with a stand-in
// DSH serves a small document that uses the carrier hooks the way DSH's
// client does. In Chromium and WebKit: pair through the page while the Host
// owner approves, load the document through the Service Worker (its script
// gzipped by the Host and unpacked by the worker), call an RPC,
// read a stream, fetch and download a file, send an upload larger than the credit window,
// survive the Host going away and coming back, and lose access on revocation.
// Each engine runs against a relay at the root of its domain and one below a
// path of its own, which must not see a single request outside that path; the
// latter also inside a frame of another page of its domain, as a portal embeds it.
// One more run takes away the built-ins Safari lacks before iOS 17.4, as on an iPad with iOS 16;
// a browser older than iOS 16.4 must be told so instead of pairing a device that cannot show the interface.
// Inside an app such as WeChat the page sends the user to a browser first and pairs there only when asked;
// a browser without what remote access needs is told so before the computer is ever asked.
//
//   node scripts/build.ts && node scripts/check-web.ts [chromium|webkit ...]
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit, type Frame } from 'playwright-core'
import { HostStore } from '../src/devices/store.ts'
import type { HostAdapter, Peer } from '../src/host/adapter.ts'
import { Relay } from '../src/relay/relay.ts'
import { webClient } from '../src/relay/web.ts'
import { RemoteAccess } from '../src/remote-access.ts'

const ACCESS_KEY = 'check-web'
const UPLOAD_BYTES = 3 * 1024 * 1024 + 4321
const engines = { chromium, webkit }
const selected = (process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(engines)) as (keyof typeof engines)[]

// What the stand-in DSH document does once loaded: the same calls DSH's client makes through the hooks.
const APP = `
const transport = globalThis.__DSH_TRANSPORT__
const plain = value => Object.getPrototypeOf(value) === Object.prototype
window.exercise = async () => {
  const result = { marked: document.documentElement.hasAttribute('data-eduwork-remote') }
  // Built-ins DSH's client calls without checking for them.
  const { promise, resolve } = Promise.withResolvers()
  resolve(AbortSignal.any([new AbortController().signal]).aborted)
  const target = new Uint8Array(2)
  const hexSet = target.setFromHex('cafe')
  const b64Set = target.setFromBase64('q80=')
  result.builtins = [
    await promise,
    URL.canParse('notes.txt', document.baseURI),
    new Uint8Array([0, 0xab, 0xff]).toHex(),
    Uint8Array.fromHex('00abff').toBase64({ alphabet: 'base64url', omitPadding: true }),
    Uint8Array.fromBase64('AKv_', { alphabet: 'base64url' }).toHex(),
    hexSet.read === 4 && hexSet.written === 2 && b64Set.read === 4 && b64Set.written === 2 && target.toHex() === 'abcd',
  ]
  const runWorker = factory => new Promise((resolve, reject) => {
    const { worker, cleanup } = factory()
    let settled = false
    const finish = (ok, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate()
      cleanup?.()
      if (ok) resolve(value)
      else reject(value)
    }
    const timer = setTimeout(() => finish(false, new Error('worker timed out')), 5000)
    worker.onmessage = event => finish(true, event.data)
    worker.onerror = event => finish(false, new Error(event.message || 'worker error'))
  })
  const blobWorkerBody = \`
    function bareThisIsUndefined() { return this === undefined }
    const { promise, resolve } = Promise.withResolvers()
    resolve(AbortSignal.any([new AbortController().signal]).aborted)
    const dst = new Uint8Array(2)
    const h = dst.setFromHex('cafe')
    const b = dst.setFromBase64('q80=')
    promise.then(aborted => self.postMessage({
      builtins: [
        aborted,
        URL.canParse('notes.txt', 'https://example.edu/'),
        new Uint8Array([0, 0xab, 0xff]).toHex(),
        Uint8Array.fromHex('00abff').toBase64({ alphabet: 'base64url', omitPadding: true }),
        Uint8Array.fromBase64('AKv_', { alphabet: 'base64url' }).toHex(),
        h.read === 4 && h.written === 2 && b.read === 4 && b.written === 2 && dst.toHex() === 'abcd',
      ],
      strictThisUndefined: bareThisIsUndefined(),
      hexIsPolyfill: !Uint8Array.prototype.toHex.toString().includes('[native code]'),
    }))
  \`
  const strictBlobWorkerBody = '"use strict";\\n' + blobWorkerBody
  result.workers = {
    classicSameOrigin: await runWorker(() => ({ worker: new Worker('./assets/classic-worker.js') })),
    moduleSameOrigin: await runWorker(() => ({ worker: new Worker('./assets/module-worker.mjs', { type: 'module' }) })),
    blobModule: await runWorker(() => {
      const url = URL.createObjectURL(new Blob([blobWorkerBody], { type: 'text/javascript' }))
      return { worker: new Worker(url, { type: 'module', name: 'dsh-pdf' }), cleanup: () => URL.revokeObjectURL(url) }
    }),
    blobClassicStrict: await runWorker(() => {
      const url = URL.createObjectURL(new Blob([strictBlobWorkerBody]))
      return { worker: new Worker(url, { name: 'dsh-strict' }), cleanup: () => URL.revokeObjectURL(url) }
    }),
    blobClassicStrictImmediateRevoke: await runWorker(() => {
      const url = URL.createObjectURL(new Blob([strictBlobWorkerBody], { type: 'text/javascript' }))
      const worker = new Worker(url, { name: 'dsh-strict-revoke' })
      URL.revokeObjectURL(url)
      return { worker }
    }),
    blobClassicSloppyImmediateRevoke: await runWorker(() => {
      const url = URL.createObjectURL(new Blob([blobWorkerBody], { type: 'text/javascript' }))
      const worker = new Worker(url, { name: 'dsh-excel' })
      URL.revokeObjectURL(url)
      return { worker }
    }),
  }
  const rpc = await transport.fetch(new URL('api/session/list', document.baseURI), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpcId: 'r1' }) })
  result.rpc = await rpc.json()
  result.rpcPlain = plain(result.rpc)
  result.items = []
  for await (const item of transport.openStream('$events', { from: 0 }, new AbortController().signal)) result.items.push(item)
  result.itemsPlain = result.items.every(plain)
  result.file = await (await fetch('api/file?path=notes.txt')).text()
  const upload = new Uint8Array(${UPLOAD_BYTES}).map((_, i) => (i * 7) % 256)
  result.uploaded = await (await fetch('api/session/uploadFileBinary', { method: 'POST', body: upload })).text()
  try {
    for await (const _ of transport.openStream('terminal/create', {}, new AbortController().signal)) {}
  } catch (error) {
    result.refused = error.dshRemoteStreamFailure
  }
  return result
}
// A download the browser manages itself, as DSH's export and document previews start them.
window.save = () => Object.assign(document.createElement('a'), { href: 'api/file?path=notes.txt', download: 'notes.txt' }).click()
document.getElementById('state').textContent = 'loaded'
`

/** The `accept-encoding` of each request for the document's script. */
const scriptEncodings: (string | null)[] = []

function fakeDsh(): HostAdapter {
  const peers = new WeakSet<Peer>()
  return {
    createPeer: () => {
      const peer = { dispose: async () => { peers.delete(peer) } }
      peers.add(peer)
      return peer
    },
    async page(request, peer) {
      assert.ok(peers.has(peer), 'the page must receive its admitted connection Peer')
      const { pathname } = new URL(request.url)
      if (pathname === '/') return new Response('<!doctype html><html><head><title>DSH</title><script type="module" src="./assets/app.js"></script></head><body><p id="state">loading</p></body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (pathname === '/assets/app.js') {
        scriptEncodings.push(request.headers.get('accept-encoding'))
        return new Response(APP, { headers: { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=31536000, immutable' } })
      }
      if (pathname === '/assets/classic-worker.js') {
        return new Response(
          "importScripts('./classic-dep.js'); fetch('./worker-data.txt').then(r => r.text()).then(fetched => self.postMessage({ dep: self.CLASSIC_DEP, fetched, pathname: new URL(self.location.href).pathname }));",
          { headers: { 'content-type': 'text/javascript' } },
        )
      }
      if (pathname === '/assets/classic-dep.js') {
        return new Response("self.CLASSIC_DEP = 'classic-dep-ok';", { headers: { 'content-type': 'text/javascript' } })
      }
      if (pathname === '/assets/module-worker.mjs') {
        return new Response(
          "import { MODULE_DEP } from './module-dep.mjs'; const fetched = await (await fetch('./worker-data.txt')).text(); self.postMessage({ dep: MODULE_DEP, fetched, pathname: new URL(self.location.href).pathname, metaPathname: new URL(import.meta.url).pathname });",
          { headers: { 'content-type': 'text/javascript' } },
        )
      }
      if (pathname === '/assets/module-dep.mjs') {
        return new Response("export const MODULE_DEP = 'module-dep-ok';", { headers: { 'content-type': 'text/javascript' } })
      }
      if (pathname === '/assets/worker-data.txt') {
        return new Response('worker-data-ok', { headers: { 'content-type': 'text/plain' } })
      }
      return new Response(null, { status: 404 })
    },
    async api(request) {
      const { pathname } = new URL(request.url)
      if (pathname === '/api/session/list') return Response.json({ type: 'server-response', rpcId: (await request.json() as { rpcId: string }).rpcId, result: { ok: true, value: ['s1'] } })
      if (pathname === '/api/file') return new Response('hello from the Host')
      if (pathname === '/api/session/uploadFileBinary') {
        const bytes = new Uint8Array(await request.arrayBuffer())
        return new Response(String(bytes.length === UPLOAD_BYTES && bytes.every((byte, i) => byte === (i * 7) % 256)))
      }
      return new Response(null, { status: 404 })
    },
    async *openStream(endpoint) { yield { endpoint, n: 1 }; yield { nested: { n: 2 } } },
    streamFailure: error => ({ code: 'internal', message: String(error), details: {} }),
  }
}

/** Takes away, in every frame, the built-ins Safari added after iOS 16 and Chromium added in 133. */
const IOS16 = 'delete Promise.withResolvers; delete AbortSignal.any; delete URL.canParse; delete Uint8Array.prototype.toHex; delete Uint8Array.fromHex; delete Uint8Array.prototype.setFromHex; delete Uint8Array.prototype.toBase64; delete Uint8Array.fromBase64; delete Uint8Array.prototype.setFromBase64'

/** The portal of the relay's domain, outside its path: it embeds the relay page named after `#`. */
const PORTAL = '/portal/'
// Keep the portal's own favicon request out of the relay path assertion.
const PORTAL_PAGE = '<!doctype html><head><link rel="icon" href="data:,"></head><body><iframe style="width:390px;height:844px" onload="document.body.dataset.framed = 1"></iframe><script>document.querySelector("iframe").src = decodeURIComponent(location.hash.slice(1))</script></body>'

/** A relay below `path` on its own server, which lets pages of its domain embed it only when `embedded`; `strays` collects every other request that reached the domain outside it. */
async function serve(path: string, embedded: boolean) {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${path}`
  const relay = new Relay({ url, accessKeys: [ACCESS_KEY] })
  const web = webClient(fileURLToPath(new URL('../lib/web/', import.meta.url)), url, embedded ? "'self'" : undefined)
  const strays: string[] = []
  server.on('request', (request, response) => {
    if (request.url === PORTAL) return void response.writeHead(200, { 'content-type': 'text/html' }).end(PORTAL_PAGE)
    if (!request.url!.startsWith(path)) strays.push(request.url!)
    void web(request, response)
  })
  server.on('upgrade', (request, socket, head) => {
    if (!request.url!.startsWith(path)) strays.push(request.url!)
    if (!relay.upgrade(request, socket, head)) socket.destroy()
  })
  return { url, strays, close: () => { relay.close(); server.close() } }
}

async function until<T>(read: () => T | undefined, what: string, ms = 15_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 50))) {
    const value = read()
    if (value !== undefined) return value
  }
  throw new Error(`timed out waiting for ${what}`)
}

const startHost = (store: HostStore, relay: string): RemoteAccess => {
  const access = new RemoteAccess({ adapter: fakeDsh(), store, relay, credential: async () => ({ credential: { accessKey: ACCESS_KEY } }), hostName: 'Lab PC', warn: () => {} })
  access.start()
  return access
}

async function check(name: keyof typeof engines, path: string, embedded: boolean, ios16: boolean): Promise<Record<string, unknown>> {
  const { url, strays, close } = await serve(path, embedded)
  const store = await HostStore.open(join(await mkdtemp(join(tmpdir(), 'check-web-')), 'state.json'))
  let access = startHost(store, url)
  await until(() => access.status().link.state === 'online' || undefined, 'the Host online')
  const launchOptions = name === 'chromium' && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : undefined
  const browser = await engines[name].launch(launchOptions)
  try {
    const page = await browser.newPage({ acceptDownloads: true })
    if (ios16) {
      await page.addInitScript(IOS16)
      if (name === 'chromium') {
        const cdp = await page.context().newCDPSession(page)
        let msgId = 1
        cdp.on('Target.attachedToTarget', async ({ sessionId, targetInfo }) => {
          try {
            if (targetInfo.type === 'worker') {
              await cdp.send('Target.sendMessageToTarget', {
                sessionId,
                message: JSON.stringify({ id: msgId++, method: 'Runtime.evaluate', params: { expression: IOS16 } }),
              })
            }
          } catch {
            // Worker or page may have closed concurrently while attaching.
          } finally {
            await cdp.send('Target.sendMessageToTarget', {
              sessionId,
              message: JSON.stringify({ id: msgId++, method: 'Runtime.runIfWaitingForDebugger', params: {} }),
            }).catch(() => {})
          }
        })
        await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false })
      }
    }
    let loader: Frame = page.mainFrame()
    if (embedded) {
      await page.goto(`${new URL(url).origin}${PORTAL}#${encodeURIComponent(access.createInvite())}`)
      loader = (await (await page.waitForSelector('iframe')).contentFrame())!
    } else {
      await page.goto(access.createInvite())
    }
    await loader.getByRole('button', { name: /开始配对|Pair/ }).click()
    const request = await until(() => access.status().pending[0], 'the pairing request')
    assert.equal((await loader.locator('.code').textContent())?.replace(' ', ''), request.code, 'both screens show the same code')
    access.decide(request.key, true)

    await loader.waitForURL(`${url}h/${store.identity.hostId}/`)
    const scope = await loader.evaluate(() => navigator.serviceWorker.ready.then(registration => registration.scope))
    assert.equal(scope, `${url}h/`, 'the worker is scoped to the relay\'s computers')
    const app = loader.frameLocator('iframe')
    await app.locator('#state', { hasText: 'loaded' }).waitFor()
    assert.equal(scriptEncodings.at(-1), 'gzip', 'the worker asks for the script gzipped')
    const frame = page.frames().find(candidate => candidate.url().endsWith('/app/'))!
    const result = await frame.evaluate(() => (window as unknown as { exercise(): Promise<Record<string, unknown>> }).exercise())
    assert.equal(result.marked, true, 'the preamble marks the document of a remote device')
    assert.deepEqual(result.builtins, [false, true, '00abff', 'AKv_', '00abff', true])
    const workers = result.workers as {
      classicSameOrigin: { dep: string; fetched: string; pathname: string }
      moduleSameOrigin: { dep: string; fetched: string; pathname: string; metaPathname: string }
      blobModule: { builtins: unknown[]; strictThisUndefined: boolean; hexIsPolyfill: boolean }
      blobClassicStrict: { builtins: unknown[]; strictThisUndefined: boolean; hexIsPolyfill: boolean }
      blobClassicStrictImmediateRevoke: { builtins: unknown[]; strictThisUndefined: boolean; hexIsPolyfill: boolean }
      blobClassicSloppyImmediateRevoke: { builtins: unknown[]; strictThisUndefined: boolean; hexIsPolyfill: boolean }
    }
    assert.equal(workers.classicSameOrigin.dep, 'classic-dep-ok')
    assert.equal(workers.classicSameOrigin.fetched, 'worker-data-ok')
    assert.ok(workers.classicSameOrigin.pathname.endsWith('/assets/classic-worker.js'))
    assert.equal(workers.moduleSameOrigin.dep, 'module-dep-ok')
    assert.equal(workers.moduleSameOrigin.fetched, 'worker-data-ok')
    assert.ok(workers.moduleSameOrigin.pathname.endsWith('/assets/module-worker.mjs'))
    assert.ok(workers.moduleSameOrigin.metaPathname.endsWith('/assets/module-worker.mjs'))
    assert.deepEqual(workers.blobModule.builtins, [false, true, '00abff', 'AKv_', '00abff', true])
    assert.equal(workers.blobModule.strictThisUndefined, true)
    assert.deepEqual(workers.blobClassicStrict.builtins, [false, true, '00abff', 'AKv_', '00abff', true])
    assert.equal(workers.blobClassicStrict.strictThisUndefined, true, 'strict classic Blob worker keeps "use strict" semantics')
    assert.deepEqual(workers.blobClassicStrictImmediateRevoke.builtins, [false, true, '00abff', 'AKv_', '00abff', true])
    assert.equal(workers.blobClassicStrictImmediateRevoke.strictThisUndefined, true, 'strict classic Blob worker survives immediate revokeObjectURL')
    assert.deepEqual(workers.blobClassicSloppyImmediateRevoke.builtins, [false, true, '00abff', 'AKv_', '00abff', true])
    assert.equal(workers.blobClassicSloppyImmediateRevoke.strictThisUndefined, false, 'non-strict classic Blob worker stays non-strict')
    if (ios16 && name === 'chromium') {
      assert.equal(workers.blobModule.hexIsPolyfill, true, 'Blob module worker executed injected fallback prelude')
      assert.equal(workers.blobClassicStrict.hexIsPolyfill, true, 'strict Blob classic worker executed injected fallback prelude')
      assert.equal(workers.blobClassicStrictImmediateRevoke.hexIsPolyfill, true, 'strict Blob classic worker (immediate revoke) executed injected fallback prelude')
      assert.equal(workers.blobClassicSloppyImmediateRevoke.hexIsPolyfill, true, 'non-strict Blob classic worker (immediate revoke) executed injected fallback prelude')
    }
    assert.deepEqual(result.rpc, { type: 'server-response', rpcId: 'r1', result: { ok: true, value: ['s1'] } })
    assert.deepEqual(result.items, [{ endpoint: '$events', n: 1 }, { nested: { n: 2 } }])
    assert.equal(result.rpcPlain, true, 'RPC results are objects of the iframe realm')
    assert.equal(result.itemsPlain, true, 'stream items are objects of the iframe realm')
    assert.equal(result.file, 'hello from the Host')
    assert.equal(result.uploaded, 'true')
    assert.deepEqual(result.refused, { kind: 'remote', code: 'remote-access/forbidden', details: { endpoint: 'terminal/create' } })
    const download = page.waitForEvent('download')
    await frame.evaluate(() => (window as unknown as { save(): void }).save())
    assert.equal(await (await download).failure(), null, 'the browser saves a download through the tunnel')
    assert.equal(await readFile((await (await download).path())!, 'utf8'), 'hello from the Host')

    // The Host goes away and comes back; the page reconnects without reloading the interface.
    access.stop()
    await loader.locator('#bar:not([hidden])').waitFor()
    access = startHost(store, url)
    await loader.locator('#bar').waitFor({ state: 'hidden', timeout: 20_000 })
    const again = await frame.evaluate(() => (window as unknown as { exercise(): Promise<{ file: string }> }).exercise())
    assert.equal(again.file, 'hello from the Host', 'the same iframe works after reconnecting')

    await access.revoke(request.key)
    await loader.locator('.card', { hasText: /移除|removed/ }).waitFor()
    assert.deepEqual(strays, [], 'every request stays below the relay\'s path')
    if (!embedded) {
      // Unless the relay lets it, the portal gets no loader page in its frame.
      const portal = await browser.newPage()
      await portal.goto(`${new URL(url).origin}${PORTAL}#${encodeURIComponent(url)}`)
      await portal.waitForSelector('body[data-framed]')
      assert.equal(await portal.evaluate(() => Boolean(document.querySelector('iframe')!.contentDocument?.querySelector('main'))), false, 'the loader page refuses to be framed')
    }
    return { pairingCode: request.code }
  } finally {
    access.stop()
    await browser.close()
    close()
  }
}

/** Without DecompressionStream, as before iOS 16.4, the page says the browser is too old and offers no pairing. */
async function checkTooOld(name: keyof typeof engines): Promise<void> {
  const { url, close } = await serve('/', false)
  const launchOptions = name === 'chromium' && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : undefined
  const browser = await engines[name].launch(launchOptions)
  try {
    const page = await browser.newPage()
    await page.addInitScript('delete window.DecompressionStream')
    await page.goto(`${url}#pair`)
    await page.locator('.note', { hasText: /版本过低|too old/ }).waitFor()
    assert.equal(await page.locator('main button, main input').count(), 0, 'nothing to pair with')
  } finally {
    await browser.close()
    close()
  }
}

/** WeChat's page on the platform each engine stands for. */
const WECHAT = {
  chromium: 'Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1.230804.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/122.0.6261.120 Mobile Safari/537.36 XWEB/1220099 MMWEBSDK/20240404 MicroMessenger/8.0.49.2600(0x28003133) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64',
  webkit: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003137) NetType/WIFI Language/zh_CN',
}
const PAIR = /开始配对|Pair/
const COPIED = /已复制|Copied/

/**
 * Inside an app such as WeChat the page sends the user to a browser first,
 * keeping the invite in its address for the app's "open in browser", and
 * pairs here only when asked to.
 */
async function checkInApp(name: keyof typeof engines): Promise<void> {
  const { url, close } = await serve('/', false)
  const store = await HostStore.open(join(await mkdtemp(join(tmpdir(), 'check-web-')), 'state.json'))
  const access = startHost(store, url)
  await until(() => access.status().link.state === 'online' || undefined, 'the Host online')
  const browser = await engines[name].launch()
  try {
    const context = await browser.newContext({ userAgent: WECHAT[name] })
    if (name === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const page = await context.newPage()
    const invite = access.createInvite()
    await page.goto(invite)
    await page.locator('.note', { hasText: /在 App 里打开|inside an app/ }).waitFor()
    assert.equal(page.url(), invite, 'the address keeps the invite for the app\'s "open in browser"')
    assert.equal(await page.locator('.link').textContent(), invite, 'the link can be selected by hand')
    assert.equal(await page.locator('.pointer').count(), 1, 'an arrow points at the app\'s menu')
    assert.equal(await page.getByRole('button', { name: PAIR }).count(), 0, 'no pairing before the user chooses to stay')
    await page.getByRole('button', { name: /复制配对链接|Copy pairing link/ }).click()
    await page.getByRole('button', { name: COPIED }).waitFor()
    if (name === 'chromium') {
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), invite)
      // Without the Clipboard API, as in some apps, the button copies the selected link instead.
      const bare = await context.newPage()
      await bare.addInitScript('delete Navigator.prototype.clipboard')
      await bare.goto(invite)
      await bare.evaluate(() => navigator.clipboard === undefined || Promise.reject(new Error('the Clipboard API is still there')))
      await page.evaluate(() => navigator.clipboard.writeText(''))
      await bare.getByRole('button', { name: /复制配对链接|Copy pairing link/ }).click()
      await bare.getByRole('button', { name: COPIED }).waitFor()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), invite, 'the selected link was copied')
      await bare.close()
    }

    // A link pasted on the relay's own page inside the app goes into the address as well.
    const pasted = await context.newPage()
    await pasted.goto(url)
    await pasted.getByRole('textbox').fill(invite)
    await pasted.getByRole('button', { name: /继续|Continue/ }).click()
    await pasted.locator('.note', { hasText: /在 App 里打开|inside an app/ }).waitFor()
    assert.equal(pasted.url(), invite, 'a pasted invite is in the address for the app\'s "open in browser"')
    await pasted.close()

    await page.getByRole('button', { name: /仍在此处使用|Use it here/ }).click()
    await page.locator('.note', { hasText: /保存在这个 App 里|kept in this app/ }).waitFor()
    assert.equal(page.url(), url, 'the invite leaves the address once the user pairs here')
    await page.getByRole('button', { name: PAIR }).click()
    const request = await until(() => access.status().pending[0], 'the pairing request')
    access.decide(request.key, true)
    await page.waitForURL(`${url}h/${store.identity.hostId}/`)
    await page.frameLocator('iframe').locator('#state', { hasText: 'loaded' }).waitFor()
  } finally {
    access.stop()
    await browser.close()
    close()
  }
}

/**
 * Where remote access cannot work, the page says so before pairing and offers
 * only the link, so the computer never lists a device that cannot connect.
 */
async function checkUnsupported(name: keyof typeof engines, what: string, userAgent: string | undefined, init: string, message: RegExp, quota?: number): Promise<void> {
  const { url, close } = await serve('/', false)
  const store = await HostStore.open(join(await mkdtemp(join(tmpdir(), 'check-web-')), 'state.json'))
  const access = startHost(store, url)
  await until(() => access.status().link.state === 'online' || undefined, 'the Host online')
  const browser = await engines[name].launch()
  try {
    const page = await (await browser.newContext(userAgent === undefined ? {} : { userAgent })).newPage()
    await page.addInitScript(init)
    if (quota !== undefined) await (await page.context().newCDPSession(page)).send('Storage.overrideQuotaForOrigin', { origin: new URL(url).origin, quotaSize: quota })
    const invite = access.createInvite()
    await page.goto(invite)
    await page.locator('.note', { hasText: message }).waitFor()
    assert.equal(await page.locator('.link').textContent(), invite, what)
    assert.equal(await page.locator('main button').count(), 1, `${what}: only the link can be copied`)
    assert.equal(await page.locator('main input').count(), 0, `${what}: nothing to pair with`)
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.deepEqual(access.status().pending, [], `${what}: the computer was never asked`)
  } finally {
    access.stop()
    await browser.close()
    close()
  }
}

const NO_WORKER = 'delete Navigator.prototype.serviceWorker'
// Some browsers cannot keep a CryptoKey in IndexedDB; pairing would fail only after the computer approved.
const NO_KEY_STORE = 'const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (value, key) { if (value?.device) throw new DOMException("cannot clone a CryptoKey", "DataCloneError"); return put.call(this, value, key) }'
const UNSUPPORTED = /此浏览器不支持远程访问|This browser does not support remote access/

for (const name of selected) {
  for (const [path, embedded, ios16] of [['/', false, false], ['/', false, true], ['/eduwork-remote/', false, false], ['/eduwork-remote/', true, false]] as const) {
    console.log(name, path, embedded ? 'embedded' : '', ios16 ? 'iOS 16 built-ins' : '', await check(name, path, embedded, ios16))
  }
  await checkTooOld(name)
  console.log(name, 'before iOS 16.4: told the browser is too old')
  await checkInApp(name)
  console.log(name, 'inside WeChat: sent to a browser first, then paired here when asked')
  await checkUnsupported(name, 'WeChat without Service Workers', WECHAT[name], NO_WORKER, /App 里的网页不支持|inside this app cannot/)
  await checkUnsupported(name, 'a browser without Service Workers', undefined, NO_WORKER, UNSUPPORTED)
  await checkUnsupported(name, 'a browser that cannot keep the device key', undefined, NO_KEY_STORE, UNSUPPORTED)
  // A write can succeed and its transaction still fail to commit, as when storage is full.
  if (name === 'chromium') await checkUnsupported(name, 'a browser out of storage', undefined, '', UNSUPPORTED, 5000)
  console.log(name, 'without what remote access needs: told so before pairing')
}
