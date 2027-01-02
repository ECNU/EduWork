import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { createProductUpdateObserver } from '../src/update-observer.mjs'
import { startInstalledUpdates } from '../src/installed-updates.mjs'
import { createWorkbenchUpdateHandler } from '../src/update-workbench.mjs'
import { candidate040 } from '../../scripts/dsh040/desktop-inputs.mjs'
import { pinnedDshDirectory } from '../../scripts/pinned-dsh-contract.mjs'
import test from 'node:test'
import { adaptNativeDesktopSource } from '../scripts/native-desktop-source.mjs'

const candidateRoot = process.env.EDUWORK_DSH040_UPSTREAM
const inputDirectory = candidateRoot ? candidate040 : pinnedDshDirectory
const upstreamRoot = candidateRoot || (process.env.EDUWORK_TEST_UPSTREAM ?? 'D:/Workspace/EduWork/upstream/dsh')
const upstream = file => import(pathToFileURL(join(upstreamRoot, 'apps/desktop/src', file)))

async function loadCoordinator() {
  const file = 'apps/desktop/src/update-coordinator.ts'
  const source = adaptNativeDesktopSource(file, await readFile(join(upstreamRoot, file), 'utf8'))
  assert.doesNotMatch(source, /无法读取已下载的安装包/, 'upstream coordinator patch must stay locale-neutral')
  // Run the locked coordinator outside Electron with the platform and update feed fixed.
  const discardFile = 'apps/desktop/src/updates/electron-updater/discard.ts'
  const discard = adaptNativeDesktopSource(discardFile, await readFile(join(upstreamRoot, discardFile), 'utf8'))
    .replace(/^import .* from '(electron|.*update-cleanup-log.ts)'$/gm, '')
  const js = stripTypeScriptTypes(source.slice(source.indexOf('export class DesktopUpdateCoordinator')), { mode: 'transform' })
  const { DesktopUpdateCoordinator } = await import(`data:text/javascript,${encodeURIComponent(`
    ${source.match(/^import .* from 'node:fs'$/m)[0]}
    const autoUpdater = null
    ${stripTypeScriptTypes(discard)}
    const valid = Boolean, gt = (a, b) => a > b
    class DesktopUpdatePreparationError extends Error {
      constructor(kind, message, technicalDetails) { super(message); this.kind = kind; this.technicalDetails = technicalDetails }
    }
    const downloadFailureDetails = () => ({})
    import { selectUpdateChannel } from '${pathToFileURL(join(upstreamRoot, 'apps/desktop/src/updates/electron-updater/channel.ts'))}'
    ${js}`)}`)
  return DesktopUpdateCoordinator
}

