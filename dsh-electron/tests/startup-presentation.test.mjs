import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { shouldPresentMainWindow, startupLaunchMessage } from '../src/startup-presentation.mjs'
import { readMigrationLaunch, importLegacyData, writeMigrationHealth } from '../src/legacy-migration.mjs'
import { attachAppActivation, showDesktopWindows } from '../src/window-visibility.mjs'

const allowed = { presented: false, appHidden: false, startupFailure: false, quitting: false, recoveryActive: false, destroyed: false, startupWindowPresent: false }

test('initial presentation respects prior presentation, recovery and shutdown', () => {
  assert.equal(shouldPresentMainWindow(allowed), true)
  for (const key of Object.keys(allowed)) assert.equal(shouldPresentMainWindow({ ...allowed, [key]: true }), false, key)
})

function startupHarness({ root, settings = {}, argv = [], healthWrites = [] } = {}) {
  const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const progressStart = source.indexOf('function showStartupProgress(')
  const messageStart = source.indexOf('function showDesktopMessageBox(')
  const readyStart = source.indexOf('export async function desktopReady(')
  const readyEnd = source.indexOf('\n}\n', readyStart)
  const activationStart = source.indexOf('const activationWindows =')
  const activationEnd = source.indexOf('export function configureEduworkPaths()', activationStart)
  const retryStart = source.indexOf('function showRecoveryProgress(')
  const retryEnd = source.indexOf('export function cancelDesktopStartup()', retryStart)
  const recoveryStart = source.indexOf('export function prepareDesktopRecovery()')
  const recoveryEnd = source.indexOf('export async function showDesktopFailure(', recoveryStart)
  const prepareStart = source.indexOf('async function prepareDesktop()')
  const prepareEnd = source.indexOf('  if (!isAbsolute(paths.config))', prepareStart)
  const importStart = source.indexOf("  await writeMigrationHealth(migrationLaunch,'starting'", prepareEnd)
  const importEnd = source.indexOf('  if (!safeStorage.isEncryptionAvailable()', importStart)
  assert.ok(progressStart >= 0 && messageStart > progressStart && readyEnd > readyStart)
  assert.ok(prepareStart >= 0 && prepareEnd > prepareStart && importStart > prepareEnd && importEnd > importStart)
  class FakeWindow extends EventEmitter {
    static windows = []
    static getAllWindows() { return this.windows.filter(window => !window.destroyed) }
    constructor({ pet = false } = {}) {
      super()
      this.pet = pet; this.visible = false; this.destroyed = false; this.showCalls = 0; this.minimized = false; this.focused = false
      this.loading = false; this.messages = []
      this.webContents = Object.assign(new EventEmitter(), {
        isLoadingMainFrame: () => this.loading,
        send: (...args) => this.messages.push(args),
      })
      FakeWindow.windows.push(this)
    }
    show() { this.visible = true; this.showCalls++; this.emit('show') }
    hide() { this.visible = false }
    isVisible() { return this.visible }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.visible = false }
    isMinimized() { return this.minimized }
    restore() { this.minimized = false }
    focus() { this.focused = true }
  }
  const app = Object.assign(new EventEmitter(), { hidden: false, isHidden() { return this.hidden } })
  const build = new Function('BrowserWindow', 'app', 'contentUpdates', 'writeMigrationHealth', 'desktopPet', 'portableUpdates', 'showDesktopWindows',
    'readMigrationLaunch', 'importLegacyData', 'startupLaunchMessage', 'settings', 'paths', 'process',
    `let mainWindow, tray, mainWindowPresented = false, startupMessage = '', migrationLaunch = null, updateCompleted = false
    let quitting = false, desktopFailureShown = false, startupCancelled = false, flushCalls = 0, backgroundStarts = 0
    const softwareUpdates = { startBackground() { backgroundStarts += 1 } }
    const net = { isOnline: () => true }, powerMonitor = {}
    const isQuitting = () => quitting
    const desktopBootBrand = () => ({ name: 'Fixture', message: startupMessage })
    const lifecycle = { check() {} }, startupAppearance = () => ({})
    let flushPendingSettings = () => { flushCalls += 1 }
    ${source.slice(activationStart, activationEnd).replace('export ', '')}
    ${source.slice(retryStart, retryEnd)}
    ${source.slice(recoveryStart, recoveryEnd).replace('export ', '')}
    ${source.slice(progressStart, messageStart).replace('export ', '')}
    ${source.slice(readyStart, readyEnd + 2).replace('export ', '')}
    ${source.slice(prepareStart, prepareEnd)} }
    async function importStartupData() { ${source.slice(importStart, importEnd)} }
    return {
      setMain(window) { mainWindow = window; window.on('show', () => { mainWindowPresented = true }) },
      quit() { quitting = true },
      cancel() { startupCancelled = true },
      showStartupProgress, showHostStartupProgress, desktopReady, showDesktop, activationWindows,
      prepareLaunch: prepareDesktop, importStartupData,
      prepareDesktopRecovery, showRecoveryProgress, hideRecoveryProgress,
      flushCalls: () => flushCalls,
      backgroundStarts: () => backgroundStarts,
    }`)
  const harness = build(FakeWindow, app, { ready: async () => {} }, async (...args) => {
    healthWrites.push({ state: args[1], message: args[2] })
    return writeMigrationHealth(...args)
  }, { start() {}, owns: window => window.pet }, { action: () => Promise.resolve() }, showDesktopWindows,
    readMigrationLaunch, importLegacyData, startupLaunchMessage, settings,
    { root, home: root && join(root, 'data/fixture-electron/dsh') }, { platform: process.platform, argv })
  const main = new FakeWindow()
  harness.setMain(main)
  attachAppActivation({ app, windows: harness.activationWindows, platform: 'darwin' })
  return { harness, main, FakeWindow, app, activate: () => app.emit('activate') }
}

