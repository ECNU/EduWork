import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DesktopExit } from '../src/desktop-exit.mjs'
import { updateCoordinator } from '../src/update-coordinator.mjs'
import { DesktopLifecycle } from '../src/lifecycle.mjs'
import { DesktopDirectoryPicker } from '../src/directory-picker.mjs'
import { EventEmitter } from 'node:events'

for (const mode of ['installed', 'portable', 'retry', 'quit']) {
  test('Host stopping follows state transitions through final quit: ' + mode, async () => {
    const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
    const code = source.slice(source.indexOf('function cancelDesktopStartup'), source.indexOf('export function hasPendingContentTrial'))
    const events = [], lifecycle = new DesktopLifecycle()
    const window = { isDestroyed: () => false, webContents: { send: (_, reason) => events.push(reason) } }
    const exit = new DesktopExit({ confirm: async () => true, close: () => stop(), quit() {}, failed: assert.fail })
    const { stop, notify } = new Function('desktopExit', 'lifecycle', 'mainWindow', 'WORKBENCH_IPC',
      'directoryPicker', 'contentUpdates', 'productUpdateObserver', 'taskbar', 'desktopPet', 'taskNotifications', 'tray', 'sparkleInstalling',
      code.replace('export async', 'async') + ';return { stop: stopDesktopForExit, notify: notifyHostStopping }')(
      exit, lifecycle, window, { hostStopping: 'eduwork:host-stopping' }, { close() {} }, null,
      { dispose() {}, invalidate() {} }, { update() {} }, null, null, null, false)
    let refuse = mode === 'retry'
    lifecycle.trackHost({ updateTasks: async action => action === 'lock' && refuse, stop: () => events.push('host') })
    lifecycle.trackBridge({ close: () => events.push('bridge') })
    const install = () => exit.prepareInstaller(() => stop({ beforeInstall: true, requireGraceful: true }), assert.fail)
    if (refuse) {
      await assert.rejects(install(), { preparationFailure: 'tasks-changed' })
      refuse = false
    }
    if (mode === 'portable') {
      notify('install')
      exit.handoff()
    } else if (mode !== 'quit') await install()
    await exit.request()
    assert.deepEqual(events, [...(mode === 'retry' ? ['install', null] : []),
      mode === 'quit' ? 'quit' : 'install', 'host', 'bridge'])
  })
}

for (const failure of ['tasks-changed', 'tasks-unavailable', 'redownload']) {
  test(`rejected install (${failure}) restores IPC and directory selection before retry`, async () => {
    const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
    const code = source.slice(source.indexOf('function cancelDesktopStartup'), source.indexOf('export function hasPendingContentTrial'))
    const events = [], lifecycle = new DesktopLifecycle(), exit = new DesktopExit({ failed: assert.fail })
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isMinimized: () => false, show() {}, focus() {},
      webContents: Object.assign(new EventEmitter(), { send: (channel, value) => {
        assert.equal(channel, 'eduwork:host-stopping')
        events.push(value)
      } }),
    })
    const picker = new DesktopDirectoryPicker({ getWindow: () => window,
      showOpenDialog: async () => ({ canceled: false, filePaths: ['chosen'] }) })
    const stop = new Function('directoryPicker', 'lifecycle', 'desktopExit', 'mainWindow', 'contentUpdates', 'productUpdateObserver', 'WORKBENCH_IPC',
      code.replace('export async', 'async') + ';return stopDesktopForExit')(
      picker, lifecycle, exit, window, { close: () => events.push('close') },
      { invalidate: () => events.push('invalidate') }, { hostStopping: 'eduwork:host-stopping' })
    let retry = false
    lifecycle.trackHost({
      async updateTasks(action) {
        events.push(action)
        if (action !== 'lock' || retry) return false
        if (failure === 'tasks-unavailable') throw Error('unavailable')
        return failure === 'tasks-changed'
      },
      stop() { assert.equal(picker.disposed, true); events.push('stop') },
    })
    const install = () => exit.prepareInstaller(() => stop({ beforeInstall: true, requireGraceful: true,
      verifyPackage() { if (!retry && failure === 'redownload') throw Object.assign(Error('gone'), { redownload: true }) },
    }), assert.fail)
    await assert.rejects(install(), error => failure === 'redownload' ? error.redownload : error.preparationFailure === failure)
    assert.equal(await picker.pick(), 'chosen')
    assert.deepEqual(events, ['install', 'lock', 'unlock', 'invalidate', null])
    assert.equal(exit.installerOwnsQuit, false)
    retry = true
    await install()
    assert.deepEqual(events.slice(5), ['install', 'lock', 'close', 'stop'])
    assert.equal(exit.installerOwnsQuit, true)
  })
}