test('an invalid Linux AppImage package also resets to available before quit confirmation so it can be redownloaded', async t => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'eduwork-appimage-missing-'))
  t.after(() => rm(resourcesPath, { recursive: true, force: true }))
  await writeFile(join(resourcesPath, 'app-update.yml'), 'provider: github\n')
  const DesktopUpdateCoordinator = await loadCoordinator()
  const version = '0.5.2', events = []
  const pending = join(resourcesPath, 'pending')
  await mkdir(pending)
  const downloadedUpdateHelper = { _file: join(pending, 'missing.AppImage'), _downloadedFileInfo: {}, cacheDirForPendingUpdate: pending }
  const path = join(resourcesPath, 'EduWork.AppImage')
  const previous = process.env.APPIMAGE
  t.after(() => { if (previous === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = previous })
  process.env.APPIMAGE = path
  await writeFile(path, 'old', { mode: 0o755 })
  const bytes = '0123456789'
  const appImageUpdater = Object.assign(new EventEmitter(), {
    installerPath: join(pending, 'missing.AppImage'),
    downloadedUpdateHelper,
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version } } },
    async downloadUpdate() {
      this.emit('update-downloaded', { version, downloadedFile: this.installerPath, files: [{ size: 10, sha2: createHash('sha256').update(bytes).digest('hex') }] })
      return [this.installerPath]
    },
    quitAndInstall() { events.push('install') },
  })
  const backend = startInstalledUpdates({
    app: { isPackaged: true }, resourcesPath, version: '0.5.1', policy: 'stable',
    platform: 'linux', image: { path, stat: await lstat(path) },
    updater: appImageUpdater, appImageUpdater, Coordinator: DesktopUpdateCoordinator,
    inspectTasks: async () => { events.push('inspect'); return false },
    confirmInstall: async () => { events.push('confirm'); await rm(appImageUpdater.installerPath); return true },
    stopBeforeInstall: async () => { events.push('stop') },
  })
  t.after(() => backend.close())
  await backend.action('check-updates')
  await backend.action('download-update')
  for (let i = 0; i < 20 && (await backend.action('status')).update.state !== 'ready'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await backend.action('status')).update.state, 'ready')
  const retry = await backend.action('install-update')
  assert.deepEqual(events, [])
  assert.equal(retry.update.state, 'available')
  assert.match(retry.update.error, /重新下载/)
  assert.equal(downloadedUpdateHelper._file, null)
  await writeFile(appImageUpdater.installerPath, bytes, { mode: 0o755 })
  await writeFile(join(pending, 'update-info.json'), '{}')
  await backend.action('download-update')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await backend.action('status')).update.state, 'ready')
  const vanished = await backend.action('install-update')
  assert.deepEqual(events, ['inspect', 'confirm'])
  assert.equal(vanished.update.state, 'available')
  assert.match(vanished.update.error, /重新下载/)
  assert.deepEqual(await readdir(pending), [])
  assert.equal((await readdir(resourcesPath)).some(name => name.endsWith('.bak')), false)
})

test('a vanished NSIS installer returns to download before quit confirmation or host shutdown and clears stale updater cache', async t => {
  const resourcesPath = await mkdtemp(join(tmpdir(), 'eduwork-update-missing-'))
  t.after(() => rm(resourcesPath, { recursive: true, force: true }))
  await writeFile(join(resourcesPath, 'app-update.yml'), 'provider: github\n')
  const DesktopUpdateCoordinator = await loadCoordinator()
  const version = '0.5.2', installerPath = join(resourcesPath, 'installer.exe'), events = []
  const provider = { version }
  const downloadedUpdateHelper = { cacheDirForPendingUpdate: join(resourcesPath, 'pending'), _file: installerPath, _packageFile: null, versionInfo: { version }, fileInfo: {}, _downloadedFileInfo: {} }
  const updater = Object.assign(new EventEmitter(), {
    installerPath, updateInfoAndProvider: provider,
    downloadedUpdateHelper,
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version } } },
    async downloadUpdate() {
      await writeFile(installerPath, 'installer')
      downloadedUpdateHelper._file = installerPath
      downloadedUpdateHelper._downloadedFileInfo = { version }
      this.emit('update-downloaded', { version })
      return [installerPath]
    },
    quitAndInstall() { events.push('install') },
  })
  const backend = startInstalledUpdates({
    app: { isPackaged: true }, resourcesPath, version: '0.5.1', policy: 'stable',
    platform: 'win32', updater, Coordinator: DesktopUpdateCoordinator,
    locale: () => ({ id: 'zh-CN' }),
    inspectTasks: async () => { events.push('inspect'); return false },
    confirmInstall: async () => { events.push('confirm'); if (events.length === 2) await rm(installerPath); return true },
    stopBeforeInstall: async active => { events.push(['stop', active]) },
  })
  t.after(() => backend.close())
  await backend.action('check-updates')
  await backend.action('download-update')
  for (let i = 0; i < 20 && (await backend.action('status')).update.state !== 'ready'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await backend.action('status')).update.state, 'ready')
  await rm(installerPath)
  const retry = await backend.action('install-update')
  assert.deepEqual(events, [], 'missing installer must fail before task inspection, quit confirmation, or Host stop')
  assert.equal(retry.update.state, 'available')
  assert.match(retry.update.error, /重新下载/)
  assert.equal(downloadedUpdateHelper._file, null)
  assert.equal(downloadedUpdateHelper._downloadedFileInfo, null)
  await backend.action('download-update')
  for (let i = 0; i < 20 && (await backend.action('status')).update.state !== 'ready'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await backend.action('status')).update.state, 'ready')
  const vanished = await backend.action('install-update')
  assert.deepEqual(events, ['inspect', 'confirm'])
  assert.equal(vanished.update.state, 'available')
  assert.match(vanished.update.error, /重新下载/)
  assert.equal(updater.updateInfoAndProvider, provider)
  assert.equal(downloadedUpdateHelper._file, null)
  await backend.action('download-update')
  for (let i = 0; i < 20 && (await backend.action('status')).update.state !== 'ready'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await backend.action('status')).update.state, 'ready')
  await backend.action('install-update')
  assert.deepEqual(events, ['inspect', 'confirm', 'inspect', 'confirm', ['stop', false], 'install'])
})

