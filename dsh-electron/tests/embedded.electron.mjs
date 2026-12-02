// Synthetic native integration. Hidden windows only; no desktop automation.
import { app, BrowserWindow, webContents } from 'electron'
import { createServer } from 'node:http'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createEmbeddedViews } from '../src/embedded-views.mjs'
const output = process.env.EDUWORK_TEST_OUTPUT
if (!output) throw Error('Set an isolated EDUWORK_TEST_OUTPUT')
app.setPath('userData', join(output, 'browser-data'))
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async callback => { for (let i = 0; i < 200; i++) { const value = await callback(); if (value) return value; await pause(30) }; throw Error('Timed out') }
const seen = [], checks = []
let window, manager, server
try {
  await mkdir(output, { recursive: true }); await app.whenReady()
  server = createServer((request, response) => {
    if (request.url === '/file') { response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="synthetic.txt"' }); response.end('synthetic attachment'); return }
    if (request.method === 'POST' && request.url === '/consume') {
      request.resume()
      response.writeHead(303, { 'Set-Cookie': 'synthetic-ready=1; Path=/; HttpOnly; SameSite=Lax', Location: '/apps/#/translate' }); response.end(); return
    }
    const ready = /synthetic-ready=1/u.test(request.headers.cookie ?? '')
    response.setHeader('Content-Type', 'text/html')
    response.end(`<html><body>synthetic workbench<script>
      window.ticketLength=${ready ? 43 : 'undefined'};
      window.Application={acceptTicket(ticket){const form=document.createElement('form');form.method='POST';form.action='/consume';const input=document.createElement('input');input.name='ticket';input.value=ticket;form.append(input);document.body.append(form);form.submit()},authorizationFailed(message){window.failure=message},close(){HostBridge.postMessage({protocol:'synthetic.v1',type:'close',target:'translate',revoked:true})}};
      HostBridge.postMessage(${ready ? "{protocol:'synthetic.v1',type:'ready',target:'translate',userid:'user'}" : "{protocol:'synthetic.v1',type:'authorization-required',target:'translate',challenge:'" + 'c'.repeat(64) + "'}"});
    </script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  window = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  await window.loadURL('data:text/html,<h1>synthetic host</h1>')
  manager = createEmbeddedViews({ getWindow: () => window, openExternal: url => seen.push(url) })
  const result = await manager.handle({ action: 'open', application: { entryURL: origin + '/apps/#/translate', consumePath: '/consume', bridgeName: 'HostBridge', controllerName: 'Application', protocol: 'synthetic.v1', target: 'translate', accountID: 'account', subject: 'user', allowInsecureDevelopment: true } })
  const handle = result.handle
  const event = await until(async () => (await manager.handle({ action: 'events', handle })).events?.find(row => row.type === 'authorization-required'))
  assert.equal(event.challenge, 'c'.repeat(64)); checks.push('first handshake message is captured before navigation')
  const guest = webContents.getAllWebContents().find(contents => contents.getURL() === origin + '/apps/#/translate')
  assert.ok(guest)
  assert.deepEqual(await guest.executeJavaScript('[typeof require,typeof process,typeof dshDesktopBoot,typeof HostBridge.postMessage]'), ['undefined','undefined','undefined','function']); checks.push('remote page has only its narrow message bridge')
  assert.equal((await manager.handle({ action: 'reply', handle, document: event.document - 1, challenge: event.challenge, ticket: 't'.repeat(43) })).state, 'stale')
  assert.equal(await guest.executeJavaScript('window.ticketLength'), undefined); checks.push('stale document cannot receive ticket')
  await manager.handle({ action: 'reply', handle, document: event.document, challenge: event.challenge, ticket: 't'.repeat(43) })
  await until(async () => (await manager.handle({ action: 'events', handle })).ready)
  assert.equal(await guest.executeJavaScript('window.ticketLength'), 43); checks.push('ticket delivery, form POST, 303 navigation and verified ready')
  await manager.handle({ action: 'layout', handle, revision: 1, visible: true, bounds: { x: 200, y: 60, width: 800, height: 600 } })
  await manager.handle({ action: 'layout', handle, revision: 3, visible: false, bounds: { x: 0, y: 0, width: 0, height: 0 } })
  assert.equal((await manager.handle({ action: 'layout', handle, revision: 2, visible: true, bounds: { x: 0, y: 0, width: 900, height: 700 } })).state, 'stale')
  assert.equal(await guest.executeJavaScript('window.ticketLength'), 43); checks.push('hiding retains page; late geometry does not restore hidden view')
  const other = await manager.handle({ action: 'open', application: { entryURL: origin + '/apps/#/translate', consumePath: '/consume', bridgeName: 'HostBridge', controllerName: 'Application', protocol: 'synthetic.v1', target: 'translate', accountID: 'account', subject: 'user', allowInsecureDevelopment: true } })
  await manager.handle({ action: 'layout', handle: other.handle, revision: 10, visible: true, bounds: { x: 200, y: 60, width: 800, height: 600 } })
  assert.equal((await manager.handle({ action: 'layout', handle, revision: 9, visible: true, bounds: { x: 200, y: 60, width: 800, height: 600 } })).state, 'stale')
  await manager.handle({ action: 'close', handle: other.handle }); checks.push('late geometry from a previous app cannot cover the active app')
  const filename = join(output, 'synthetic.txt'); let downloaded = false
  guest.session.on('will-download', (_event, item) => { item.setSavePath(filename); item.on('done', (_e, state) => { downloaded = state === 'completed' }) })
  await guest.executeJavaScript(`{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['synthetic download']));a.download='synthetic.txt';document.body.append(a);a.click()}`, true)
  await until(() => downloaded); assert.equal(await readFile(filename, 'utf8'), 'synthetic download'); checks.push('real Blob download completes in isolated session')
  downloaded = false
  await guest.executeJavaScript(`{const a=document.createElement('a');a.href='/file';document.body.append(a);a.click()}`, true)
  await until(() => downloaded); assert.equal(await readFile(filename, 'utf8'), 'synthetic attachment'); checks.push('normal Content-Disposition link downloads without navigating away')
  await guest.executeJavaScript("window.open('https://example.test/external')", true)
  await until(() => seen.length); assert.equal(seen[0], 'https://example.test/external'); checks.push('external link leaves isolated view through system handoff')
  const partition = guest.session
  await partition.cookies.set({ url: origin, name: 'synthetic-session', value: 'test' })
  await manager.handle({ action: 'close', handle }); await until(async () => !(await partition.cookies.get({})).length)
  assert.equal((await manager.handle({ action: 'events', handle })).state, 'closed'); checks.push('closing destroys view and clears isolated cookies')
  const second = await manager.handle({ action: 'open', application: { entryURL: origin + '/apps/#/translate', consumePath: '/consume', bridgeName: 'HostBridge', controllerName: 'Application', protocol: 'synthetic.v1', target: 'translate', accountID: 'account', subject: 'expected-other-user', allowInsecureDevelopment: true } })
  const challenge = await until(async () => (await manager.handle({ action: 'events', handle: second.handle })).events?.find(row => row.type === 'authorization-required'))
  const secondGuest = webContents.getAllWebContents().find(contents => contents.getURL() === origin + '/apps/#/translate')
  const secondSession = secondGuest.session
  await secondSession.cookies.set({ url: origin, name: 'wrong-account-session', value: 'synthetic' })
  await manager.handle({ action: 'reply', handle: second.handle, document: challenge.document, challenge: challenge.challenge, ticket: 't'.repeat(43) })
  await until(async () => (await manager.handle({ action: 'events', handle: second.handle })).state === 'closed')
  await until(async () => !(await secondSession.cookies.get({})).length)
  checks.push('ready identity mismatch closes view and clears its cookies')
  await writeFile(join(output, 'result.json'), JSON.stringify({ ok: true, electron: process.versions.electron, checks }, null, 2))
} catch (error) { await mkdir(output, { recursive: true }); await writeFile(join(output, 'result.json'), JSON.stringify({ ok: false, checks, error: String(error), stack: error.stack }, null, 2)); process.exitCode = 1 }
finally { await manager?.close(); window?.destroy(); server?.close(); app.exit(process.exitCode ?? 0) }