test('installed update stops the Host before installer handoff without awaiting its own queue', { timeout: 500 }, async () => {
  const events = [], lifecycle = new DesktopLifecycle()
  let operation, quitRequest
  const exit = new DesktopExit({ confirm: assert.fail, close: () => lifecycle.close(), relaunch: assert.fail,
    quit() {}, failed: assert.fail })
  lifecycle.trackHost({ async updateTasks(action) { assert.equal(action, 'lock'); return false },
    async stop(requireGraceful) { assert.equal(requireGraceful, true); events.push('host stopped') } })
  lifecycle.trackBridge({ async close() { await operation; events.push('update bridge closed') } })
  const coordinator = updateCoordinator({ beforeInstall: async () => { events.push('confirm'); return true },
    content: { snapshot: () => ({}) }, software: { async action() {
      await exit.prepareInstaller(() => lifecycle.prepareUpdateStop(false), assert.fail)
      assert.equal(exit.installerOwnsQuit, true)
      events.push('quitAndInstall')
      quitRequest = exit.request()
      return {}
    } } })
  operation = coordinator.action('install-update')
  await operation
  await quitRequest
  assert.deepEqual(events, ['confirm', 'host stopped', 'quitAndInstall', 'update bridge closed'])
})

for (const updateFirst of [false, true]) {
  test(`ordinary quit and installer share one stop (update first: ${updateFirst})`, { timeout: 500 }, async () => {
    const lifecycle = new DesktopLifecycle(), stopStarted = Promise.withResolvers(), stopFinished = Promise.withResolvers()
    const lockStarted = Promise.withResolvers(), lockGranted = Promise.withResolvers(), stops = [], failures = []
    lifecycle.trackHost({
      async updateTasks(action) {
        if (action === 'lock') { lockStarted.resolve(); await lockGranted.promise }
        return false
      },
      async stop(requireGraceful) { stops.push(requireGraceful); stopStarted.resolve(); await stopFinished.promise },
    })
    const exit = new DesktopExit({ confirm: async () => true, close: () => lifecycle.close(),
      relaunch: assert.fail, quit() {}, failed: failure => failures.push(failure) })
    let installerStarts = 0
    const install = (async () => {
      await exit.prepareInstaller(() => lifecycle.prepareUpdateStop(false))
      installerStarts++
    })()
    const result = Promise.allSettled([install])
    await lockStarted.promise
    if (updateFirst) { lockGranted.resolve(); await stopStarted.promise }
    const quit = exit.request()
    await stopStarted.promise
    lockGranted.resolve()
    stopFinished.resolve()
    await quit
    const [outcome] = await result
    assert.equal(outcome.status, updateFirst ? 'fulfilled' : 'rejected')
    assert.equal(installerStarts, updateFirst ? 1 : 0)
    assert.equal(exit.installerOwnsQuit, updateFirst)
    assert.deepEqual(stops, [updateFirst])
    assert.equal(failures.length, updateFirst ? 0 : 1)
  })
}

test('installed update runs task inspection and quit confirmation before stopping Host, without any HTTP drain detour', { timeout: 500 }, async () => {
  const events = [], lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({
    async updateTasks(action) { events.push(action); return false },
    async stop(requireGraceful) { assert.equal(requireGraceful, true); events.push('host stopped') },
  })
  const exit = new DesktopExit({ confirm: assert.fail, close: () => lifecycle.close(), relaunch: assert.fail,
    quit() {}, failed: assert.fail })
  const coordinator = updateCoordinator({
    content: { snapshot: () => ({}) },
    software: {
      async action(action) {
        assert.equal(action, 'install-update')
        const active = await lifecycle.updateTasks('inspect')
        events.push('confirm')
        await exit.prepareInstaller(() => lifecycle.prepareUpdateStop(active), assert.fail)
        events.push('quitAndInstall')
        return { phase: 'installing' }
      },
    },
  })
  const response = await coordinator.action('install-update')
  assert.equal(response.phase, 'installing')
  assert.deepEqual(events, ['inspect', 'confirm', 'lock', 'host stopped', 'quitAndInstall'])
})

test('late installer failure releases quit ownership and allows recovery to restart the desktop once', async () => {
  const failures = [], recoveries = [], launches = []
  const exit = new DesktopExit({ confirm: async () => true, close: async () => {}, relaunch: () => launches.push('restart'),
    quit() {}, failed: error => failures.push(error) })
  await exit.prepareInstaller(async () => {}, assert.fail)
  const failure = Error('installer launch failed')
  exit.installFailed(failure, error => recoveries.push(error))
  exit.installFailed(failure, assert.fail)
  assert.equal(exit.installerOwnsQuit, false)
  assert.deepEqual(failures, [failure])
  assert.deepEqual(recoveries, [failure])
  await exit.restart()
  assert.deepEqual(launches, ['restart'])
})