test('portable download errors use DSH copy without replacing migration guidance or diagnostics', async () => {
  const { desktopUpdateErrorSummary } = await upstream('update-presentation.ts')
  const { messages } = (await upstream('locale.ts')).resolveDesktopLocale('zh-CN')
  const error = 'read update download: local error: tls: bad record MAC'
  const status = { message: error, update: { state: 'error', error, failedOperation: 'download' } }
  const getCoordinator = () => ({ action: async () => status })
  const handler = createWorkbenchUpdateHandler({
    getCoordinator, observer: createProductUpdateObserver({ getCoordinator }), portable: true,
    summarizeError: state => desktopUpdateErrorSummary(state, messages),
    runWorkbench: (_, snapshot) => snapshot,
  })
  assert.equal((await handler('status')).update.error, messages.updateDownloadFailed)
  assert.equal((await handler('diagnostics')).update.error, error)
  status.update = { state: 'error', error: '请重新打开旧客户端', migrationMode: 'upgrade', failedOperation: 'install' }
  assert.equal((await handler('status')).update.error, status.update.error)
  status.update = { state: 'error', error: '软件更新偏好文件无效' }
  assert.equal((await handler('status')).update.error, status.update.error)
})

test('installed checks use DSH summaries for actions and polling but keep the diagnostic snapshot', async () => {
  const { desktopUpdateErrorSummary } = await upstream('update-presentation.ts')
  const { resolveDesktopLocale } = await upstream('locale.ts')
  const { messages } = resolveDesktopLocale('zh-CN')
  for (const [error, summary] of [
    ['Cannot find channel "dev.yml" update info: HttpError: 404 Not Found\n    at check', messages.updateCheckFailed],
    ['net::ERR_CONNECTION_RESET', messages.updateCheckNetworkFailed],
  ]) {
    const status = { message: error, update: { state: 'error', error, failedOperation: 'check', latestVersion: '0.5.1' } }
    const getCoordinator = () => ({ action: async () => status })
    const handler = createWorkbenchUpdateHandler({
      getCoordinator, observer: createProductUpdateObserver({ getCoordinator }),
      summarizeError: state => desktopUpdateErrorSummary(state, messages),
      runWorkbench: (_, snapshot) => snapshot,
    })
    for (const action of ['check-updates', 'status']) {
      const result = await handler(action)
      assert.deepEqual(result, { message: summary, update: { ...status.update, error: summary } })
    }
    assert.equal((await handler('diagnostics')).update.error, error)
  }
})

