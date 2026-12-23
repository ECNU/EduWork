import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { pinnedDshDirectory } from '../../scripts/pinned-dsh-contract.mjs'

const resolveLocked = createRequire(join(pinnedDshDirectory, 'desktop-probe/package.json')).resolve
const dependencies = new Map(['semver'].map(name => [name, pathToFileURL(resolveLocked(name)).href]))
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/portable-installer-feed.mjs') && dependencies.has(specifier)) return next(dependencies.get(specifier), context)
  return next(specifier, context)
} })
const { portableInstallerSource, portableInstallerTarget, downloadPortableInstaller, verifyPortableInstaller, electronInstallerFetch } = await import('../src/portable-installer-feed.mjs')
hook.deregister()

const github = { provider: 'github', repository: 'ECNU/EduWork' }
const staticFeed = { provider: 'static', manifestURL: 'https://updates.example.test/win/stable/latest-windows-amd64.json' }
const options = { platform: 'win32', settings: { portableMigration: true, distribution: 'eduwork' }, effective: github, bundled: github }
const githubSource = portableInstallerSource(options)
const stableURL = new URL(staticFeed.manifestURL)
const staticSource = portableInstallerSource({ ...options, effective: staticFeed, bundled: staticFeed })
const release = 'https://github.com/ECNU/EduWork/releases/download/'
const bytes = Buffer.from('synthetic installer')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const name = version => `EduWork-Setup-${version}-x64.exe`
const staticURL = new URL(name('0.4.15'), stableURL).href
const target = (provider, url) => ({ provider, version: '0.4.15', channel: 'stable', fileName: name('0.4.15'), bytes: bytes.length, sha256, url })
const status = portableMigration => ({ policy: 'stable', latestVersion: '0.4.15', portableMigration })
const fixtureFetch = (routes, seen = []) => async (url, options) => {
  assert.equal(options.redirect, 'manual')
  assert.equal(options.credentials, 'omit')
  seen.push(url.href)
  const body = routes[url.href]
  return body instanceof Response ? body : body === undefined ? new Response(null, { status: 404 }) : new Response(body)
}

test('the opt-in admits only matching trusted Windows portable feeds', () => {
  assert.deepEqual(githubSource, github)
  for (const override of [
    { settings: { distribution: 'eduwork' } }, { settings: { ...options.settings, portableMigration: 'true' } },
    { platform: 'darwin' }, { settings: { ...options.settings, dataLayout: 'installed' } },
    { settings: { ...options.settings, sourceAlpha: true } }, { effective: { provider: 'disabled' } },
    { effective: { ...github, repository: 'other/EduWork' } }, { bundled: undefined },
    { effective: staticFeed }, { bundled: staticFeed },
  ]) assert.equal(portableInstallerSource({ ...options, ...override }), null)
  assert.deepEqual(portableInstallerSource({ ...options, effective: staticFeed, bundled: undefined, publisher: staticFeed }), staticSource)
})

test('GitHub accepts only the selected version and exact asset path', () => {
  const installer = target('github', `${release}v0.4.15/${name('0.4.15')}`)
  assert.deepEqual(portableInstallerTarget(githubSource, status(installer)), installer)
  assert.equal(portableInstallerTarget(githubSource, { ...status(installer), policy: 'development' }).channel, 'stable')
  assert.equal(portableInstallerTarget(githubSource, { ...status(installer), latestVersion: '0.4.16' }), undefined)
  for (const mutation of [{ channel: 'development' }, { bytes: -1 }, { sha256: 'invalid' }, { provider: 'static' },
    { url: installer.url.replace('v0.4.15/', 'v0.4.16/') }, { url: installer.url.replace('ECNU', 'other') },
    { url: installer.url.replace('github.com', 'github.com.evil.test') }, { url: installer.url + '?x=1' }]) {
    assert.equal(portableInstallerTarget(githubSource, status({ ...installer, ...mutation })), undefined)
  }
})

