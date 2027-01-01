import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { DesktopDirectoryPicker } from '../src/directory-picker.mjs'
import { startNativeBridge } from '../src/native-vault.mjs'
import { pickDesktopDirectory } from '../../dsh-plugins/desktop-services/lib/directory-request.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('workspace entries follow picker permission and delegate to the native DSH factory', async () => {
  const source = await readFile(new URL('../../dsh-plugins/desktop-directory-flow/lib/client.js', import.meta.url), 'utf8')
  let grant
  const entries = new Map()
  const slots = {
    inject: (name, install) => install(),
    register({ name }, render) {
      assert.ok(!entries.has(name))
      entries.set(name, render)
      return () => entries.delete(name)
    },
  }
  const remoteAccess = { whenAccess(method, callback) {
    assert.equal(method, 'directoryPicker/pick')
    grant = callback
  } }
  const loader = { load({ id, factory }) {
    assert.equal(id, '@eduwork/desktop-directory-flow')
    factory().apply({ slots, remoteAccess })
  } }
  runInNewContext(source, { window: { __ModuleLoader__: loader } })
  for (let i = 0; i < 2; i++) {
    assert.equal(entries.size, 0)
    const disposers = [...grant()]
    const owners = ['sidebar.workspaces', 'conversation.hero.workspace', 'workspace.picker', 'workspace.dialogs']
    assert.equal(entries.size, owners.length)
    for (const key of owners) {
      const owner = { open: true, busy: false, onPicked() {}, onCancel() {}, onError() {} }
      const result = entries.get(key + '.directoryFlow')({ ...owner, renderFactorySlot(name, props, options) {
        assert.equal(name, 'directory.browser.native')
        assert.deepEqual({ ...props }, owner)
        assert.equal(options.fallback, null)
        return 'native'
      } })
      assert.equal(result, 'native')
    }
    for (const dispose of disposers) dispose()
    assert.equal(entries.size, 0)
  }
})

function fixture() {
  const window = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isDestroyed: () => false, isMinimized: () => true,
    restore() {}, show() {}, focus() {},
  })
  const calls = []
  const picker = new DesktopDirectoryPicker({ getWindow: () => window, showOpenDialog: (parent, options) => {
    assert.equal(parent, window)
    assert.deepEqual(options.properties, ['openDirectory', 'createDirectory'])
    return new Promise((resolve, reject) => calls.push({ resolve, reject }))
  } })
  return { picker, window, calls }
}

test('cross-entry concurrency delivers a selection to exactly one caller', async t => {
  const { picker, calls } = fixture()
  const bridge = await startNativeBridge({ vault: { flush: async () => {} }, pickDirectory: signal => picker.pick(signal) })
  t.after(() => bridge.close())
  const first = pickDesktopDirectory(bridge.bootstrap.nativeBridge)
  while (!calls.length) await tick()
  assert.equal(await picker.pick(), null, 'IPC must not adopt the Host import selection')
  assert.equal(await pickDesktopDirectory(bridge.bootstrap.nativeBridge), null, 'a second Host flow must not adopt it either')
  assert.equal(calls.length, 1)
  calls[0].resolve({ canceled: false, filePaths: ['/synthetic/目录 with spaces'] })
  assert.equal(await first, '/synthetic/目录 with spaces')
  const next = picker.pick()
  await tick(); calls[1].resolve({ canceled: true, filePaths: [] })
  assert.equal(await next, null)
})

test('cancel and dialog failure both release the lock for a retry', async () => {
  const { picker, calls, window } = fixture()
  for (const error of [false, true]) {
    const result = picker.pick(); await tick()
    const call = calls.at(-1)
    if (error) { call.reject(new Error('OS dialog failure')); await assert.rejects(result, /OS dialog failure/) }
    else { call.resolve({ canceled: true, filePaths: [] }); assert.equal(await result, null) }
    assert.equal(picker.pending, undefined)
    assert.equal(window.listenerCount('closed'), 0)
    assert.equal(window.webContents.listenerCount('did-start-navigation'), 0)
  }
})

test('disconnect discards a stale choice and retains the lock until the OS closes', async t => {
  const { picker, calls } = fixture()
  const bridge = await startNativeBridge({ vault: { flush: async () => {} }, pickDirectory: signal => picker.pick(signal) })
  t.after(() => bridge.close())
  const controller = new AbortController()
  const request = pickDesktopDirectory(bridge.bootstrap.nativeBridge, controller.signal)
  while (!calls.length) await tick()
  controller.abort(); await assert.rejects(request, { name: 'AbortError' })
  // A disconnected HTTP response propagates cancellation to the main process.
  for (let n = 0; n < 100 && !picker.pending.abandoned; n++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(picker.pending.abandoned, true)
  assert.equal(await picker.pick(), null)
  calls[0].resolve({ canceled: false, filePaths: ['/synthetic/stale'] }); await tick()
  assert.equal(picker.pending, undefined)
  const retry = picker.pick(); await tick()
  calls[1].resolve({ canceled: false, filePaths: ['/synthetic/retry'] })
  assert.equal(await retry, '/synthetic/retry')
})

for (const reason of ['reload', 'closed', 'dispose']) test(`${reason} abandons the request without adopting a late result`, async () => {
  const { picker, window, calls } = fixture()
  const result = picker.pick(); await tick()
  if (reason === 'reload') window.webContents.emit('did-start-navigation', {}, 'dsh-app://app/', false, true)
  if (reason === 'closed') { window.isDestroyed = () => true; window.emit('closed') }
  if (reason === 'dispose') picker.dispose()
  assert.equal(await result, null)
  calls[0].resolve({ canceled: false, filePaths: ['/synthetic/late'] }); await tick()
  assert.equal(picker.pending, undefined)
})

test('unauthorized and malformed bridge requests never open a native dialog', async t => {
  let calls = 0
  const bridge = await startNativeBridge({ vault: { flush: async () => {} }, pickDirectory: async () => { calls++; return null } })
  t.after(() => bridge.close())
  const { baseURL, token } = bridge.bootstrap.nativeBridge
  const request = (body, headers = {}) => fetch(baseURL + '/v1/desktop/pick-directory', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, ...headers }, body: JSON.stringify(body),
  })
  assert.equal((await request({}, { authorization: 'Bearer invalid' })).status, 403)
  assert.equal((await request({}, { origin: 'https://foreign.invalid' })).status, 403)
  for (const body of [null, [], { path: '/synthetic' }]) assert.equal((await request(body)).status, 400)
  assert.equal(calls, 0)
})

test('accepted shutdown discards the choice and keeps its parent alive until the sheet ends', async () => {
  const { picker, calls } = fixture()
  const selected = picker.pick(); await tick()
  let parentClosed = false
  const shutdown = picker.close().then(() => { parentClosed = true })
  assert.equal(await selected, null)
  await tick(); assert.equal(parentClosed, false)
  assert.equal(await picker.pick(), null)
  calls[0].resolve({ canceled: false, filePaths: ['/synthetic/quit-choice'] })
  await shutdown; assert.equal(parentClosed, true)
})

test('a failing native panel cannot prevent shutdown', async () => {
  const { picker, calls } = fixture()
  const selected = picker.pick(); await tick()
  const shutdown = picker.close()
  assert.equal(await selected, null)
  calls[0].reject(new Error('native panel closed with an error'))
  await shutdown
})