test('installed errors use the same DSH reason in notifications, status and workbench actions', async t => {
  const { desktopUpdateErrorSummary, presentDesktopUpdate } = await upstream('update-presentation.ts')
  const { resolveDesktopLocale } = await upstream('locale.ts')
  const resourcesPath = await mkdtemp(join(tmpdir(), 'eduwork-update-errors-'))
  t.after(() => rm(resourcesPath, { recursive: true, force: true }))
  await writeFile(join(resourcesPath, 'app-update.yml'), 'provider: github\nowner: example\nrepo: product\n')
  let state
  class Coordinator {
    get state() { return state }
    async check() {}
    async download() {}
    async install() {}
    dispose() {}
  }
  const backend = startInstalledUpdates({ app: { isPackaged: true }, resourcesPath, version: '0.5.1',
    policy: 'stable', Coordinator, stopBeforeInstall: assert.fail })
  const getCoordinator = () => backend
  const observer = createProductUpdateObserver({ getCoordinator, presentError: presentDesktopUpdate })
  t.after(async () => { observer.dispose(); await backend.close() })
  const published = []
  observer.subscribe(value => published.push(value))
  const privatePath = 'C:\\private\\update.exe'
  for (const locale of ['zh-CN', 'en']) {
    const { messages } = resolveDesktopLocale(locale)
    const handler = createWorkbenchUpdateHandler({
      getCoordinator, observer, runWorkbench: (_, snapshot) => snapshot,
      summarizeError: error => error ? desktopUpdateErrorSummary(error, messages) : messages.updateFailedTitle,
    })
    for (const [failedOperation, cause, failure, summary] of [
      ['check', { message: 'ETIMEDOUT' }, 'check-network', messages.updateCheckNetworkFailed],
      ['configuration', {}, 'configuration', messages.updateConfigurationFailed],
      ['download', { downloadFailure: 'space', message: 'ETIMEDOUT' }, 'download-space', messages.updateDownloadSpaceFailed],
      ['download', { downloadFailure: 'permission' }, 'download-permission', messages.updateDownloadPermissionFailed],
      ['download', { downloadFailure: 'busy' }, 'download-busy', messages.updateDownloadBusyFailed],
      ['download', { message: 'net::ERR_CONNECTION_RESET' }, 'download-network', messages.updateDownloadNetworkFailed],
      ['download', { downloadFailure: privatePath }, 'download', messages.updateDownloadFailed],
      ['install', { preparationFailure: 'stop-failed' }, 'stop-failed', messages.updateStopFailed],
      ['install', { preparationFailure: 'tasks-changed' }, 'tasks-changed', messages.updateTasksChanged],
      ['install', { preparationFailure: 'tasks-unavailable' }, 'tasks-unavailable', messages.updateTasksUnavailable],
      ['install', { preparationFailure: 'fullscreen-timeout' }, 'fullscreen-timeout', messages.updateFullscreenTimeout],
      ['install', { message: 'ETIMEDOUT', downloadFailure: 'busy' }, 'install-network', messages.updateInstallNetworkFailed],
      ['install', { preparationFailure: privatePath }, 'install', messages.updateInstallFailed],
    ]) {
      state = { phase: 'error', failedOperation, version: '0.5.2', ...cause,
        message: `${cause.message ?? 'failure'} at ${privatePath}`, technicalDetails: privatePath }
      const action = failedOperation === 'download' ? 'download-update' : failedOperation === 'install' ? 'install-update' : 'check-updates'
      for (const request of [action, 'status']) {
        const visible = await handler(request)
        assert.equal(visible.message, summary)
        assert.equal(visible.update.error, summary)
        assert.equal(visible.update.failedOperation, failedOperation)
        assert.equal(Object.hasOwn(visible.update, 'installedFailure'), false)
        assert.doesNotMatch(JSON.stringify(visible), /private/)
        const expected = { phase: 'error', failure }
        assert.deepEqual(published.at(-1), expected)
        assert.deepEqual(await observer.presentation(), expected)
        assert.deepEqual(await observer.presentation(true), expected)
      }
      assert.equal((await handler('diagnostics')).update.error, state.message)
    }
    state = { phase: 'error', failedOperation: privatePath, message: privatePath }
    const unknown = await handler('check-updates')
    assert.equal(unknown.update.error, messages.updateFailedTitle)
    assert.doesNotMatch(JSON.stringify(unknown), /private/)
    await assert.rejects(observer.presentation(), /更新状态暂时不可用/)
  }
})