test('a display name override cannot change the installer name used by either portable update path', async () => {
  const product = await readFile(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const start = product.indexOf('  const installerSource =')
  const end = product.indexOf('  softwareUpdates = software', start)
  assert.ok(start > 0 && end > start)
  const settings = { ...options.settings, productName: 'Custom display name', updates: staticFeed, productVersion: '0.4.15' }
  // Execute the desktop wiring with an isolated static feed and no real updater process.
  const { installerSource, software } = await runInNewContext(
    `(async () => { ${product.slice(start, end)}; return { installerSource, software } })()`, {
      process: { env: {}, platform: 'win32' }, settings, packagedProductName: 'EduWork',
      paths: {}, contentUpdates: {}, user: { updates: {} }, priorUpdates: null, trustedUpdates: null,
      updateSourceDefaults: staticFeed, updatesWhenEnabled: updates => updates, saveUpdatePolicy() {},
      portableStartupUpdateConfiguration: args => args.defaults,
      portableInstallerSource: args => portableInstallerSource({ ...args, platform: 'win32' }),
      softwareUpdateControl: ({ start }) => start({}), startPortableUpdates: args => args,
    })
  const installer = target('static', staticURL)
  assert.deepEqual(portableInstallerTarget(installerSource, status(installer)), installer)
  assert.equal(software.productName, 'EduWork')
  assert.equal(settings.productName, 'Custom display name')
})

test('static installer targets remain inside the winning channel directory', () => {
  const installer = target('static', staticURL)
  assert.deepEqual(portableInstallerTarget(staticSource, status(installer)), installer)
  assert.equal(portableInstallerTarget(staticSource, status({ ...installer, bytes: 2 ** 31 })).bytes, 2 ** 31)
  assert.equal(portableInstallerTarget(staticSource, status({ ...installer, bytes: 2 ** 31 + 1 })), undefined)
  assert.equal(portableInstallerTarget(staticSource, status(undefined)), undefined)
  for (const url of [staticURL.replace('/stable/', '/development/'), staticURL.replace('/stable/', '/stable/child/'),
    staticURL.replace(stableURL.hostname, 'untrusted.example.test')]) {
    assert.equal(portableInstallerTarget(staticSource, status({ ...installer, url })), undefined)
  }
})

test('download verifies byte count and digest before renaming, and cleans its own failures', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-download-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const installer = target('static', staticURL)
  for (const body of [bytes.subarray(0, 3), Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1), Response.redirect('https://other.example.test/download')]) {
    await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fixtureFetch({ [installer.url]: body }) }))
    assert.deepEqual(await readdir(cache), [])
  }
  await assert.rejects(downloadPortableInstaller({ installer, cache, signal: AbortSignal.abort(), fetch: fixtureFetch({ [installer.url]: bytes }) }))
  assert.deepEqual(await readdir(cache), [])
  const path = await downloadPortableInstaller({ installer, cache, fetch: fixtureFetch({ [installer.url]: bytes }) })
  assert.deepEqual(await readFile(path), bytes)
  await verifyPortableInstaller(path, installer)
  await assert.rejects(verifyPortableInstaller(path, { ...installer, sha256: '0'.repeat(64) }), /校验失败/)
  assert.match((await readdir(cache))[0], new RegExp(`^installer-${process.pid}-[a-zA-Z0-9]{6}$`))
})

test('streams the first chunk, throttled bytes and final count before verification', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-progress-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const chunks = [1024, 64 * 1024, 64 * 1024, 512].map(length => Buffer.alloc(length, 42))
  const data = Buffer.concat(chunks)
  const installer = { ...target('static', staticURL), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  const reports = []
  const fetch = async () => new Response(new ReadableStream({ start(stream) {
    for (const chunk of chunks) stream.enqueue(chunk)
    stream.close()
  } }))
  const path = await downloadPortableInstaller({ installer, cache, fetch, onProgress: progress => reports.push(progress) })
  assert.deepEqual(await readFile(path), data)
  assert.deepEqual(reports, [
    ['downloading', 1024], ['downloading', 129 * 1024], ['downloading', data.length], ['verifying', data.length],
  ].map(([stage, downloadedBytes]) => ({ stage, downloadedBytes, totalBytes: data.length })))
})

test('aborting an active stream removes the partial file and skips verification', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-abort-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const installer = target('static', staticURL)
  const abort = new AbortController()
  const reports = []
  let cancelled = false
  const body = new ReadableStream({ start: stream => stream.enqueue(bytes.subarray(0, 3)), cancel() { cancelled = true } })
  await assert.rejects(downloadPortableInstaller({ installer, cache, signal: abort.signal, fetch: async () => new Response(body), onProgress: progress => {
    reports.push(progress)
    abort.abort()
  } }), { name: 'AbortError' })
  assert.deepEqual(reports, [{ stage: 'downloading', downloadedBytes: 3, totalBytes: bytes.length }])
  assert.equal(cancelled, true)
  assert.deepEqual(await readdir(cache), [])
})

