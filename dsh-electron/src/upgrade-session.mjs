import { join } from 'node:path'
import { readMigrationJSON } from './first-run-migration-intent.mjs'

// Main process only. The caller owns exclusive access for the whole operation,
// including the handoff from begin to the first Chromium/Host write. Neither
// a task drain nor a process-list snapshot on its own establishes that lease.
// The recovery provider owns the data, generation identifiers and receipts.
export function desktopUpgradeSession({ recovery, paths, distribution, isOffline }) {
  const options = { paths, distribution, isOffline }
  const phase = () => recovery.readUpgradeState(options)
  async function check(...allowed) {
    if (await isOffline() !== true) throw Error('请先完全退出旧版和新版客户端。')
    const owner = readMigrationJSON(join(paths.home, '.eduwork-desktop-home.json'))
    if (owner?.schemaVersion !== 1 || owner.shell !== 'electron' || owner.distribution !== distribution) {
      throw Error('无法确认升级目录归属。')
    }
    const current = phase()
    if (!allowed.includes(current)) throw Error('当前升级状态不允许此操作，请重新检查升级记录。')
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
      const acknowledge = await recovery.beginUpgrade(options)
      await check('started')
      if (typeof acknowledge !== 'function') throw Error('无法确认升级状态。')
      let settled = false
      return async function desktopReady(shouldContinue) {
        if (settled) throw Error('本次启动已结束。')
        settled = true
        if (shouldContinue() !== true) return false
        await acknowledge()
        if (phase() !== 'ready') throw Error('升级就绪记录未生效。')
        return true
      }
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
