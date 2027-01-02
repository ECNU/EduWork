import semver from 'semver'
import { portableInstallerTarget } from './portable-installer-feed.mjs'
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

export function createPortableMigration({ source, version, justUpdated, download, verify, reserve, preflight, inspectTasks,
  confirm, stop, intents, launch, quit, cleanup, report }) {
  if (!source) return null
  let candidate, policy, operation, controller, progress, failure, executable, closed = false
  const removals = new Set()
  const discard = () => {
    if (!executable) return
    const removal = Promise.resolve(cleanup(executable)).finally(() => removals.delete(removal))
    removals.add(removal)
    void removal.catch(() => {})
    executable = undefined
  }
  const enabled = update => !closed && update?.enabled && update.userEnabled && !update.installOnNextStart && !update.installOnQuit
  const resolve = update => {
    if (!enabled(update)) return
    const installer = portableInstallerTarget(source, update)
    if (!installer) return
    const mode = update.state === 'available' && semver.gt(installer.version, version) ? 'upgrade'
      : update.state === 'up_to_date' && semver.eq(installer.version, version) && !justUpdated && !update.relaunchedVersion ? 'same-version' : undefined
    if (mode) return { installer, mode, key: JSON.stringify([update.policy, installer.url, installer.bytes, installer.sha256]) }
  }
  const synchronize = update => {
    // A check may return the previous snapshot before the Go worker starts.
    if (!closed && update?.enabled && update.userEnabled && policy === update.policy && (update.busy || update.state === 'checking')) return false
    const next = resolve(update)
    if (candidate?.key !== next?.key) {
      discard()
      failure = undefined
    }
    policy = update?.policy
    candidate = next
    return Boolean(candidate)
  }
  const run = task => {
    operation = Promise.resolve().then(task).finally(() => { operation = controller = progress = undefined })
    return operation
  }
  return {
    get busy() { return Boolean(operation) },
    // Presentation only. Never create an actionable candidate from a hint.
    hint(update) {
      if (!enabled(update) || operation) return
      if (!['idle', 'checking', 'installed', 'up_to_date', 'error'].includes(update.state)) return
      if (update.state === 'error' && update.failedOperation && update.failedOperation !== 'check') return
      if (justUpdated || update.relaunchedVersion || update.state === 'installed') return 'restart'
      if (update.state === 'error') return 'offline'
      if (update.state === 'up_to_date' && !update.busy) return 'unavailable'
      return 'check'
    },
    state(update) {
      if (operation ? !candidate : !synchronize(update)) return
      const { installer, mode } = candidate
      return { mode, version: installer.version, bytes: installer.bytes, busy: Boolean(operation),
        state: executable ? 'ready' : 'available', ...failure, ...progress,
        cancellable: Boolean(controller && !controller.signal.aborted) }
    },
    cancel() { controller?.abort() },
    start(action, update, contentIdle) {
      if (operation || !synchronize(update)) throw Error('请等待软件更新检查完成后再试')
      if (!contentIdle()) throw Error('请先完成当前内容更新再迁移')
      const { installer, key } = candidate
      const stillAuthorized = current => resolve({ ...current, userEnabled: true })?.key === key && contentIdle()
      const requireIdle = () => { if (closed || !contentIdle()) throw Error('请先完成当前更新再迁移') }
      if (action === 'download') {
        if (executable) return
        failure = undefined
        controller = new AbortController()
        const { signal } = controller
        progress = { state: 'downloading', downloadedBytes: 0, totalBytes: installer.bytes }
        return run(async () => {
          let release
          try {
            release = await reserve(policy, stillAuthorized)
            signal.throwIfAborted()
            requireIdle()
            executable = await download(installer, { signal, onProgress: ({ stage: state, ...next }) => { progress = { state, ...next } } })
            signal.throwIfAborted()
          } catch (error) {
            discard()
            if (!signal.aborted) failure = { state: 'error', failedOperation: 'download', error: error.message }
          } finally { release?.() }
        })
      }
      if (!executable) throw Error('请先下载并校验安装器')
      failure = undefined
      return run(async () => {
        let release, intent, stopped = false
        try {
          release = await reserve(policy, stillAuthorized)
          requireIdle()
          try { await verify(executable, installer) } catch (error) { discard(); throw error }
          const portable = await preflight()
          const active = await inspectTasks()
          if (!await confirm()) return
          requireIdle()
          progress = { state: 'applying' }
          await stop(active)
          stopped = true
          requireIdle()
          intent = await intents.write({ sourceRoot: portable.root, sourceVersion: portable.version, installerVersion: installer.version })
          requireIdle()
          await launch(executable, installer, intent)
          executable = undefined // The detached helper owns the file after launch.
          quit()
        } catch (error) {
          if (intent) {
            try {
              const releaseIntent = await intents.claim(intent.id)
              try { await intents.remove(intent.id) } finally { await releaseIntent() }
            } catch { /* Preserve recoverable intent. */ }
          }
          if (stopped) discard()
          failure = { state: 'error', failedOperation: 'install', error: error.message, retryDownload: !executable }
          report?.(error)
        } finally { release?.() }
      })
    },
    async close() {
      closed = true
      controller?.abort()
      await operation
      discard()
      await Promise.allSettled([...removals])
    },
  }
}

