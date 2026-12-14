// Bundled only by desktop-smoke.mjs. The window factory, preload, protocol
// transport and IPC bridge are taken from the verified Electron build.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, protocol, session } from 'electron'
import { createWindow } from 'probe-window'
import { DesktopHostProcess } from 'probe-host'
import { installNativeDesktopBridge } from 'probe-bridge'

const root = process.env.EDUWORK_PROBE_ROOT, phase = process.env.EDUWORK_PROBE_PHASE
app.setPath('userData', join(root, 'browser'))
protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }])
app.on('window-all-closed', () => {})

async function inventory(host) {
  const method = 'pluginInventory/list', rpcId = randomUUID()
  const options = { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: {} } }) }
  const denied = await fetch(host.origin + '/api/' + method, options)
  assert.equal(denied.status, 401)
  await denied.body?.cancel()
  const response = await host.fetch(new Request('dsh-app://app/api/' + method, options))
  assert.equal(response.status, 200)
  assert.equal(response.headers.has('set-cookie'), false)
  const envelope = await response.json()
  assert.equal(envelope.rpcId, rpcId)
  assert.equal(envelope.result.ok, true)
  const entries = envelope.result.value.entries.map(({ entryId, moduleName, enabled, fiberPhase }) =>
    ({ entryId, moduleName, enabled, fiberPhase }))
  await writeFile(join(root, phase + '-inventory.json'), JSON.stringify(entries, null, 2))
  const required = ['@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-host-webserver', '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-chat', '@deepseek-ai/dsh-client-ui-workspace', 'eduwork-desktop-source-probe',
    '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-storage-sqlite']
  for (const name of required) {
    assert.ok(entries.some(row => row.moduleName === name && row.enabled && row.fiberPhase === 'active'),
      'Inactive or missing Desktop package: ' + name)
  }
  assert.deepEqual(entries.filter(row => row.enabled && row.fiberPhase === 'failed').map(row => row.entryId), [])
  const excluded = ['dsh-host-authentication-token', 'dsh-session-log-deepseek', 'dsh-plugin-package-inventory-deepseek',
    'dsh-host-product-telemetry-otel', 'dsh-client-product-analytics', 'dsh-remote-config']
  for (const name of excluded) {
    assert.ok(!entries.some(row => row.moduleName === '@deepseek-ai/' + name && row.enabled), 'Unexpected Desktop entry: ' + name)
  }
  // The settings entry may be active. Its opt-in runtime must stay dormant.
  const providers = ['dsh-computer-use', 'dsh-cua-windows', 'dsh-cua-macos', 'dsh-app-cast', 'dsh-frame-forwarding']
  for (const name of providers) {
    assert.ok(!entries.some(row => row.moduleName === '@deepseek-ai/' + name && row.fiberPhase === 'active'),
      'Computer use active without opt-in: ' + name)
  }
  return { unauthenticated: denied.status, authenticated: response.status, entries: entries.length,
    active: entries.filter(row => row.fiberPhase === 'active').length, required }
}

