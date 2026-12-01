// Hidden Electron + loopback HTTP/HTTPS. Only synthetic PDF bytes and keys.
// Supply a disposable localhost certificate/key; never install it as trusted.
import { app, BrowserWindow, webContents } from 'electron'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createEmbeddedViews } from '../src/embedded-views.mjs'
const output = process.env.EDUWORK_TEST_OUTPUT
if (!output || !process.env.EDUWORK_TEST_TLS_CERT || !process.env.EDUWORK_TEST_TLS_KEY) throw Error('Set isolated output and disposable TLS certificate/key paths')
app.setPath('userData', join(output, 'browser-data'))
const signature = 'OSS synthetic-id:' + 'a'.repeat(27) + '='
const signatureV4 = 'OSS4-HMAC-SHA256 Credential=synthetic/20261201/test-region/oss/aliyun_v4_request,Signature=' + 'b'.repeat(64)
const bytes = '%PDF-1.0\nsynthetic upload fixture\n%%EOF'
const seen = [], checks = [], servers = []
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async callback => { for (let i = 0; i < 200; i++) { const value = await callback(); if (value) return value; await pause(30) }; throw Error('Timed out') }
let window, manager, origin, redirectOrigin
const listen = async server => { servers.push(server); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server.address().port }
const receive = (request, response) => {
  // Cross-origin redirects use an opaque Origin. The loopback fixture accepts
  // it so the assertion can inspect Chromium's redirected request on the wire.
  response.setHeader('Access-Control-Allow-Origin', request.headers.origin === 'null' ? 'null' : origin)
  response.setHeader('Access-Control-Allow-Credentials', 'true')
  response.setHeader('Access-Control-Allow-Methods', 'PUT, POST, GET, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,x-oss-security-token,x-csrf-token')
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return }
  const chunks = []; request.on('data', chunk => chunks.push(chunk)); request.on('end', () => {
    const row = { path: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') }; seen.push(row)
    if (request.url === '/redirect') { response.writeHead(307, { Location: redirectOrigin + '/redirected' }); response.end(); return }
    const authorized = [signature, signatureV4].includes(request.headers.authorization) && request.headers['x-oss-security-token'] === 'synthetic-sts'
    response.writeHead(authorized ? 200 : 403, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ accepted: authorized }))
  })
}
async function main() { try {
  await mkdir(output, { recursive: true }); await app.whenReady()
  const cert = await readFile(process.env.EDUWORK_TEST_TLS_CERT), key = await readFile(process.env.EDUWORK_TEST_TLS_KEY)
  const fingerprint = new X509Certificate(cert).fingerprint256
  const page = httpServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(`<html><body>synthetic upload studio<script>window.Application={close(){}};HostBridge.postMessage({protocol:'synthetic.v1',type:'ready',target:'translate',userid:'user'})</script></body></html>`)
  })
  origin = 'http://127.0.0.1:' + await listen(page)
  redirectOrigin = 'https://127.0.0.1:' + await listen(httpsServer({ key, cert }, receive))
  const storageOrigin = 'https://127.0.0.1:' + await listen(httpsServer({ key, cert }, receive))
  const insecureStorage = 'http://127.0.0.1:' + await listen(httpServer(receive))
  window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  await window.loadURL('data:text/html,synthetic host')
  manager = createEmbeddedViews({ getWindow: () => window, openExternal: () => { throw Error('Unexpected external opening') } })
  const { handle } = await manager.handle({ action: 'open', application: { entryURL: origin + '/apps/#/translate', consumePath: '/consume', bridgeName: 'HostBridge', controllerName: 'Application', protocol: 'synthetic.v1', target: 'translate', accountID: 'synthetic', subject: 'user', allowInsecureDevelopment: true } })
  await until(async () => (await manager.handle({ action: 'events', handle })).ready)
  const guest = webContents.getAllWebContents().find(item => item.getURL() === origin + '/apps/#/translate')
  guest.session.setCertificateVerifyProc(({ hostname, certificate }, callback) => {
    let trusted = false
    try { trusted = hostname === '127.0.0.1' && new X509Certificate(certificate.data).fingerprint256 === fingerprint } catch {}
    callback(trusted ? 0 : -3)
  })
  await guest.session.cookies.set({ url: storageOrigin, name: 'application-session', value: 'synthetic-cookie', secure: true, sameSite: 'no_restriction' })
  const upload = (url, authorization, method = 'PUT') => guest.executeJavaScript(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},credentials:'include',headers:${JSON.stringify({ Authorization: authorization, 'x-oss-security-token': 'synthetic-sts', 'X-CSRF-Token': 'synthetic-csrf', 'Content-Type': 'application/pdf' })},body:${JSON.stringify(bytes)}}).then(async response=>({status:response.status,body:await response.json()}))`)
  for (const [auth, method] of [[signature, 'PUT'], [signature, 'POST'], [signatureV4, 'PUT']]) {
    assert.equal((await upload(storageOrigin + '/upload', auth, method)).status, 200)
    const row = seen.at(-1); assert.equal(row.headers.authorization, auth); assert.equal(row.headers['x-oss-security-token'], 'synthetic-sts')
    assert.equal(row.headers.cookie, undefined); assert.equal(row.headers['x-csrf-token'], undefined); assert.equal(row.body, bytes)
    checks.push(`${auth.startsWith('OSS ')?'V1':'V4'} ${method} arrives with signature and unchanged PDF bytes, without login headers`)
  }
  for (const auth of ['Bearer synthetic-login', 'Basic c3ludGhldGlj', 'OSS invalid']) {
    assert.equal((await upload(storageOrigin + '/rejected', auth)).status, 403); assert.equal(seen.at(-1).headers.authorization, undefined)
  }
  checks.push('cross-origin bearer, basic and malformed signatures remain blocked')
  assert.equal((await upload(insecureStorage + '/insecure', signature)).status, 403); assert.equal(seen.at(-1).headers.authorization, undefined)
  checks.push('object-store signature is not sent over HTTP')
  assert.equal((await upload(storageOrigin + '/redirect', signature)).status, 403)
  assert.equal(seen.at(-1).path, '/redirected'); assert.equal(seen.at(-1).headers.authorization, undefined)
  checks.push('Chromium drops Authorization on a cross-origin 307 redirect')
  await writeFile(join(output, 'result.json'), JSON.stringify({ ok: true, synthetic: true, externalRequests: 0, electron: process.versions.electron, checks }, null, 2))
} catch (error) { await mkdir(output, { recursive: true }); await writeFile(join(output, 'result.json'), JSON.stringify({ ok: false, checks, error: String(error), stack: error.stack }, null, 2)); process.exitCode = 1 }
finally { await manager?.close(); window?.destroy(); for (const server of servers) server.close(); app.exit(process.exitCode ?? 0) } }
void main()