// Execute the production preparation/display and import/health stages with real
// handshake files. Configuration and Host setup between the stages are outside
// this regression; no desktop or user profile is launched.
for (const kind of [null, 'electron-update-v1', 'legacy-wails-v1', 'wails-host-v1']) {
  test(`startup copy matches the actual launch: ${kind ?? 'ordinary launch'}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eduwork-launch-hint-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const settings = { productVersion: '0.4.15', distribution: 'fixture' }
    const transaction = join(root, 'data/state/updates/transactions', settings.productVersion)
    const health = join(transaction, 'health.ok'), handoff = join(transaction, 'migration.json')
    const target = join(root, 'data/fixture-electron/dsh')
    await mkdir(transaction, { recursive: true })
    const migrating = kind === 'legacy-wails-v1' || kind === 'wails-host-v1'
    let argv = kind ? ['--update-health-file', health] : [], sourceHome
    if (migrating) {
      sourceHome = join(root, kind === 'wails-host-v1' ? 'data/fixture-wails/dsh' : 'data/dsh')
      await mkdir(join(sourceHome, 'sessions'), { recursive: true })
      await writeFile(join(sourceHome, 'sessions/history.json'), 'synthetic history')
      await writeFile(handoff, JSON.stringify({ schemaVersion: 1, kind, version: settings.productVersion,
        distribution: settings.distribution, sourceHome }))
      argv.push('--eduwork-migration', handoff)
    } else {
      await mkdir(target, { recursive: true })
      await writeFile(join(target, 'keep.txt'), 'existing data')
    }
    const healthWrites = [], { harness, main } = startupHarness({ root, settings, argv, healthWrites })
    await harness.prepareLaunch()
    if (!kind) assert.equal(main.messages.length, 0)
    harness.showHostStartupProgress()
    const message = migrating ? '正在迁移旧版历史数据…'
      : kind ? '正在完成更新，启动本地服务…' : '正在启动本地服务…'
    assert.equal(main.messages.at(-1)[1].message, message)
    await harness.importStartupData()
    if (kind) assert.equal(healthWrites[0].message, message, 'Updater progress must describe the same operation as BootPage')
    if (migrating) {
      assert.equal(await readFile(join(target, 'sessions/history.json'), 'utf8'), 'synthetic history')
      assert.equal(await readFile(join(sourceHome, 'sessions/history.json'), 'utf8'), 'synthetic history')
      assert.equal(JSON.parse(await readFile(health, 'utf8')).state, 'importing')
    } else {
      assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'existing data')
      await assert.rejects(readFile(join(target, '.eduwork-migration.json')), { code: 'ENOENT' })
      if (kind) assert.equal(JSON.parse(await readFile(health, 'utf8')).state, 'starting')
      else await assert.rejects(readFile(health), { code: 'ENOENT' })
    }
    await harness.desktopReady()
    assert.equal(main.messages.at(-1)[1].message, '')
    if (kind) assert.equal(await readFile(health, 'utf8'), 'ok\n')
  })
}

// This covers the display guard after a delayed announcement, not the full prepareDesktop transaction.
test('a delayed progress announcement after cancellation does not present the boot page', async () => {
  const { harness, main } = startupHarness()
  let release
  const read = new Promise(resolve => { release = resolve })
  const announced = read.then(() => harness.showStartupProgress('正在迁移旧版历史数据…'))
  harness.cancel()
  release()
  await announced
  assert.equal(main.messages.length, 0, 'Cancellation during the read must suppress the late boot-brand')
  assert.equal(main.showCalls, 0, 'Cancellation during the read must not present the window')
  assert.equal(harness.showDesktop(), false)
})

test('preparation progress does not present a window while the application is hidden', { skip: process.platform !== 'darwin' }, () => {
  const { harness, main, app } = startupHarness()
  app.hidden = true
  harness.showStartupProgress('download')
  assert.equal(main.messages.at(-1)[1].message, 'download')
  assert.equal(main.showCalls, 0)
  app.hidden = false
  harness.showDesktop()
  assert.equal(main.visible, true)
  assert.equal(main.focused, true)
})

test('preparation uses the main BootPage and clears its status without presenting it again', async () => {
  const { harness, main, FakeWindow } = startupHarness()
  harness.showStartupProgress('download')
  assert.equal(main.visible, true)
  assert.equal(main.messages.at(-1)[1].message, 'download')
  harness.showStartupProgress('migration')
  assert.equal(main.messages.at(-1)[1].message, 'migration')
  assert.equal(main.showCalls, 1)
  assert.equal(FakeWindow.windows.length, 1)
  main.hide()
  await harness.desktopReady()
  assert.equal(main.messages.at(-1)[1].message, '')
  assert.equal(main.visible, false)
  assert.equal(main.showCalls, 1)
  assert.equal(harness.flushCalls(), 1)
  assert.equal(harness.backgroundStarts(), 1)
})

test('Host startup presents the existing BootPage with a generic hint', () => {
  const { harness, main } = startupHarness()
  harness.showHostStartupProgress()
  assert.equal(main.visible, true)
  assert.equal(main.showCalls, 1)
  assert.equal(main.messages.at(-1)[1].message, '正在启动本地服务…')
})

test('a repeated launch restores the BootPage while the Host starts', () => {
  const { harness, main } = startupHarness()
  harness.showHostStartupProgress()
  assert.ok(harness.activationWindows().includes(main))
})

test('a stage hint set while the BootPage loads outranks the later Host hint', () => {
  const { harness, main } = startupHarness()
  main.loading = true
  harness.showStartupProgress('download')
  harness.showHostStartupProgress()
  main.webContents.emit('did-finish-load')
  assert.equal(main.messages.at(-1)[1].message, 'download')
  assert.equal(main.showCalls, 1)
})

test('the generic Host hint never overwrites or resurfaces stage-specific progress', async () => {
  const { harness, main } = startupHarness()
  harness.showHostStartupProgress()
  harness.showStartupProgress('download')
  harness.showHostStartupProgress()
  assert.equal(main.messages.at(-1)[1].message, 'download')
  harness.showStartupProgress('migration')
  harness.showHostStartupProgress()
  assert.equal(main.messages.at(-1)[1].message, 'migration')
  assert.equal(main.showCalls, 1)
  await harness.desktopReady()
  assert.equal(main.messages.at(-1)[1].message, '')
})

test('Host readiness does not resurface a window hidden after the BootPage appeared', async () => {
  const { harness, main } = startupHarness()
  harness.showHostStartupProgress()
  main.hide()
  await harness.desktopReady()
  assert.equal(main.visible, false)
  assert.equal(main.showCalls, 1)
})

test('the generic Host hint presents after the native entry loaded the BootPage', () => {
  const { harness, main } = startupHarness()
  // A following main-frame navigation can keep isLoadingMainFrame() true after
  // loadURL resolves; the Host hint must not wait for another finish event.
  main.loading = true
  harness.showHostStartupProgress()
  assert.equal(main.visible, true)
  assert.equal(main.showCalls, 1)
  assert.equal(main.messages.at(-1)[1].message, '正在启动本地服务…')
})

test('a late preparation message preserves a main window the user already hid', () => {
  const { harness, main } = startupHarness()
  main.show(); main.hide()
  harness.showStartupProgress('download')
  assert.equal(main.visible, false)
  assert.equal(main.showCalls, 1)
})

for (const stop of ['none', 'quit', 'recovery', 'destroy']) {
  test(`preparation waits for document load and respects ${stop}`, () => {
    const { harness, main } = startupHarness()
    main.loading = true
    harness.showStartupProgress('download')
    assert.equal(main.visible, false)
    if (stop === 'quit') harness.quit()
    if (stop === 'recovery') harness.prepareDesktopRecovery()
    if (stop === 'destroy') main.destroy()
    main.webContents.emit('did-finish-load')
    assert.equal(main.showCalls, stop === 'none' ? 1 : 0)
  })
}

for (const entry of ['Dock', 'relaunch']) {
  test(`${entry} restores preparation in the same main window and excludes the pet`, async () => {
    const { harness, main, FakeWindow, activate } = startupHarness()
    const pet = new FakeWindow({ pet: true })
    const restore = entry === 'Dock' ? activate : harness.showDesktop
    restore()
    assert.equal(main.visible, false)
    harness.showStartupProgress('download')
    main.hide(); main.minimized = true
    restore()
    assert.equal(main.visible, true)
    assert.equal(main.minimized, false)
    assert.equal(main.focused, true)
    await harness.desktopReady()
    assert.equal(main.showCalls, 2)
    assert.equal(pet.visible, false)
  })
}

test('Dock and repeated launches restore the main window only while a recovery download is active', () => {
  const { harness, main, activate } = startupHarness()
  harness.showStartupProgress('initial download')
  harness.prepareDesktopRecovery()
  harness.showStartupProgress('late startup progress')
  assert.equal(harness.showDesktop(), false)
  assert.equal(main.visible, false)
  harness.showRecoveryProgress('retry download')
  for (const restore of [activate, harness.showDesktop]) {
    main.hide(); main.minimized = true
    restore()
    assert.equal(main.minimized, false)
    assert.equal(main.visible, true)
    assert.equal(main.focused, true)
  }
  harness.hideRecoveryProgress()
  assert.equal(harness.showDesktop(), false)
  assert.equal(main.visible, false)
})
