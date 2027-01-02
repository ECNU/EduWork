import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { appImageChannels, guardAppImageInstall } from './linux-appimage-updates.mjs'

// The packaged desktop descriptor selects the layout. Keep operator paths out
// of preferences and preserve the DSH stable/develop state across upgrades.
export const windowsFeedNames = Object.freeze({
  stable: 'stable/windows-x64/stable',
  develop: 'development/windows-x64/develop',
})

export function installedChannels(layout) {
  if (layout === undefined) return undefined
  if (layout !== 'v2') throw new Error('Unknown Windows installed update layout')
  return {
    names: windowsFeedNames,
    accepts: (channel, version) => channel === 'stable' ? /^\d+\.\d+\.\d+$/.test(version)
      : channel === 'develop' && /^\d+\.\d+\.\d+(?:-dev\.\d{8}\.[1-9]\d*)?$/.test(version),
  }
}

export function startInstalledUpdates({ app, resourcesPath, version, policy, onPolicy, inspectTasks, confirmInstall, stopBeforeInstall, onInstallFailure, locale,
  platform = process.platform, updater, Coordinator, previewChannel = 'develop', feedLayout, image, appImageUpdater, appImageProvider }) {
  const enabled = () => app.isPackaged && existsSync(join(resourcesPath, 'app-update.yml'))
  if (!enabled()) return {
    async action() {
      return { shell: 'electron', version, phase: 'disabled', message: '当前安装包未配置软件更新',
        update: { enabled: false, state: 'disabled', policy, canToggle: false } }
    },
    async close() {},
  }
  const channelFor = value => value === 'development' ? previewChannel : 'stable'
  let downloaded, guard
  const onDownloaded = info => { downloaded = info }
  // DSH starts idle, but only publishes idle after a successful check with no offer.
  let idle = 'idle'
  const coordinator = new Coordinator(state => {
    if (state.phase === 'idle') idle = 'up_to_date'
    if (state.phase === 'error' && state.failedOperation === 'install') onInstallFailure?.(state)
    return state
  }, async () => {
    if (!enabled()) return false
    // Verify the staged package before asking the user to quit or locking Host.
    if (platform === 'win32') {
      const path = (updater ?? coordinator.updater)?.installerPath
      let available = false
      try { available = typeof path === 'string' && path.length > 0 && lstatSync(path).isFile() } catch { /* Removed or inaccessible. */ }
      if (!available) {
        const zh = (locale?.()?.id ?? 'zh-CN').toLowerCase().startsWith('zh')
        throw Object.assign(new Error(zh
          ? '无法读取已下载的安装包，请重新下载。'
          : 'The downloaded installer could not be read. Please download the update again.'), { redownload: true })
      }
    }
    if (image) {
      try { guard = await guardAppImageInstall(image, appImageUpdater, downloaded, coordinator.state.version) }
      catch (error) {
        if (error instanceof Error && /重新下载/.test(error.message)) error.redownload = true
        throw error
      }
    }
    const active = inspectTasks ? await inspectTasks() : false
    if (confirmInstall && !await confirmInstall()) return false
    await stopBeforeInstall(active)
    guard?.verify()
    return true
  }, updater, enabled, () => version, undefined, channelFor(policy), undefined, undefined, image ? appImageChannels : installedChannels(feedLayout))
  if (image) {
    // appimagetool does not append electron-builder's differential block map.
    appImageUpdater.disableDifferentialDownload = true
    if (appImageProvider) appImageUpdater.setFeedURL({ provider: 'custom', updateProvider: appImageProvider })
    appImageUpdater.on('update-downloaded', onDownloaded)
  }
  let downloadOperation
  const status = () => {
    const state = coordinator.state
    const mapped = { idle, checking: 'checking', available: 'available', downloading: 'downloading',
      verifying: 'verifying', installing: 'applying', ready: 'ready', error: 'error' }[state.phase]
    return { shell: 'electron', version, phase: state.phase, message: state.message ?? `软件更新：${mapped ?? state.phase}`,
      update: { enabled: enabled(), state: mapped, policy, latestVersion: state.version, percent: state.percent,
        downloadedBytes: state.downloadedBytes, totalBytes: state.totalBytes, canSchedule: false,
        failedOperation: state.failedOperation, error: state.phase === 'error' || state.phase === 'available' ? state.message : undefined,
        ...(state.phase === 'error' && { installedFailure: {
          downloadFailure: state.downloadFailure, preparationFailure: state.preparationFailure,
        } }) } }
  }
  return {
    // DSH checks the new feed before switchChannel resolves.
    checksOnChannelSwitch: true,
    async action(action) {
      if (action === 'status') return status()
      if (!enabled()) return status()
      if (action === 'check-updates' || action === 'check-updates-background') await coordinator.check(action === 'check-updates')
      else if (action === 'download-update') {
        const state = coordinator.state
        if (!state.version) throw new Error('尚无可下载的更新')
        downloadOperation = coordinator.download(state.version)
        void downloadOperation.finally(() => { downloadOperation = undefined }).catch(() => {})
        await Promise.resolve()
        return status()
      } else if (action === 'schedule-update') {
        throw new Error('此安装版不支持预约软件更新')
      } else if (action === 'install-update') {
        try { await coordinator.install(coordinator.state.version) }
        finally {
          const pending = guard
          guard = undefined
          pending?.finish(coordinator.state.phase === 'installing')
        }
      } else if (action === 'use-stable-updates' || action === 'use-development-updates') {
        const next = action === 'use-development-updates' ? 'development' : 'stable'
        await coordinator.switchChannel(channelFor(next), () => onPolicy(next))
        policy = next
      } else throw new Error('不支持此软件更新操作')
      return status()
    },
    async close() {
      if (image) appImageUpdater.off('update-downloaded', onDownloaded)
      coordinator.dispose()
      if (downloadOperation) {
        let timer
        await Promise.race([downloadOperation.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 2000) })])
        clearTimeout(timer)
      }
    },
  }
}