test('steady slow download refreshes idle timeout while stalled or over-cap streams fail with Chinese timeout message', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-timeout-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const chunks = [bytes.subarray(0, 6), bytes.subarray(6, 12), bytes.subarray(12)]
  const installer = target('static', staticURL)

  // Steady trickle: total > idleTimeoutMs (60ms), each gap (25ms) < idleTimeoutMs -> succeeds
  const slowFetch = async () => new Response(new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        await new Promise(r => setTimeout(r, 25))
        controller.enqueue(chunk)
      }
      controller.close()
    },
  }))
  const saved = await downloadPortableInstaller({ installer, cache, fetch: slowFetch, idleTimeoutMs: 65, maxTimeoutMs: 1000 })
  assert.deepEqual(await readFile(saved), bytes)
  await rm(cache, { recursive: true, force: true })

  // Stalled stream: sends one chunk then hangs -> triggers idle timeout with clear Chinese message
  let stalledCancelled = false
  const stalledFetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes.subarray(0, 4)) },
    cancel() { stalledCancelled = true },
  }))
  await assert.rejects(
    downloadPortableInstaller({ installer, cache, fetch: stalledFetch, idleTimeoutMs: 50, maxTimeoutMs: 1000 }),
    /安装器下载超时/,
  )
  assert.equal(stalledCancelled, true)
  assert.deepEqual(await readdir(cache), [])

  // Exceeding maxTimeoutMs even while trickling -> triggers total timeout with clear Chinese message
  let capCancelled = false
  const overCapFetch = async () => new Response(new ReadableStream({
    start(controller) {
      this._timer = setInterval(() => { try { controller.enqueue(Buffer.from('a')) } catch {} }, 20)
    },
    cancel() { clearInterval(this._timer); capCancelled = true },
  }))
  await assert.rejects(
    downloadPortableInstaller({ installer: { ...installer, bytes: 1024 }, cache, fetch: overCapFetch, idleTimeoutMs: 500, maxTimeoutMs: 70 }),
    /安装器下载超时/,
  )
  assert.equal(capCancelled, true)
  assert.deepEqual(await readdir(cache), [])
})

