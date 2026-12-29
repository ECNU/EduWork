// Whole assembled candidate, without source resolution hooks or user data.
import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { prepareProductProfile } from '../dsh-host/product-profile.mjs'
import { startNativeBridge } from '../dsh-electron/src/native-vault.mjs'
import { TaskNotifications } from '../dsh-electron/src/task-notifications.mjs'

const { values } = parseArgs({ options: Object.fromEntries(['product', 'host', 'output'].map(key => [key, { type: 'string' }])) })
if (!values.product || !values.host || !values.output) throw new Error('Use --product --host --output (new synthetic directory)')
const product = resolve(values.product), hostRoot = resolve(values.host), output = resolve(values.output)
assert.equal(JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8')).pluginMode, 'npm')
await mkdir(output)
const home = join(output, 'home'), config = join(output, 'eduwork.jsonc')
await writeFile(config, '{"schemaVersion":1,"product":{"name":"Synthetic desktop"},"desktop":{"notifications":{"preview":true}}}\n')
await mkdir(home)
await writeFile(join(home, 'settings.yaml'), '{"eduwork-notifications":{"preview":false,"completed":false}}\n')
const workspace = join(output, '中文 workspace')
await mkdir(workspace)
await writeFile(join(workspace, 'history.md'), '# Persistent preview')
await writeFile(join(workspace, 'media.mp4'), '0123456789')
await writeFile(join(output, 'outside.md'), 'Not authorized by the session workspace')
const secrets = new Map()
// Only the credential storage implementation is synthetic. Exercise the actual
// authenticated native bridge, stdin bootstrap and installed credential plugin.
const vault = { async flush() {}, async operation(operation, ref, value) {
  if (operation === 'set') secrets.set(ref, value)
  if (operation === 'unset') secrets.delete(ref)
  return { configured: secrets.has(ref), writable: true, source: 'synthetic-memory',
    ...(operation === 'resolve' && secrets.has(ref) ? { value: secrets.get(ref) } : {}) }
} }
const notifications = new TaskNotifications({ foreground: () => false, show() {}, publish() {}, dismiss() {}, changed() {} })
let directoryRequests = 0
const bridge = await startNativeBridge({ vault, pickDirectory: async () => { directoryRequests++; return workspace }, attention: body => notifications.handle(body), openExternal() { throw new Error('Unexpected external navigation in synthetic probe') } })
const { DesktopHostProcess } = await import(pathToFileURL(join(hostRoot, 'host-process.mjs')).href)
let host
const logs = []
const report = { success: false, scope: 'assembled source product; synthetic credentials; no source import hooks', boots: [], rpc: [] }
let memoryId, previewSessionId
// Exercise the desktop Host's bundled package manager, even on machines with
// a global pnpm. Keep all profile mutations and package caches in the probe.
const addonName = 'eduwork-smoke-addon'
const addon = join(output, addonName)
const packageManager = { pnpm: join(product, 'd/node_modules/pnpm/bin/pnpm.mjs'), nodeBin: dirname(process.execPath) }
const probeEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm|pnpm|corepack)_/i.test(key))),
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
  npm_config_userconfig: join(home, 'npmrc'), npm_config_store_dir: join(home, 'store'),
}
try {
  await writeFile(probeEnv.npm_config_userconfig, '')
  await mkdir(addon)
  await writeFile(join(addon, 'package.json'), JSON.stringify({
    name: addonName, version: '1.0.0', type: 'module', exports: './index.js', dsh: { bundle: { patch: './bundle.yml' } },
  }))
  await writeFile(join(addon, 'index.js'), 'export function apply() {}\n')
  await writeFile(join(addon, 'bundle.yml'), `- insert:\n    - id: ${addonName}\n      name: ${addonName}\n`)
  // Use the shipped provider and its actual peer. A successful OIDC status RPC
  // alone cannot detect a missing image budget in a resolved model profile.
  const provider = createRequire(join(product, 'd/package.json')).resolve('@eduwork/dsh-oidc/provider')
  const { profilesFrom } = await import(pathToFileURL(provider))
  const { PiAiAdapter } = await import(pathToFileURL(createRequire(provider).resolve('@deepseek-ai/dsh-llm-pi-ai')))
  const profiles = profilesFrom({ providers: { synthetic: {
    baseURL: 'https://provider.invalid/v1', apiKeyEnv: 'SYNTHETIC_API_KEY',
    models: [{ id: 'vision', input: ['text', 'image'] }],
  } } })
  const adapter = new PiAiAdapter({ profiles: () => profiles })
  const target = adapter.imageRequestTarget('synthetic', 'vision', { width: 1024, height: 768, bytes: 524288 })
  for (const field of ['maxImageBytes', 'imageTargetBytes']) {
    assert.ok(Number.isSafeInteger(target[field]) && target[field] > 0, 'Invalid OIDC image budget: ' + field)
  }
  report.oidc = ['image-budget']

  // Exercise the actual import-store factory, including its upstream plugin
  // resolution, rather than the injected stores used by migration unit tests.
  const { openImportStore } = await import(pathToFileURL(join(product, 'd/node_modules/@eduwork/workbench-native/lib/data-import.js')).href)
  const store = await openImportStore(join(output, 'synthetic-import-store'))
  try {
    const created = await store.persistence.create({ version: 4, id: 'synthetic-import', createdAt: 1, isSeeded: false, delegationDepth: 0 })
    await created.flush(); await created.close()
    const reopened = await store.persistence.open('synthetic-import', 'read')
    try { assert.equal(reopened.header.id, 'synthetic-import'); assert.deepEqual((await reopened.read()).events, []) }
    finally { await reopened.close() }
    report.importStore = ['default-factory', 'create', 'reopen']
  } finally { await store.close() }
  for (const round of [1, 2]) {
    const prepared = await prepareProductProfile({ product, home, shell: 'electron', userConfig: config })
    if (round === 1) await appendFile(join(prepared.profile, 'pnpm-workspace.yaml'), '\noffline: true\nupdateNotifier: false\n')
    host = new DesktopHostProcess(process.execPath, join(product, 'd'), prepared.profile,
      { packageManager, environment: { ...probeEnv, ...prepared.environment } },
      { bootstrap: bridge.bootstrap, onLog: line => logs.push(line) })
    const ready = await host.start(), origin = new URL(ready.url).origin
    const cookie = ready.authenticationCookie
    assert.equal(ready.url, origin + '/')
    assert(/^dsh-desktop-session=[A-Za-z0-9_-]{43}$/.test(cookie), 'Expected an authenticated parent session')
    const rpc = async (method, args = {}) => {
      const rpcId = randomUUID()
      const response = await fetch(origin + '/api/' + method, { method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) })
      assert.equal(response.status, 200, method)
      const body = await response.json()
      assert.equal(body.type, 'server-response'); assert.equal(body.rpcId, rpcId)
      assert.equal(body.result?.ok, true, method + ': ' + JSON.stringify(body.result?.error))
      return body.result.value
    }
    for (const method of ['oidcAccounts/configuration', 'knowledgeStudio/listCapabilities', 'localMemories/stats', 'productComponents/list', 'skillManager/list']) {
      await rpc(method)
      if (round === 1) report.rpc.push(method)
    }
    const notificationSettings = (await rpc('settings/describe')).namespaces.find(row => row.ns === 'eduwork-notifications')
    assert.ok(notificationSettings, 'Native notification settings did not activate')
    assert.equal(notificationSettings.value.preview, round === 2)
    assert.equal(notificationSettings.value.completed, false)
    assert.equal((await rpc('workbench/notificationView', { view: { sessionId: '' } })).desktop, true)
    if (round === 1) {
      await assert.rejects(rpc('settings/update', { ns: 'eduwork-notifications', patch: { preview: 'invalid' } }))
      await rpc('settings/update', { ns: 'eduwork-notifications', patch: { preview: true } })
    }
    for (let attempt = 0; notifications.preferences?.preview !== true && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(notifications.preferences?.preview, true, 'Native settings changes must reach the shell without a restart')
    report.notifications = ['legacy-preference-migration', 'native-validation', 'authenticated-bridge', 'live-update', ...(round === 2 ? ['restart-persistence'] : [])]
    // Exercise actual SQLite persistence and native RPC serialization, not just
    // service registration. Only this probe's new synthetic home is modified.
    const memoryRequest = request => ({ request: JSON.stringify(request) })
    if (round === 1) {
      previewSessionId = (await rpc('session/create', { request: { cwd: workspace } })).sessionId
      assert.equal((await rpc('artifactPreview/read', { sessionId: previewSessionId, relativePath: 'history.md' })).data, '# Persistent preview')
      const imported = await rpc('localMemories/importData', { document: JSON.stringify({ records: [
        { content: 'Synthetic qualification preference: use the lavender notebook.', kind: 'preference', scope: 'user' },
      ] }) })
      assert.equal(imported.imported, 1)
      const listed = await rpc('localMemories/listRecords', memoryRequest({ query: 'lavender' }))
      assert.equal(listed.total, 1)
      memoryId = listed.items[0].id
      const edited = await rpc('localMemories/updateRecord', memoryRequest({ id: memoryId, content: 'Synthetic qualification preference: use the amber notebook.' }))
      assert.equal(edited.updated, true)
      await rpc('localMemories/setRecordPinned', memoryRequest({ id: memoryId, pinned: true }))
      const removed = await rpc('localMemories/deleteRecord', memoryRequest({ id: memoryId, mode: 'forget' }))
      assert.equal(removed.deleted, true)
      assert.equal(removed.suppressionCreated, true)
      assert.equal((await rpc('localMemories/undoDelete', { token: removed.undoToken })).restored, true)
    } else {
      // Browsing a persisted session must not require prompting an Agent first.
      const preview = await rpc('artifactPreview/read', { sessionId: previewSessionId, relativePath: 'history.md' })
      assert.equal(preview.data, '# Persistent preview')
      assert.equal(await (await fetch(origin + preview.downloadUrl, { headers: { cookie } })).text(), preview.data)
      const media = await rpc('artifactPreview/read', { sessionId: previewSessionId, relativePath: 'media.mp4' })
      const url = new URL(media.data, origin)
      assert.equal(url.origin, origin)
      const part = await fetch(url, { headers: { cookie, range: 'bytes=2-5' } })
      assert.equal(part.status, 206)
      assert.equal(part.headers.get('content-range'), 'bytes 2-5/10')
      assert.equal(await part.text(), '2345')
      const invalid = await fetch(url, { headers: { cookie, range: 'bytes=25-35' } })
      assert.equal(invalid.status, 416)
      await invalid.body?.cancel()
      await assert.rejects(rpc('artifactPreview/read', { sessionId: previewSessionId, relativePath: '../outside.md' }), /inside the current workspace/)
      await assert.rejects(rpc('artifactPreview/read', { sessionId: 'unknown-synthetic-session', relativePath: 'history.md' }), /workspace is unavailable/)
      report.preview = ['live-session', 'cold-session-after-restart', 'download-bytes', 'media-range', 'invalid-range-rejected', 'workspace-escape-rejected', 'unknown-session-rejected']
      const saved = await rpc('localMemories/listRecords', memoryRequest({ query: 'amber' }))
      assert.equal(saved.total, 1)
      assert.equal(saved.items[0].id, memoryId)
      assert.ok(saved.items[0].userPinnedAt)
      const exported = JSON.parse(await rpc('localMemories/exportData'))
      assert.equal(exported.records[0].content, saved.items[0].content)
      const removed = await rpc('localMemories/deleteRecord', memoryRequest({ id: memoryId, mode: 'forget' }))
      assert.equal(removed.deleted, true)
      const stats = await rpc('localMemories/stats')
      assert.equal(stats.total, 0)
      assert.equal(stats.suppressed, 1)
      report.memory = ['import', 'search', 'edit', 'pin', 'forget', 'undo', 'restart-persistence', 'export']
    }
    assert.equal((await fetch(origin)).status, 401)
    assert.equal((await fetch(origin, { headers: { cookie } })).status, 200)
    const pickedDirectory = await rpc('directoryPicker/pick')
    assert.equal(pickedDirectory, workspace)
    assert.equal(directoryRequests, round)
    report.directoryPicker = 'installed Host capability and authenticated bridge; synthetic dialog result (native UI tested separately)'
    const plugins = await rpc('pluginManager/listPlugins')
    assert.ok(plugins.some(row => row.patchId === 'eduwork-directory-picker' && row.fiberPhase === 'active'))
    assert.ok(plugins.some(row => row.patchId === 'eduwork-directory-flow' && row.fiberPhase === 'active'))
    assert.equal(plugins.filter(row => row.patchId === 'eduwork-directory-outlets' && row.fiberPhase === 'active').length, 1)
    assert.ok(!plugins.some(row => row.patchId === 'directory-picker' && row.enabled))
    const failed = plugins.filter(row => row.enabled && row.fiberPhase === 'failed')
    assert.equal(failed.length, 0, JSON.stringify(failed))
    assert.ok(plugins.some(row => row.patchId === 'chatecnu-brand' && row.enabled))
    for (const id of ['literature', 'literature-dblp', 'literature-arxiv', 'tool-literature']) {
      assert.ok(plugins.some(row => row.patchId === id && row.enabled && row.fiberPhase === 'active'), `Literature plugin not active: ${id}`)
    }
    assert.ok(plugins.some(row => row.patchId === 'eduwork-annotation' && row.enabled && row.fiberPhase === 'active'), 'Published annotation plugin did not activate')
    // Verify optional bundles in a clean profile and after restart.
    const diagram = '@eduwork/dsh-diagram'
    const drawing = (await rpc('pluginManager/listBundles')).find(row => row.name === diagram)
    assert.equal(drawing?.availability, 'installation')
    assert.equal(drawing.enabled, false)
    assert.ok(!plugins.some(row => row.patchId === 'dsh-diagram' && row.enabled))
    if (round === 1) {
      assert.equal((await rpc('pluginManager/setBundleEnabled', { name: diagram, enabled: true })).application, 'applied')
      assert.ok((await rpc('pluginManager/listPlugins')).some(row =>
        row.patchId === 'dsh-diagram' && row.enabled && row.fiberPhase === 'active'))
      const canvas = await fetch(origin + '/dsh-diagram/runtime/index.html', { headers: { cookie } })
      assert.equal(canvas.status, 200)
      assert.equal(await canvas.text(), await readFile(join(product, 'd/node_modules', diagram, 'vendor/drawio/index.html'), 'utf8'))
      assert.equal((await rpc('pluginManager/setBundleEnabled', { name: diagram, enabled: false })).application, 'applied')
      assert.ok(!(await rpc('pluginManager/listPlugins')).some(row => row.patchId === 'dsh-diagram' && row.enabled))
    }
    report.diagram = ['shipped-installation', 'default-off', 'native-toggle', 'canvas-bytes', 'unload', ...(round === 2 ? ['restart-persistence'] : [])]

    const verymath = '@eduwork/dsh-verymath'
    const shipped = (await rpc('pluginManager/listBundles')).find(row => row.name === verymath)
    assert.equal(shipped?.availability, 'installation', 'VeryMath must come from the product, not a manual profile install')
    assert.equal(shipped.enabled, false)
    const verymathIds = ['verymath', 'tool-verymath', 'verymath-client']
    assert.ok(!plugins.some(row => verymathIds.includes(row.patchId) && row.enabled))
    assert.equal((await rpc('pluginManager/setBundleEnabled', { name: verymath, enabled: true })).application, 'applied')
    const active = await rpc('pluginManager/listPlugins')
    for (const id of verymathIds) assert.ok(active.some(row => row.patchId === id && row.enabled && row.fiberPhase === 'active'), id)
    const selection = async change => {
      const response = await fetch(origin + '/api/verymath/skills', {
        method: change ? 'POST' : 'GET', headers: { cookie, origin, 'content-type': 'application/json' },
        ...(change ? { body: JSON.stringify(change) } : {}),
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const before = await selection()
    assert.equal(before.writable, true)
    assert.equal(before.skills.length, 30)
    assert.equal(before.skills.filter(row => row.loaded).length, round === 1 ? 30 : 29)
    assert.equal(before.skills.find(row => row.name === 'math-glossary').loaded, round === 1)
    const changed = await selection({ name: 'math-glossary', loaded: false })
    assert.equal(changed.skills.find(row => row.name === 'math-glossary').loaded, false)
    assert.equal((await rpc('pluginManager/setBundleEnabled', { name: verymath, enabled: false })).application, 'applied')
    assert.ok(!(await rpc('pluginManager/listPlugins')).some(row => verymathIds.includes(row.patchId) && row.enabled))
    report.verymath = ['shipped-installation', 'default-off', 'native-toggle', 'three-active-entries', '30-official-skills', 'panel-selection', 'unload', ...(round === 2 ? ['restart-persistence'] : [])]
    const installed = async () => (await rpc('pluginManager/listBundles')).find(row => row.name === addonName)
    if (round === 1) {
      assert.equal(await installed(), undefined)
      const result = await rpc('pluginManager/installBundle', { spec: `file:${addon}`, options: { enabled: false } })
      assert.equal(result.application, 'applied', JSON.stringify(result))
    }
    assert.equal((await installed())?.enabled, false)
    if (round === 2) {
      const result = await rpc('pluginManager/removeBundle', { name: addonName })
      assert.equal(result.application, 'applied', JSON.stringify(result))
      assert.equal(await installed(), undefined)
      report.pluginManager = ['offline-install', 'restart-disabled', 'remove']
    }
    report.boots.push({ round, plugins: plugins.length, authenticated: true, annotation: 'active' })
    await host.stop(); host = undefined
  }
  assert.ok(secrets.size > 0, 'Installed connection did not exercise the native credential bridge')
  assert.ok(!logs.join('').includes(bridge.bootstrap.nativeBridge.token))
  assert.ok(!logs.join('').includes('is incompatible with dsh'), 'Candidate composition contains incompatible plugin declarations')
  report.success = true
} finally {
  await host?.stop()
  await bridge.close()
  notifications.close()
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  // The report contains no secrets; raw startup logs remain local to the probe.
  await writeFile(join(output, 'host.log'), logs.join(''))
}
console.log(JSON.stringify(report, null, 2))
