// The background browser that renders diagrams, launched headless with the
// pinned draw.io of this package, served offline: every other request fails.
// One page renders one job at a time; the browser closes once idle for a while.
import { readFile } from 'node:fs/promises'
import { extname, join, relative, resolve, isAbsolute } from 'node:path'

const ORIGIN = 'https://diagram.invalid'
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
}

/**
 * @param drawio - the draw.io web app directory.
 * @param host - the renderer page directory (src/host).
 * @param executablePath - the Chromium to launch; when absent, an installed
 *   Chrome or Edge, else Playwright's own.
 * @param load - imports playwright-core.
 */
export function createRenderer({ drawio, host, executablePath, idleMs = 120_000, load = () => import('playwright-core') }) {
  let opening, idle
  let queue = Promise.resolve()
  const file = pathname => {
    const [root, rest] = pathname.startsWith('/__host/') ? [host, pathname.slice('/__host/'.length)] : [drawio, pathname.slice(1)]
    const path = resolve(root, decodeURIComponent(rest))
    const inside = relative(root, path)
    return inside && !inside.startsWith('..') && !isAbsolute(inside) ? path : undefined
  }
  const serve = async route => {
    const url = new URL(route.request().url())
    const path = url.origin === ORIGIN ? file(url.pathname) : undefined
    const body = path && await readFile(path).catch(() => undefined)
    if (body === undefined) return route.abort('blockedbyclient')
    return route.fulfill({ status: 200, contentType: TYPES[extname(path)] ?? 'application/octet-stream', body })
  }
  const launch = async () => {
    const { chromium } = await load()
    const failures = []
    for (const choice of executablePath ? [{ executablePath }] : [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {
      try { return await chromium.launch({ ...choice, headless: true }) } catch (error) { failures.push(error.message.split('\n')[0]) }
    }
    throw new Error(`启动不了用来画图的浏览器：${failures.join('；')}`)
  }
  // A browser being opened, or open: ready once its page has loaded draw.io. Closing ends the browser as soon as it
  // is launched, so a call stopped while it opens leaves none starting, however its page hangs.
  const start = () => {
    const current = {}
    current.ready = (async () => {
      const browser = current.browser = await launch()
      // A browser that went away, closed or crashed, opens anew for the next job.
      browser.on('disconnected', () => { if (opening === current) opening = undefined })
      try {
        if (opening !== current) throw new Error('画图用的浏览器在启动时被关闭')
        const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
        await context.route('**/*', serve)
        const page = await context.newPage()
        await page.goto(`${ORIGIN}/__host/host.html`)
        await page.evaluate(() => window.diagram.ready)
        return { browser, context, page }
      } catch (error) {
        await browser.close().catch(() => {})
        throw error
      }
    })()
    return current
  }
  const close = async () => {
    clearTimeout(idle)
    const current = opening
    opening = undefined
    await current?.browser?.close().catch(() => {})
    await current?.ready.then(({ browser }) => browser.close(), () => {})
  }
  // Jobs run one after another on the one page. A call stopped while it waits gives up its turn; one stopped
  // while its browser opens or its job runs closes the browser, so a page that hangs cannot hold the queue and
  // no late reply is used.
  const exclusive = (work, signal) => {
    const run = queue.then(async () => {
      signal?.throwIfAborted()
      clearTimeout(idle)
      const stop = () => void close()
      signal?.addEventListener('abort', stop)
      try {
        const current = opening ??= start()
        return await work(await current.ready.catch(error => { if (opening === current) opening = undefined; throw error }))
      } catch (error) { signal?.throwIfAborted(); throw error } finally {
        signal?.removeEventListener('abort', stop)
        idle = setTimeout(() => void close(), idleMs).unref()
      }
    })
    queue = run.catch(() => {})
    if (!signal) return run
    return Promise.race([run, new Promise((_, reject) => signal.aborted ? reject(signal.reason) : signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
  }
  // A browser that failed, as when it crashed or exited, is not used again.
  const guarded = async work => { try { return await work() } catch (error) { await close(); throw error } }
  return {
    /** Render one job in draw.io (host/host.js); rejects with the problems the file has. */
    render: (job, signal) => exclusive(async ({ page }) => {
      signal?.throwIfAborted()
      const result = await guarded(() => page.evaluate(job => window.diagram.render(job), job))
      if (result.broken) await close()
      if (result.error) throw new Error(result.error)
      return result
    }, signal),
    /** A PDF of an exported SVG, its fonts embedded, one page the size of the figure. */
    pdf: (svg, width, height, signal) => exclusive(({ context }) => {
      signal?.throwIfAborted()
      return guarded(async () => {
        const page = await context.newPage()
        try {
          await page.setContent(`<!doctype html><style>@page { margin: 0 } html, body { margin: 0 } svg { display: block }</style>${svg}`)
          return await page.pdf({ width: `${width}px`, height: `${height}px`, printBackground: true, pageRanges: '1' })
        } finally { await page.close() }
      })
    }, signal),
    close,
  }
}