test('failed Host stop reports recovery and never hands off to the installer', async () => {
  const error = Error('Synthetic Host stop failure'), failures = []
  const exit = new DesktopExit({ confirm: assert.fail, close: assert.fail, relaunch: assert.fail, quit: assert.fail,
    failed: failure => failures.push(failure) })
  const recoveries = []
  const lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({ async stop() { throw error } })
  const install = async () => {
    await exit.prepareInstaller(() => lifecycle.stopHosts(), failure => recoveries.push(failure))
    assert.fail('quitAndInstall must not run')
  }
  await assert.rejects(install(), { errors: [error] })
  assert.deepEqual(recoveries, [exit.failure])
  assert.deepEqual(failures, [exit.failure])
  assert.equal(exit.installerOwnsQuit, false)
  assert.equal(exit.complete, false)
})

test('an update task that starts after confirmation unlocks the Host, classifies tasks-changed, and never triggers fatal recovery', async () => {
  const events = [], lifecycle = new DesktopLifecycle(), recoveries = [], failures = []
  const exit = new DesktopExit({ confirm: assert.fail, close: assert.fail, relaunch: assert.fail, quit: assert.fail,
    failed: error => failures.push(error) })
  lifecycle.trackHost({
    async updateTasks(action) { events.push(action); return action === 'lock' },
    async stop() { events.push('stop') },
  })
  await assert.rejects(
    exit.prepareInstaller(() => lifecycle.prepareUpdateStop(false), error => recoveries.push(error)),
    error => error.preparationFailure === 'tasks-changed' && /New tasks started/.test(error.message),
  )
  assert.deepEqual(events, ['lock', 'unlock'])
  assert.equal(lifecycle.hostStop, undefined)
  assert.deepEqual(recoveries, [])
  assert.deepEqual(failures, [])
  assert.equal(exit.failure, undefined)
  assert.equal(exit.installerOwnsQuit, false)
})

test('update installation requires a graceful Host stop', async () => {
  const events = [], lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({
    async updateTasks(action) { events.push(action); return false },
    async stop(requireGraceful) { events.push(['stop', requireGraceful]); },
  })
  await lifecycle.prepareUpdateStop(false)
  assert.deepEqual(events, ['lock', ['stop', true]])
})

test('a forced Host termination blocks installer handoff and unlocks when possible', async () => {
  const events = [], lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({
    async updateTasks(action) { events.push(action); return false },
    async stop(requireGraceful) { events.push(['stop', requireGraceful]); throw Error('forced termination') },
  })
  await assert.rejects(lifecycle.prepareUpdateStop(false), error => error instanceof AggregateError && /forced termination/.test(error.errors[0].message))
  assert.deepEqual(events, ['lock', ['stop', true], 'unlock'])
})

test('a Host without shutdown-complete blocks installer handoff', async () => {
  const lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({
    async updateTasks() { return false },
    async stop(requireGraceful) {
      assert.equal(requireGraceful, true)
      throw Error('shutdown was not acknowledged')
    },
  })
  await assert.rejects(lifecycle.prepareUpdateStop(false), error => error instanceof AggregateError && /shutdown was not acknowledged/.test(error.errors[0].message))
})

test('an unavailable Host task inspection cannot authorize installer handoff', async () => {
  const lifecycle = new DesktopLifecycle()
  lifecycle.trackHost({ updateTasks: async () => { throw Error('Host unavailable') }, stop: assert.fail })
  await assert.rejects(lifecycle.updateTasks('inspect'), /Host unavailable/)
})