test('Windows channel adaptation uses the release metadata names without permitting downgrades', async () => {
  const file = 'apps/desktop/src/updates/electron-updater/channel.ts'
  const upstream = `export function selectUpdateChannel(updater: AppUpdater, channel: 'nightly' | 'stable'): void {
  updater.channel = channel
  updater.allowDowngrade = false
  updater.allowPrerelease = true
}`
  const current = upstream.replace("'nightly' | 'stable'", "'nightly' | 'stable' | 'develop'")
  for (const [input, preview] of [[upstream, 'nightly'], [current, 'develop']]) {
    const source = stripTypeScriptTypes(adaptNativeDesktopSource(file, input))
    const { selectUpdateChannel } = await import(`data:text/javascript,${encodeURIComponent(source)}`)
    const updater = {
      set channel(value) { this.selected = value; this.allowDowngrade = true },
    }
    const cases = [['stable', 'latest', false], [preview, 'dev', true]]
    if (preview === 'develop') cases.push(['nightly', 'nightly', true])
    for (const [channel, metadata, allowPrerelease] of cases) {
      selectUpdateChannel(updater, channel)
      assert.deepEqual([updater.selected, updater.allowPrerelease, updater.allowDowngrade], [metadata, allowPrerelease, false])
    }
  }
})

test('the locked upstream coordinator shows install progress and cancels its active download token on dispose', async () => {
  const file = 'apps/desktop/src/update-coordinator.ts'
  const upstream = await readFile(join(upstreamRoot, file))
  const lock = JSON.parse(await readFile(join(inputDirectory, 'upstream-electron.json'), 'utf8'))
  assert.equal(createHash('sha256').update(upstream).digest('hex'), lock[file])
  const original = upstream.toString('utf8')
  assert.match(original, /downloadUpdate\(this\.cancellation\)/)
  const source = adaptNativeDesktopSource(file, original)
  assert.match(source, /this\.updater\.quitAndInstall\(false, true\)/)
  assert.doesNotMatch(source, /this\.updater\.quitAndInstall\(true, true\)/)
  assert.throws(() => adaptNativeDesktopSource(file, original.replace('quitAndInstall(true, true)', 'quitAndInstall(true, false)')),
    /Native desktop anchor changed in .*: .*quitAndInstall/)
  assert.match(source, /await this\.updater\.downloadUpdate\(this\.cancellation\)/)
  assert.match(source, /downloadedBytes: progress\.transferred, totalBytes: progress\.total/)
  const methodBody = value => {
    const start = value.indexOf('  dispose(): void {')
    assert.notEqual(start, -1)
    const opening = value.indexOf('{', start)
    let depth = 0
    for (let index = opening; index < value.length; index++) {
      if (value[index] === '{') depth++
      else if (value[index] === '}' && --depth === 0) return value.slice(start, index + 1)
    }
    assert.fail('dispose method is not closed')
  }
  const originalDispose = methodBody(original), adaptedDispose = methodBody(source)
  assert.doesNotMatch(originalDispose, /cancellation\?\.cancel/)
  assert.match(adaptedDispose, /this\.cancellation\?\.cancel\(\)/)
  const javascript = stripTypeScriptTypes(`class TestCoordinator { ${adaptedDispose} }`)
  const { TestCoordinator } = await import(`data:text/javascript,${encodeURIComponent(javascript + '\nexport { TestCoordinator }')}`)
  let cancelled = 0
  const removed = []
  const coordinator = Object.assign(new TestCoordinator(), {
    disposed: false, cancellation: { cancel() { cancelled++ } },
    updater: { off(event) { removed.push(event) } },
    checkOperation: undefined, downloadOperation: undefined, installOperation: undefined, switchTail: Promise.resolve(),
  })
  coordinator.dispose()
  assert.equal(coordinator.disposed, true)
  assert.equal(cancelled, 1)
  assert.deepEqual(removed, ['download-progress', 'update-downloaded'])
})

test('the desktop update contract exposes real download byte counts', async () => {
  const file = 'apps/desktop/src/ipc.ts'
  const upstream = await readFile(join(upstreamRoot, file), 'utf8')
  const lock = JSON.parse(await readFile(join(inputDirectory, 'upstream-electron.json'), 'utf8'))
  assert.equal(createHash('sha256').update(upstream).digest('hex'), lock[file])
  const source = adaptNativeDesktopSource(file, upstream)
  assert.match(source, /readonly downloadedBytes\?: number\s+readonly totalBytes\?: number/)
})