test('electronInstallerFetch honors net.request manual redirects, allowlist, and abort', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-net-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const initialURL = `${release}v0.4.15/${name('0.4.15')}`
  const cdnURL = `https://objects.githubusercontent.com/assets/${name('0.4.15')}`
  const installer = target('github', initialURL)
  const seenOptions = []
  let abortedCount = 0

  const fakeNet = routes => ({
    request(reqOptions) {
      const headers = {}
      const req = new EventEmitter()
      req.setHeader = (k, v) => { headers[k.toLowerCase()] = v }
      req.abort = () => { abortedCount++; req.aborted = true }
      req.end = () => {
        seenOptions.push({ ...reqOptions, headers })
        queueMicrotask(() => {
          if (req.aborted) return
          const handler = routes[reqOptions.url]
          if (!handler) {
            const res = new EventEmitter()
            res.statusCode = 404
            res.headers = {}
            req.emit('response', res)
            res.emit('end')
            return
          }
          handler(req)
        })
      }
      return req
    },
  })

  // 1. Valid 302 redirect to trusted GitHub asset host succeeds, ignores non-ByteString response headers,
  //    passes isolated in-memory partition and cache: 'no-store' to net.request, and exercises backpressure
  let paused = 0, resumed = 0
  const fetchOk = electronInstallerFetch(fakeNet({
    [initialURL]: req => req.emit('redirect', 302, 'GET', cdnURL, {}),
    [cdnURL]: req => {
      const chunks = [bytes.subarray(0, 6), bytes.subarray(6, 12), bytes.subarray(12)]
      let i = 0
      const res = new Readable({
        highWaterMark: 4,
        read() {
          if (i < chunks.length) this.push(chunks[i++])
          else this.push(null)
        },
      })
      const origPause = res.pause.bind(res)
      const origResume = res.resume.bind(res)
      res.pause = () => { paused++; return origPause() }
      res.resume = () => { resumed++; return origResume() }
      res.statusCode = 200
      res.headers = { 'content-length': String(bytes.length), 'x-non-latin1': '中文响应头-€' }
      req.emit('response', res)
    },
  }))
  const outPath = await downloadPortableInstaller({ installer, cache, fetch: fetchOk })
  assert.deepEqual(await readFile(outPath), bytes)
  assert.equal(seenOptions.length, 2)
  assert.equal(seenOptions[0].redirect, 'manual')
  assert.equal(seenOptions[0].credentials, 'omit')
  assert.equal(seenOptions[0].cache, 'no-store')
  assert.equal(seenOptions[0].partition, 'eduwork-portable-installer-download')
  assert.equal(seenOptions[0].partition.startsWith('persist:'), false)
  assert.equal(seenOptions[0].headers['cache-control'], 'no-store')
  assert.equal(abortedCount, 1) // redirect hop aborted before following via allowlist
  assert.ok(paused > 0, 'expected ReadableStream backpressure to pause source response')
  assert.ok(resumed > 0, 'expected ReadableStream pull() to resume source response')

  // 2. Untrusted redirect host is rejected before second request
  await rm(cache, { recursive: true, force: true })
  const fetchBadRedirect = electronInstallerFetch(fakeNet({
    [initialURL]: req => req.emit('redirect', 302, 'GET', 'https://evil.example.test/file.exe', {}),
  }))
  await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fetchBadRedirect }), /不受信任/)
  assert.deepEqual(await readdir(cache), [])

  // 3. External AbortSignal aborts net.request cleanly with AbortError
  const abort = new AbortController()
  const fetchAbort = electronInstallerFetch(fakeNet({
    [initialURL]: req => {
      const res = new EventEmitter()
      res.statusCode = 200
      res.headers = {}
      req.emit('response', res)
      res.emit('data', bytes.subarray(0, 3))
    },
  }))
  await assert.rejects(
    downloadPortableInstaller({ installer, cache, signal: abort.signal, fetch: fetchAbort, onProgress: () => abort.abort() }),
    { name: 'AbortError' },
  )
  assert.deepEqual(await readdir(cache), [])

  // 4. Synchronous throw in request.end() rejects and removes the AbortSignal listener
  const trackedAbort = new AbortController()
  let activeListeners = 0
  const trackedSignal = {
    get aborted() { return trackedAbort.signal.aborted },
    get reason() { return trackedAbort.signal.reason },
    addEventListener(type, fn, opts) { activeListeners++; trackedAbort.signal.addEventListener(type, fn, opts) },
    removeEventListener(type, fn) { activeListeners--; trackedAbort.signal.removeEventListener(type, fn) },
  }
  const fetchSyncEndThrow = electronInstallerFetch({
    request() {
      const req = new EventEmitter()
      req.abort = () => {}
      req.end = () => { throw Error('sync end failure') }
      return req
    },
  })
  await assert.rejects(fetchSyncEndThrow(new URL(initialURL), { signal: trackedSignal }), /sync end failure/)
  assert.equal(activeListeners, 0)

  // 5. Response header read failure rejects promise cleanly and aborts request (never uncaught)
  let initFailAborted = false
  const fetchInitFail = electronInstallerFetch({
    request() {
      const req = new EventEmitter()
      req.abort = () => { initFailAborted = true }
      req.end = () => queueMicrotask(() => {
        const badRes = new EventEmitter()
        badRes.statusCode = 200
        Object.defineProperty(badRes, 'headers', { get() { throw TypeError('bad headers getter') } })
        req.emit('response', badRes)
      })
      return req
    },
  })
  await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fetchInitFail }), /bad headers getter/)
  assert.equal(initFailAborted, true)
  assert.deepEqual(await readdir(cache), [])

  // 6. Request-side error emitted after response starts still aborts the stream and cleans cache
  const fetchMidReqErr = electronInstallerFetch(fakeNet({
    [initialURL]: req => {
      const res = new EventEmitter()
      res.statusCode = 200
      res.headers = {}
      req.emit('response', res)
      res.emit('data', bytes.subarray(0, 3))
      queueMicrotask(() => req.emit('error', Error('mid-stream net error')))
    },
  }))
  await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fetchMidReqErr }), /mid-stream net error/)
  assert.deepEqual(await readdir(cache), [])

  // 7. Waiting for response headers respects idleTimeoutMs, and non-200 cancels/aborts request
  let hungHeaderAborted = false
  const fetchHungHeader = electronInstallerFetch({
    request() {
      const req = new EventEmitter()
      req.abort = () => { hungHeaderAborted = true }
      req.end = () => {}
      return req
    },
  })
  await assert.rejects(
    downloadPortableInstaller({ installer, cache, fetch: fetchHungHeader, idleTimeoutMs: 40, maxTimeoutMs: 1000 }),
    /安装器下载超时/,
  )
  assert.equal(hungHeaderAborted, true)
  assert.deepEqual(await readdir(cache), [])

  let notFoundAborted = false
  const fetch404 = electronInstallerFetch({
    request() {
      const req = new EventEmitter()
      req.abort = () => { notFoundAborted = true }
      req.end = () => queueMicrotask(() => {
        const res = new EventEmitter()
        res.statusCode = 404
        res.headers = {}
        req.emit('response', res)
      })
      return req
    },
  })
  await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fetch404 }), /安装器未找到/)
  assert.equal(notFoundAborted, true)
  assert.deepEqual(await readdir(cache), [])

  // 8. Aborting during verifying callback stops commit and cleans cache; checksum error is not masked as timeout
  const verifyAbort = new AbortController()
  await assert.rejects(
    downloadPortableInstaller({
      installer, cache, signal: verifyAbort.signal,
      fetch: fixtureFetch({ [installer.url]: bytes }),
      onProgress: p => { if (p.stage === 'verifying') verifyAbort.abort() },
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(await readdir(cache), [])

  await assert.rejects(
    downloadPortableInstaller({
      installer: { ...installer, sha256: '0'.repeat(64) }, cache,
      fetch: fixtureFetch({ [installer.url]: bytes }),
      idleTimeoutMs: 50, maxTimeoutMs: 500,
    }),
    /安装器校验失败/,
  )
  assert.deepEqual(await readdir(cache), [])
})
