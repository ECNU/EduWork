import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { connectDesktopFrames } from '../src/desktop-frames.mjs'
import { adaptNativeDesktopSource } from '../scripts/native-desktop-source.mjs'

function fixture(platform = 'win32') {
  const app = Object.assign(new EventEmitter(), { getAppPath: () => resolve('resources/app') })
  const ipcMain = new EventEmitter()
  const ipc = { sharedTextureImported: 'imported', sharedTextureReleased: 'released' }
  const contents = Object.assign(new EventEmitter(), { mainFrame: {} })
  const window = Object.assign(new EventEmitter(), { webContents: contents })
  const calls = [], channel = { attach() {} }
  const owner = event => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame) throw Error('unknown sender')
    return window
  }
  const frames = connectDesktopFrames({ app, ipcMain, ipc, getWindow: () => window, owner,
    platform, arch: 'x64', createDesktopSharedTextures(root, getWindow) {
      assert.equal(root, app.getAppPath())
      assert.equal(getWindow(), window)
      return { channel,
        rendererImported: (...args) => calls.push(['import', ...args]),
        rendererReleased: id => calls.push(['release', id]),
        async reset(options) { calls.push(['reset', options]) },
        async dispose() { calls.push(['dispose']) },
      }
    } })
  frames?.attach(window)
  return { app, ipcMain, frames, contents, window, calls, channel }
}

test('the nested official shared-texture main is not the desktop window factory', () => {
  const text = 'export function createDesktopSharedTextures() {}'
  assert.equal(adaptNativeDesktopSource('apps/desktop/src/shared-texture/main.ts', text), text)
})

test('only supported shells attach the native receiver and its matching Host channel', () => {
  const linux = fixture('linux')
  assert.equal(linux.frames, undefined)
  assert.deepEqual(linux.ipcMain.eventNames(), [])
  for (const platform of ['win32', 'darwin']) {
    const { app, frames, channel } = fixture(platform)
    assert.equal(frames.hostOptions.frameReceiverPath,
      join(app.getAppPath(), 'lib/native', platform + '-x64', 'frame-forwarding.node'))
    assert.deepEqual(frames.hostOptions.channels, [channel])
  }
})

test('acknowledgements are limited to the current product main frame and valid receipts', () => {
  const { ipcMain, contents, calls, frames } = fixture()
  const old = { sender: contents, senderFrame: contents.mainFrame }
  contents.mainFrame = {}
  const trusted = { sender: contents, senderFrame: contents.mainFrame }
  for (const event of [old, { ...trusted, sender: {} }, { ...trusted, senderFrame: null }]) {
    ipcMain.emit('imported', event, 1, {})
    ipcMain.emit('released', event, 1)
  }
  for (const bad of [0, -1, 1.5, '1', Infinity, NaN]) ipcMain.emit('released', trusted, bad)
  const result = { syncToken: 'synthetic' }
  ipcMain.emit('imported', trusted, 1, result)
  ipcMain.emit('released', trusted, 1)
  frames.detach()
  ipcMain.emit('released', trusted, 2)
  assert.deepEqual(calls, [['import', 1, result], ['release', 1]])
})

test('committed navigation, renderer loss, GPU loss and quit have separate lifetimes', async () => {
  const { app, contents, window, frames, calls } = fixture()
  contents.emit('will-navigate')
  contents.emit('did-navigate-in-page')
  app.emit('child-process-gone', {}, { type: 'Utility' })
  assert.deepEqual(calls, [])
  contents.emit('did-navigate')
  contents.emit('render-process-gone')
  app.emit('child-process-gone', {}, { type: 'GPU' })
  window.emit('closed')
  frames.detach()
  app.emit('child-process-gone', {}, { type: 'GPU' })
  await Promise.all([frames.disposeHost(), frames.disposeHost()])
  assert.deepEqual(calls, [['reset', undefined], ['reset', undefined], ['reset', { gpuProcessGone: true }],
    ['reset', undefined], ['dispose']])
})

const shell = process.env.EDUWORK_TEST_NATIVE_SHELL
test('the pinned Main channel reports GPU fallback and negotiates a native ingress', { skip: !shell }, async t => {
  const source = pathToFileURL(resolve(shell, 'src') + '/')
  const parentURL = pathToFileURL(resolve(process.env.EDUWORK_TEST_RUNTIME, 'package.json')).href
  const electron = 'data:text/javascript,export {}'
  const hooks = registerHooks({ resolve(id, context, next) {
    if (id === 'electron') return { url: electron, shortCircuit: true }
    if (id === 'zod' || id === '@deepseek-ai/dsh-util-values') return next(id, { ...context, parentURL })
    return next(id, context)
  } })
  t.after(() => hooks.deregister())
  let gpu = 'disabled'
  const app = Object.assign(new EventEmitter(), { getAppPath: () => resolve(shell),
    getGPUFeatureStatus: () => ({ gpu_compositing: gpu }) })
  t.mock.module(electron, { exports: { app, BrowserWindow: class {},
    sharedTexture: { subtle: { importSharedTexture() { assert.fail('Probe must not import a picture') } } } } })
  const { createDesktopSharedTextures } = await import(new URL('shared-texture/main.ts', source))
  const { DESKTOP_IPC } = await import(new URL('ipc.ts', source))
  const frames = connectDesktopFrames({ app, ipcMain: new EventEmitter(), ipc: DESKTOP_IPC,
    getWindow: () => undefined, owner: assert.fail, createDesktopSharedTextures })
  t.after(async () => { frames.detach(); await frames.disposeHost() })
  const child = { pid: process.pid, connected: true }
  const receive = frames.hostOptions.channels[0].attach(child, { stopping: () => false, fail: assert.fail })
  const query = requestId => new Promise(resolve => {
    child.send = (message, done) => { done(null); resolve(message.value) }
    assert.equal(receive({ type: 'shared-texture', requestId, request: { op: 'capabilities' } }), true)
  })
  assert.equal((await query(1)).reason, 'gpu-compositing-disabled')
  gpu = 'enabled'
  const ready = await query(2)
  assert.equal(ready.supported, true, ready.reason)
  assert.ok(ready.ingress.endpoint)
  assert.equal(ready.hop.addon, join(shell, 'lib/native', process.platform + '-' + process.arch, 'shared-texture-hop.node'))
})

test('the built Host wrapper forwards options and cleans up on a failed stop', { skip: !shell }, async t => {
  const source = pathToFileURL(resolve(shell, 'src') + '/')
  const { frames, calls } = fixture()
  const original = process.env.EDUWORK_PRODUCT_ROOT
  process.env.EDUWORK_PRODUCT_ROOT = resolve(shell, 'fixture-product')
  t.after(() => {
    if (original == null) delete process.env.EDUWORK_PRODUCT_ROOT
    else process.env.EDUWORK_PRODUCT_ROOT = original
  })
  let received
  t.mock.module(new URL('host-transport.mjs', source).href, { exports: {
    authenticate() {}, createDesktopSharedTextures() {},
    createHost(_node, _runtime, _project, options) {
      received = options
      return { async stop() { throw new Error('synthetic exit failure') } }
    },
  } })
  const { DesktopHostProcess } = await import(new URL('eduwork-host-process.mjs', source))
  const host = new DesktopHostProcess(process.execPath, 'profile', undefined, { frames })
  assert.equal(received.frameReceiverPath, frames.hostOptions.frameReceiverPath)
  assert.equal(received.channels[0], frames.hostOptions.channels[0])
  await assert.rejects(host.stop(), /synthetic exit failure/)
  assert.deepEqual(calls, [['dispose']])
})