async function run() {
  await app.whenReady()
  assert.equal(process.versions.electron, process.env.EDUWORK_PROBE_ELECTRON)
  const cookies = session.defaultSession.cookies
  await cookies.set({ url: 'http://127.0.0.1/', name: 'dsh-auth-probe', value: 'synthetic' })
  let failure, window, bridge
  const reportFatal = error => { failure ??= error }
  const host = new DesktopHostProcess(process.env.EDUWORK_PROBE_NODE, join(root, 'home/profiles/desktop'), undefined,
    { onFailure: reportFatal, onLog: line => { if (line.includes('dsh-desktop-session=') || line.includes('?token=')) reportFatal(Error('Credential in Host log')) } })
  try {
    const boot = await host.start()
    assert.deepEqual(Object.keys(boot).sort(), ['injections', 'streamBaseUrl'])
    assert.ok(!JSON.stringify(boot).includes('dsh-desktop-session='))
    const checks = await inventory(host)
    bridge = installNativeDesktopBridge({ getHost: () => host, getWindow: () => window, reportFatal })
    protocol.handle('dsh-app', request => host.fetch(request))
    window = createWindow(join(root, 'shell/lib/preload-app.cjs'), false, true, bridge.locale)
    bridge.attach(window)
    const page = window.webContents
    // On Windows a never-shown window can retain the initial loading frame.
    // Request normal painting without taking focus or displaying the probe.
    if (process.platform === 'win32') {
      window.setSkipTaskbar(true)
      window.setOpacity(0)
      window.showInactive()
    }
    page.on('preload-error', (_event, _file, error) => reportFatal(error))
    page.on('render-process-gone', () => reportFatal(Error('Renderer exited')))
    await window.loadURL('dsh-app://app/index.html')
    let ui
    for (let attempt = 0; attempt < 150; ++attempt) {
      if (failure) throw failure
      ui = await page.executeJavaScript('(' + inspectWorkbench.toString() + ')()')
      if (ui.newSession && ui.settings && !ui.loading && ui.editor) break
      await delay(200)
    }
    assert.ok(!ui.loading && ui.editor, 'Composer unavailable: ' + JSON.stringify(ui))
    const draft = 'EduWork desktop smoke'
    const editor = await page.executeJavaScript('(' + editDraft.toString() + ')()')
    assert.equal(editor, true, 'No accessible chat composer')
    if (phase === 'cold') await page.insertText(draft)
    await delay(750)
    assert.ok(await page.executeJavaScript('document.activeElement.innerText.trim() === ' + JSON.stringify(draft)),
      phase === 'cold' ? 'Draft was not entered' : 'Draft did not survive restart')
    // The Windows compositor can reject a capture while a new frame is pending.
    const frame = await page.capturePage().catch(async error => {
      if (process.platform !== 'win32' || error.message !== 'UnknownVizError') throw error
      await delay(250)
      return page.capturePage()
    })
    assert.ok(!frame.isEmpty(), 'Empty workbench capture')
    await writeFile(join(root, phase + '.png'), frame.toPNG())
    assert.ok(ui.newSession && ui.settings, 'Workbench unavailable: ' + JSON.stringify(ui))
    assert.equal(ui.ownsHost, true)
    assert.equal(ui.nodeExposed, false)
    assert.equal(ui.desktop, 1)
    assert.equal((await cookies.get({})).some(({ name }) => /^(dsh-auth-|dsh-desktop-session$)/u.test(name)), false)
    assert.deepEqual(await host.inspectQuit(), { activeTasks: false, scheduledTasks: false })
    const details = { url: host.origin.replace('http:', 'ws:'), webContentsId: page.id, requestHeaders: { Origin: 'dsh-app://app' } }
    assert.deepEqual(host.socketHeaders(details, page.id + 1), { cancel: true })
    assert.deepEqual(host.socketHeaders({ ...details, webContentsId: undefined }, undefined), { cancel: true })
    assert.ok(host.socketHeaders(details, page.id).requestHeaders.cookie.startsWith('dsh-desktop-session='))
    assert.deepEqual(host.socketHeaders({ ...details, requestHeaders: { Origin: 'https://example.invalid' } }, page.id), { cancel: true })
    if (failure) throw failure
    return { phase, electron: process.versions.electron, ...checks, ui, draft: phase === 'cold' ? 'entered' : 'restored' }
  } finally {
    window?.destroy()
    bridge?.dispose()
    await host.stop(true)
  }
}

function editDraft() {
  const editor = document.querySelector('[contenteditable="true"]')
  if (!editor) return false
  editor.focus()
  return document.activeElement === editor
}

function inspectWorkbench() {
  const buttons = [...document.querySelectorAll('button')].filter(button => button.getClientRects().length)
    .map(button => (button.getAttribute('aria-label') || button.innerText).trim())
  return { desktop: window.dshDesktop?.protocolVersion, ownsHost: window.__DSH_TRANSPORT__?.ownsHost,
    loading: !!document.querySelector('[data-dsh-boot]'),
    editor: !!document.querySelector('[contenteditable="true"]')?.getClientRects().length,
    nodeExposed: typeof window.require !== 'undefined' || typeof window.process !== 'undefined',
    newSession: buttons.some(label => /^(新建会话|New session)$/iu.test(label)),
    settings: buttons.some(label => /^(设置|Settings)$/iu.test(label)) }
}

run().then(async result => {
  await writeFile(join(root, phase + '.json'), JSON.stringify({ ...result, graceful: true }, null, 2))
  app.exit(0)
}).catch(error => {
  console.error(error.message)
  app.exit(1)
})