export async function launchPortableMigrationHelper({ helper, mode, distribution, parentPid = process.pid, installerPath, installer, intentId, run = promisify(execFile) }) {
  const args = ['portable-migration', '--mode', mode, '--distribution', distribution, '--parent-pid', String(parentPid)]
  if (intentId) args.push('--intent', intentId)
  if (mode === 'install') {
    args.push('--installer', installerPath, '--bytes', String(installer.bytes), '--algorithm', 'sha256', '--digest', installer.sha256)
  }
  await run(helper, args, { windowsHide: true, timeout: 15000 })
}

function isAbsoluteWindowsLocalPath(value) {
  return typeof value === 'string' && /^[A-Za-z]:\\/.test(value) && win32.isAbsolute(value)
}

export async function locateInstalledEduwork({ helper, distribution, parentPid = process.pid, run = promisify(execFile) }) {
  const args = ['portable-migration', '--mode', 'locate', '--distribution', distribution, '--parent-pid', String(parentPid)]
  const { stdout } = await run(helper, args, { windowsHide: true, timeout: 15000, encoding: 'utf8' })
  const result = JSON.parse(String(stdout ?? '').trim())
  if (!result || !['found', 'not_installed', 'corrupt'].includes(result.status)) {
    throw new Error('无法解析安装版位置查询结果')
  }
  if (result.candidateRoots !== undefined) {
    if (!Array.isArray(result.candidateRoots) || result.candidateRoots.some(item => !isAbsoluteWindowsLocalPath(item))) {
      throw new Error('安装版位置查询结果包含无效候选目录')
    }
  }
  if (result.status === 'found') {
    if (!isAbsoluteWindowsLocalPath(result.root) || !isAbsoluteWindowsLocalPath(result.executable) || typeof result.version !== 'string' || !result.version.trim()) {
      throw new Error('安装版位置查询结果缺少必要字段或路径无效')
    }
    const expectedExe = win32.join(win32.normalize(result.root), 'EduWork-Electron.exe').toLowerCase()
    if (win32.normalize(result.executable).toLowerCase() !== expectedExe) {
      throw new Error('安装版位置查询结果中的主程序路径与根目录不一致')
    }
  }
  return result
}

export async function verifyInstalledSelfLocation({ helper, distribution, targetRoot, run = promisify(execFile) }) {
  const args = ['inspect-install', '--mode', 'installed-self', '--distribution', distribution, '--target', targetRoot]
  const { stdout } = await run(helper, args, { windowsHide: true, timeout: 15000, encoding: 'utf8' })
  const result = JSON.parse(String(stdout ?? '').trim())
  if (!result || result.status !== 'found' || !isAbsoluteWindowsLocalPath(result.root)) {
    throw new Error('当前程序目录与已登记的安装位置不一致')
  }
  const normReturned = win32.normalize(result.root).replace(/\\+$/, '').toLowerCase()
  const normTarget = win32.normalize(targetRoot).replace(/\\+$/, '').toLowerCase()
  if (normReturned !== normTarget) {
    throw new Error('当前程序目录与已登记的安装位置不一致')
  }
  return result
}

export async function withdrawPendingMigration({
  claim,
  readReceipt,
  locate,
  statPath,
  listProcesses,
  runWithdraw,
}) {
  const release = await claim()
  try {
    if (readReceipt()) {
      throw new Error('数据已迁移到安装版，请打开安装版继续使用')
    }
    const located = await locate()
    if (located.registryUnreadable || located.unverifiable) {
      throw new Error(located.error || '无法安全核实安装版状态，请检查磁盘与权限后重试')
    }
    const candidates = located.status === 'found'
      ? [located.root]
      : (located.candidateRoots ?? [])
    for (const candidate of candidates) {
      let accessible = false
      try {
        await statPath(candidate)
        accessible = true
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new Error(`无法检查安装目录 ${candidate}（${error?.code || error?.message}），请确认磁盘可用后重试`)
        }
      }
      if (accessible && (await listProcesses(candidate)).length) {
        throw new Error('请先正常退出安装版，再撤销待迁移')
      }
    }
    await runWithdraw()
  } finally {
    await release()
  }
}