test('installed updates require a successful Host task inspection before quit confirmation', async () => {
  const { startInstalledUpdates } = await import('../src/installed-updates.mjs')
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const resourcesPath = await mkdtemp(join(tmpdir(), 'eduwork-preflight-'))
  try {
    await writeFile(join(resourcesPath, 'app-update.yml'), 'provider: github\n')
    for (const message of ['Host inspection unavailable', 'Host inspection timed out']) {
      const calls = []
      const lifecycle = new DesktopLifecycle()
      lifecycle.trackHost({ async updateTasks(action) { calls.push(action); throw Error(message) }, stop: assert.fail })
      class Coordinator {
        state = { phase: 'ready', version: '1.0.1' }
        constructor(_publish, beforeRestart) { this.beforeRestart = beforeRestart }
        async install() { await this.beforeRestart() }
        dispose() {}
      }
      const backend = startInstalledUpdates({
        app: { isPackaged: true }, resourcesPath, version: '1.0.0', policy: 'stable', platform: 'linux',
        Coordinator,
        inspectTasks: () => lifecycle.updateTasks('inspect'),
        confirmInstall: async () => { calls.push('confirm'); return true },
        stopBeforeInstall: assert.fail,
      })
      await assert.rejects(backend.action('install-update'), { message })
      assert.deepEqual(calls, ['inspect'])
      await backend.close()
    }
    const portableCalls = []
    const portable = updateCoordinator({
      content: { snapshot: () => ({}) },
      beforeInstall: async () => { portableCalls.push('confirm'); return false },
      software: { async action(action) { portableCalls.push(action); return {} } },
    })
    await portable.action('install-update')
    assert.deepEqual(portableCalls, ['confirm', 'status'])
  } finally {
    await rm(resourcesPath, { recursive: true, force: true })
  }
})

test('immediate teardown defers the final quit beyond the native event microtasks', async () => {
  let closed, quit = false
  const cleanup = new Promise(resolve => { closed = resolve })
  const exit = new DesktopExit({ confirm: async () => true, close: async () => closed(),
    relaunch: assert.fail, quit: () => { quit = true }, failed: assert.fail })
  const pending = exit.request()
  await cleanup
  await Promise.resolve()
  assert.equal(quit, false)
  await pending
  assert.equal(quit, true)
})

test('cancelling a restart does not register a later surprise relaunch', async () => {
  const calls = []; let approve = false
  const exit = new DesktopExit({ confirm: async () => approve, close: async () => calls.push('close'),
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: assert.fail })
  exit.restart(); await exit.request()
  assert.deepEqual(calls, ['quit']); assert.equal(exit.complete, false)
  assert.equal(exit.closing, false)
  approve = true; await exit.request()
  assert.deepEqual(calls, ['quit', 'close', 'quit'])
})

test('installation approval precedes the helper handoff and is never requested twice', async () => {
  const calls = []
  const confirm = async () => { calls.push('confirm'); return true }
  const exit = new DesktopExit({ confirm, close: async () => calls.push('close'), relaunch: assert.fail,
    quit: () => calls.push('quit'), failed: assert.fail })
  const coordinator = updateCoordinator({ version: '0.0.0', beforeInstall: confirm,
    content: { snapshot: () => ({}), close: async () => {} },
    software: { action: async action => { calls.push(action); if (action === 'install-update') exit.handoff(); return {} } } })
  await coordinator.action('install-update'); await exit.request()
  assert.deepEqual(calls, ['confirm', 'install-update', 'quit', 'close', 'quit'])
  assert.equal(exit.complete, true)
})

test('a cancelled installation never starts the helper; concurrent quit requests join cleanup', async () => {
  const actions = []
  const coordinator = updateCoordinator({ beforeInstall: async () => false,
    content: { snapshot: () => ({}) }, software: { action: async action => { actions.push(action); return {} } } })
  await coordinator.action('install-update'); assert.deepEqual(actions, ['status'])
  let release; let closes = 0
  const exit = new DesktopExit({ confirm: async () => true, close: () => { closes++; return new Promise(resolve => { release = resolve }) },
    relaunch: assert.fail, quit: () => {}, failed: assert.fail })
  const pending = exit.request(); assert.equal(exit.request(), pending)
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closes, 1)
  assert.equal(exit.closing, true)
  exit.restart() // A late callback cannot change an accepted exit into a restart.
  release(); await pending; assert.equal(exit.complete, true)
})

test('an approved quit completes with a logged failure even when service cleanup fails', async () => {
  const calls = [], error = Error('Synthetic cleanup failure'); let recorded
  const exit = new DesktopExit({ confirm: async () => true, close: async () => { calls.push('close'); throw error },
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: failure => { recorded = failure } })
  await exit.request()
  assert.equal(recorded, error)
  assert.equal(exit.failure, error)
  assert.equal(exit.complete, true)
  assert.deepEqual(calls, ['close', 'quit'])
})

test('an installer handoff completes even when service cleanup fails', async () => {
  const calls = [], error = Error('Synthetic Host stop failure')
  const exit = new DesktopExit({ confirm: assert.fail, close: async () => { calls.push('close'); throw error },
    relaunch: assert.fail, quit: () => calls.push('quit'), failed: () => {} })
  exit.handoff()
  await exit.request()
  assert.equal(exit.complete, true)
  assert.equal(calls.filter(value => value === 'quit').length, 2)
})

