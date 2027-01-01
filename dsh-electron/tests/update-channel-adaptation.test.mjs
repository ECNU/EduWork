import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
