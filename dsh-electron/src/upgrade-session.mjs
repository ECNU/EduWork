import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readMigrationJSON } from './first-run-migration-intent.mjs'
import { assertUpgradeReady, desktopUpgradeBlock, legacyDesktopEngine } from './upgrade-preflight.mjs'

// Main process only. The caller owns exclusive access for the whole operation,
// including the handoff from begin to the first Chromium/Host write. Neither
// a task drain nor a process-list snapshot on its own establishes that lease.
// The recovery provider owns the data, generation identifiers and receipts.
export function desktopUpgradeSession({ recovery, paths, distribution, isOffline, dshVersion = import.meta.eduworkDshVersion }) {
  const options = { paths, distribution, isOffline }
  const phase = () => recovery.readUpgradeState(options)
  async function check(...allowed) {
    if (typeof isOffline !== 'function' || await isOffline() !== true) throw Error('请先完全退出旧版和新版客户端。')
    const owner = readMigrationJSON(join(paths.home, '.eduwork-desktop-home.json'))
    if (owner?.schemaVersion !== 1 || owner.shell !== 'electron' || owner.distribution !== distribution) {
      throw Error('无法确认升级目录归属。')
    }
    const current = phase()
    if (!allowed.includes(current)) throw Error('当前升级状态不允许此操作，请重新检查升级记录。')
    if (current === 'retired' && (legacyDesktopEngine(dshVersion) || desktopUpgradeBlock({
      paths, distribution, dshVersion, argv: [], readUpgradeState: recovery.readUpgradeState,
    }))) throw Error('无法确认当前数据，已保留剩余副本。')
    return current
  }
  function estimate(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw Error('无法确认所需磁盘空间。')
    return value
  }
  return {
    // A cancelled first run can leave a protected generation behind. Always
    // ask the provider to refresh it before attempting another upgrade.
    async protect(confirm) {
      const state = await check('none', 'protected', 'restored')
      const preview = await recovery.previewUpgradeProtection(options)
      const requiredBytes = estimate(preview.requiredBytes)
      if (await confirm({ action: 'protect', requiredBytes }) !== true) return
      await check(state)
      const result = await recovery.protectUpgrade(options)
      if (!result?.backup) throw Error('未生成可校验的旧版副本。')
      await check('protected')
      return result
    },

    // Only the final process may begin. The bootstrap process may protect
    // and relaunch, but cannot transfer this acknowledgement across a restart.
    async begin() {
      await check('protected')
      const acknowledge = await recovery.beginUpgrade({ ...options, dshVersion })
      await check('started')
      if (typeof acknowledge !== 'function') throw Error('无法确认升级状态。')
      let settled = false
      return async function desktopReady(shouldContinue) {
        if (settled) throw Error('本次启动已结束。')
        settled = true
        if (shouldContinue() !== true) return false
        // Chromium and Host are now running. Validate the data they produced
        // synchronously, without taking a second offline lease or starting a new cycle.
        assertUpgradeReady({ paths, distribution, dshVersion, readUpgradeState: phase })
        await acknowledge()
        if (phase() !== 'ready') throw Error('升级就绪记录未生效。')
        return true
      }
    },

    // The recovery provider owns the list and revalidates the token. The
    // caller supplies a main-process trash function, never an IPC path.
    async cleanup(select, trash, { retryRetired = false } = {}) {
      // Only retry an already committed retirement. Never turn an ordinary
      // cleanup or a stale retry into consent to retire the rollback copy.
      const state = retryRetired === true ? await check('retired') : await check('protected', 'ready', 'restored')
      const request = state === 'retired' ? { ...options, retireCurrent: true } : options
      if (typeof trash !== 'function') throw Error('当前无法移入回收站。')
      const previews = await recovery.previewUpgradeCleanup(request)
      if (!Array.isArray(previews)) throw Error('无法核对可清理副本。')
      let history = join(dirname(paths.home), 'upgrade-0.4')
      if (state === 'retired' && process.platform === 'win32') {
        const canonical = realpathSync.native(history)
        if (canonical.toLowerCase() !== history.toLowerCase()) throw Error('无法核对可清理副本。')
        history = canonical
      }
      const seen = new Set()
      const items = previews.map(({ backup, token, bytes, phase }) => {
        if (state === 'retired' && phase !== 'retired') throw Error('无法核对可清理副本。')
        const id = typeof backup === 'string' && basename(dirname(backup))
        if (!id || !/^[a-f0-9]{16}$/.test(id) || backup !== join(history, id, 'data') ||
          typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || seen.has(token)) throw Error('无法核对可清理副本。')
        seen.add(token)
        return { id, backup, token, bytes: estimate(bytes) }
      })
      if (!items.length) return false
      const index = await select(items.map(({ id, bytes }) => ({ id, bytes })))
      if (index === undefined || index === null) return false
      if (!Number.isSafeInteger(index) || !items[index]) throw Error('请重新选择可清理副本。')
      const { token, backup } = items[index]
      await check(state)
      let moved = false
      await recovery.cleanupUpgradeBackup({ ...request, token, trash: async path => {
        if (moved || path !== backup) throw Error('可清理副本已变化。')
        await check(state)
        moved = true
        await trash(backup)
      } })
      if (!moved) throw Error('副本未移入回收站。')
      return true
    },

    // Never roll back a merely protected profile: the old client may have
    // continued writing to it. Keep the confirmation token in this process.
    async restore(confirm) {
      const state = await check('started', 'ready', 'restoring')
      const { token, interrupted, taskReview, requiredBytes } = await recovery.previewUpgradeRestore(options)
      if (typeof token !== 'string' || !token || interrupted !== (state === 'restoring') ||
        typeof taskReview !== 'boolean') throw Error('恢复预览与升级状态不一致。')
      const action = interrupted ? 'resume' : 'restore'
      if (await confirm({ action, requiredBytes: estimate(requiredBytes), taskReview }) !== true) return
      await check(state)
      const result = await recovery.restoreUpgrade({ ...options, token })
      if (!result?.archived || result.tasksHeld !== taskReview) throw Error('请检查新版归档及隔离任务。')
      await check('restored')
      return result
    },
  }
}
