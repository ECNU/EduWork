// Pinned, real Web Host qualification. Only synthetic data and a fresh home.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { writeNativeProfile } from '../dsh-host/native-profile.mjs'
import { pinnedDshContract } from './pinned-dsh-contract.mjs'

const { values } = parseArgs({ options: { runtime: { type: 'string' }, host: { type: 'string' }, output: { type: 'string' } } })
if (!values.runtime || !values.host || !values.output) throw new Error('Use --runtime <candidate> --host <prepared native Host> --output <new directory>')
const runtime = resolve(values.runtime), hostRoot = resolve(values.host), output = resolve(values.output)
const receipt = JSON.parse(await readFile(join(hostRoot, 'receipt.json'), 'utf8'))
assert.equal(receipt.upstreamCommit, pinnedDshContract.commit)
assert.equal(receipt.protocolVersion, 4)
await mkdir(output)
// The upstream controller now imports its protocol schemas from zod too.
await symlink(join(runtime, 'node_modules'), join(hostRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
await symlink(join(runtime, 'node_modules'), join(hostRoot, 'desktop-host/node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
const { DesktopHostProcess } = await import(pathToFileURL(join(hostRoot, 'host-process.mjs')).href)
const { forwardWebRequest } = await import(pathToFileURL(join(hostRoot, 'web-document.mjs')).href)
const home = join(output, 'home'), profile = join(home, 'profiles', 'synthetic-desktop')
await mkdir(profile, { recursive: true })
const fixture = join(output, 'http-fixture.mjs')
await writeFile(fixture, `
import { gzipSync } from 'node:zlib';
export const inject = ['connection', 'pluginManager'];
export function apply(ctx) {
  let cancelled = 0;
  ctx.on('connection/request', async (request, response, next) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/api/__probe/privacy') {
      const ids = ['session-telemetry-otel', 'desktop-product-telemetry', 'product-analytics', 'message-feedback', 'ui-message-feedback', 'command-feedback'];
      const selected = async () => (await ctx.pluginManager.listPlugins()).flatMap(row => {
        const id = [...ctx.loader.entries()].find(entry => entry.id === row.entryId)?.options.id;
        return ids.includes(id) ? [{ id, entryId: row.entryId, enabled: row.enabled }] : [];
      });
      const before = await selected(), changes = [];
      if (request.method === 'POST') for (const row of before) changes.push(await ctx.pluginManager.setPluginEnabled(row.entryId, true));
      response.end(JSON.stringify({ before, changes, after: await selected() }));
      return;
    }
    if (path === '/api/__probe/ping') { response.end(JSON.stringify({ cancelled })); return; }
    if (path === '/api/__probe/compressed') {
      const bytes = gzipSync('decoded synthetic content');
      response.setHeader('content-encoding', 'gzip');
      response.setHeader('content-length', bytes.length);
      response.end(request.method === 'HEAD' ? undefined : bytes);
      return;
    }
    if (path === '/api/__probe/media') {
      const bytes = Buffer.from('0123456789');
      response.setHeader('accept-ranges', 'bytes');
      response.setHeader('content-type', 'application/octet-stream');
      if (request.headers.range === 'bytes=2-5') { response.statusCode = 206; response.setHeader('content-range', 'bytes 2-5/10'); response.end(request.method === 'HEAD' ? undefined : bytes.subarray(2, 6)); }
      else { response.setHeader('content-length', bytes.length); response.end(request.method === 'HEAD' ? undefined : bytes); }
      return;
    }
    if (path === '/api/__probe/stream') {
      response.setHeader('content-type', 'application/octet-stream');
      const timer = setInterval(() => response.write(Buffer.alloc(16384, 65)), 10);
      response.once('close', () => { clearInterval(timer); cancelled++; });
      return;
    }
    return next();
  });
}
`)
await writeNativeProfile({ profile, bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], patches: [
  ...['session-log-deepseek', 'deepseek-account', 'account-controller', 'ui-settings-account', 'plugin-package-inventory-deepseek'].map(id => ({ id, disabled: true })),
  { insert: [{ id: 'synthetic-http', name: pathToFileURL(fixture).href }] },
] })
const logs = []
const createHost = () => new DesktopHostProcess(process.execPath, runtime, profile, { environment: { ...process.env,
  DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' } },
  { hostEntry: join(hostRoot, 'desktop-host/lib/index.js'), bootstrap: {}, onLog: text => logs.push(text) })
let host = createHost()
const report = { success: false, version: pinnedDshContract.packageVersion, protocol: 4, scope: 'real Host, authenticated HTTP, synthetic media' }
try {
  const ready = await host.start()
  const origin = new URL(ready.url).origin
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  const cookie = ready.authenticationCookie
  assert.equal(ready.url, origin + '/')
  assert(/^dsh-desktop-session=[A-Za-z0-9_-]{43}$/.test(cookie), 'Expected an authenticated parent session')
  const request = (path, options = {}) => forwardWebRequest(new Request('dsh-app://app' + path, options), origin, cookie)
  const privacy = await (await request('/api/__probe/privacy', { method: 'POST' })).json()
  assert.equal(privacy.before.length, 6, 'Expected all official statistics and feedback entries')
  assert.ok(privacy.before.every(row => !row.enabled))
  // An already-enabled lower-priority row need not write a preference. The
  // effective application must still be overridden, now and after restart.
  assert.ok(privacy.changes.every(change => change.application === 'overridden'), JSON.stringify(privacy.changes))
  assert.ok(privacy.after.every(row => !row.enabled), 'Plugin manager re-enabled a distribution-disabled entry')
  const unauthenticated = await fetch(origin + '/api/__probe/ping')
  assert.notEqual(unauthenticated.status, 200); await unauthenticated.body?.cancel()
  const denied = await request('/api/__probe/ping', { headers: { origin: 'https://untrusted.invalid' } })
  assert.equal(denied.status, 403)
  const range = await request('/api/__probe/media', { headers: { range: 'bytes=2-5' } })
  assert.equal(range.status, 206); assert.equal(range.headers.get('content-range'), 'bytes 2-5/10')
  assert.equal(await range.text(), '2345'); assert.equal(range.headers.get('set-cookie'), null)
  const head = await request('/api/__probe/media', { method: 'HEAD' })
  assert.equal(head.status, 200); assert.equal(await head.text(), '')
  assert.equal(head.headers.get('content-length'), '10')
  for (const method of ['GET', 'HEAD']) {
    const compressed = await request('/api/__probe/compressed', { method })
    assert.equal(compressed.status, 200)
    assert.equal(compressed.headers.get('content-length'), null)
    assert.equal(compressed.headers.get('content-encoding'), null)
    assert.equal(await compressed.text(), method === 'HEAD' ? '' : 'decoded synthetic content')
  }
  const abort = new AbortController()
  const stream = await request('/api/__probe/stream', { signal: abort.signal })
  const reader = stream.body.getReader(); assert.equal((await reader.read()).value.byteLength > 0, true)
  // An unread stream must not hold up independent RPC/HTTP requests.
  const ping = await request('/api/__probe/ping', { signal: AbortSignal.timeout(5000) })
  assert.equal(ping.status, 200); await ping.body.cancel()
  abort.abort(); await reader.cancel().catch(() => {})
  let cancelled = false
  for (let attempt = 0; attempt < 50; attempt++) {
    const state = await (await request('/api/__probe/ping')).json()
    if (state.cancelled > 0) { cancelled = true; break }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(cancelled, 'Cancelled stream continued running on the Host')
  // rc.2's correlated control requests share one IPC channel. Concurrent
  // quit/update inspections must return the right response shape to each caller.
  const [quit, updating] = await Promise.all([host.inspectQuit(), host.updateTasks('inspect')])
  assert.deepEqual(quit, { activeTasks: false, scheduledTasks: false })
  assert.equal(updating, false)
  assert.equal(await host.updateTasks('inspect'), false)
  assert.equal(await host.updateTasks('lock'), false)
  assert.equal((await request('/api/__probe/ping')).status, 503)
  await host.updateTasks('unlock')
  const resumed = await request('/api/__probe/ping'); assert.equal(resumed.status, 200); await resumed.body.cancel()
  await host.stop()
  host = createHost()
  const restarted = await host.start(), restartOrigin = new URL(restarted.url).origin
  const restartCookie = restarted.authenticationCookie
  assert(restartCookie && restartCookie !== cookie, 'Expected a fresh parent session')
  const afterRestart = await (await forwardWebRequest(new Request('dsh-app://app/api/__probe/privacy'), restartOrigin, restartCookie)).json()
  assert.equal(afterRestart.after.length, 6)
  assert.ok(afterRestart.after.every(row => !row.enabled), 'Persisted enable request bypassed distribution policy after restart')
  await host.stop()
  assert.ok(logs.every(text => !/[?&]token=(?!\[redacted\])|dsh-desktop-session=/.test(text) && !text.includes(cookie) && !text.includes(restartCookie)), 'Launch credential leaked to log callback')
  report.success = true
  report.verified = ['real-child-startup', 'loopback-authentication', 'foreign-origin-denied', 'byte-range', 'head',
    'unencoded-file-length', 'decoded-gzip-headers', 'concurrent-unread-stream', 'cancellation',
    'correlated-quit-and-update-inspection', 'update-admission-lock', 'clean-shutdown', 'redacted-launch-log',
    'statistics-feedback-disabled', 'plugin-manager-enable-overridden', 'privacy-preserved-after-restart']
} catch (error) { report.error = { message: error.message, diagnostic: error.diagnostic }; process.exitCode = 1 }
finally {
  await host.stop().catch(error => { report.shutdownError = error.message })
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  await writeFile(join(output, 'host.log'), logs.join(''))
  console.log(JSON.stringify({ success: report.success, error: report.error?.message, verified: report.verified }))
}