test('an installer handoff during a failed strict restart still completes the quit', async () => {
  const calls = [], error = Error('Synthetic Host stop failure')
  let rejectClose, startedClose
  const started = new Promise(resolve => { startedClose = resolve })
  const exit = new DesktopExit({ confirm: async () => true,
    close: () => { startedClose(); return new Promise((_, reject) => { rejectClose = reject }) },
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: failure => calls.push(failure) })
  const restart = exit.restart({ strict: true })
  await started
  exit.handoff()
  rejectClose(error)
  await restart
  assert.equal(exit.complete, true)
  assert.equal(exit.failure, error)
  assert.equal(calls.includes('relaunch'), false)
  assert.equal(calls.filter(value => value === 'quit').length, 3)
})

test('a strict restart requires a confirmed stop and does not poison a later normal exit', async () => {
  const calls = [], error = Error('Synthetic cleanup failure')
  let fail = true
  const exit = new DesktopExit({ confirm: async () => true,
    close: async () => { calls.push('close'); if (fail) throw error },
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: () => {} })
  await exit.restart({ strict: true })
  assert.equal(exit.complete, false)
  assert.equal(exit.failure, error)
  assert.equal(calls.includes('relaunch'), false)
  fail = false
  await exit.request()
  assert.equal(exit.complete, true)
  assert.equal(calls.includes('relaunch'), false, 'A failed strict restart must not retain a relaunch request')
})

test('a confirmation failure keeps the process running without cleanup or quit', async () => {
  const calls = [], error = Error('Synthetic quit dialog failure'); let recorded
  const exit = new DesktopExit({ confirm: async () => { throw error },
    close: async () => calls.push('close'), relaunch: () => calls.push('relaunch'),
    quit: () => calls.push('quit'), failed: failure => { recorded = failure } })
  await exit.request()
  assert.equal(recorded, error)
  assert.equal(exit.complete, false)
  assert.equal(exit.closing, false)
  assert.equal(exit.pending, undefined)
  assert.deepEqual(calls, [], 'A rejected confirmation must not run cleanup or quit')
})

test('an approved pending quit keeps its baseline outcome while a strict restart waits', async () => {
  const calls = []
  const exit = new DesktopExit({ confirm: async () => true,
    close: async () => { calls.push('close'); throw Error('Synthetic bridge cleanup failure') },
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: () => {} })
  const pending = exit.request()
  const restarting = exit.restart({ strict: true })
  await pending
  assert.equal(exit.complete, true, 'The approved ordinary quit completes with baseline semantics')
  assert.equal(calls.includes('relaunch'), false, 'The waiting strict restart must not relaunch the approved quit')
  await restarting
  assert.equal(calls.includes('relaunch'), false)
})

test('a strict restart waits for a pending quit and does not leak into the next exit', async () => {
  let confirmations = 0, recorded
  const calls = []
  const exit = new DesktopExit({ confirm: async () => ++confirmations > 1,
    close: async () => { calls.push('close'); throw Error('Synthetic cleanup failure') },
    relaunch: () => calls.push('relaunch'), quit: () => calls.push('quit'), failed: error => { recorded = error } })
  const pending = exit.request()
  const restarting = exit.restart({ strict: true })
  await pending
  assert.equal(exit.complete, false)
  assert.equal(calls.includes('relaunch'), false, 'A cancelled quit must not relaunch')
  // The declined quit releases the strict restart; its cleanup failure stays strict.
  await restarting
  assert.equal(exit.complete, false)
  assert.equal(recorded.message, 'Synthetic cleanup failure')
  assert.equal(calls.includes('relaunch'), false)
  // A later normal exit is not poisoned by the strict attempt.
  await exit.request()
  assert.equal(exit.complete, true)
  assert.equal(calls.includes('relaunch'), false)
})

test('native updater termination uses the normal quit guard and cancellation permits a later retry', async () => {
  const calls=[];let approve=false
  const exit=new DesktopExit({confirm:async()=>{calls.push('confirm');return approve},
    close:async()=>calls.push('close'),quit:()=>calls.push('quit'),relaunch:assert.fail,failed:assert.fail})
  const coordinator=updateCoordinator({content:{snapshot:()=>({})},
    software:{action:async action=>{if(action==='install-update')await exit.request();return {}}}})
  await coordinator.action('install-update')
  assert.deepEqual(calls,['confirm']);assert.equal(exit.complete,false)
  approve=true;await coordinator.action('install-update')
  assert.deepEqual(calls,['confirm','confirm','close','quit']);assert.equal(exit.complete,true)
})
