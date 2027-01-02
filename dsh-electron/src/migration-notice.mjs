import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { migrationWorkspacesFile, readMigrationJSON, readPortableMigrationReceipt, sameMigrationPath } from './first-run-migration-intent.mjs'
import { legacyCleanup } from './legacy-program-cleanup.mjs'
import { within } from './migration-files.mjs'

const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const missing = error => { if (error.code !== 'ENOENT') throw error; return null }
const unavailable = { available: false, dismissed: false, showOnStartup: false }
const noticeArg = '--eduwork-show-migration-notice='
const keyForReceipt = ({ sourceRoot, createdAt, intentId }) => createHash('sha256')
  .update([sourceRoot, createdAt, intentId ?? ''].join('|')).digest('hex')

export function migrationNoticeRelaunchArgs(args, receipt) {
  const next = args.filter(arg => !arg.startsWith(noticeArg))
  if (receipt) next.push(noticeArg + keyForReceipt(receipt))
  return next
}

function workspaceDetails(dataDir, receipt, workspaceRoots) {
  const external = receipt.workspacesFile === migrationWorkspacesFile
  const workspacesDetailFile = external ? resolve(dataDir, migrationWorkspacesFile) : ''
  const movedCount = receipt.workspacesMovedCount
  const missingCount = receipt.workspacesMissingCount
  const validCount = count => Number.isSafeInteger(count) && count >= 0
  const unreadable = {
    workspacesDetailFile, workspacesDetailUnavailable: true,
    workspacesMoved: [], workspacesMovedTotal: validCount(movedCount) ? movedCount : 0,
    workspacesMissing: [], workspacesMissingTotal: validCount(missingCount) ? missingCount : 0,
  }
  let detail = receipt
  if (external) {
    if (!validCount(movedCount) || !validCount(missingCount)) return unreadable
    try { detail = readMigrationJSON(workspacesDetailFile) }
    catch { return unreadable }
    if (detail?.schemaVersion !== 1 || detail.workspacesMoved?.length !== movedCount
      || detail.workspacesMissing?.length !== missingCount) return unreadable
  }
  const { workspacesMoved = [], workspacesMissing = [] } = detail
  if (!Array.isArray(workspacesMoved) || !Array.isArray(workspacesMissing)
    || !workspacesMoved.every(row => typeof row?.id === 'string' && typeof row.from === 'string' && typeof row.to === 'string')
    || !workspacesMissing.every(row => typeof row?.id === 'string' && typeof row.path === 'string')) return external ? unreadable : undefined
  // Both consumers need every spelling, including those beyond the 100-row preview.
  // Old Windows receipts may only have the registry spelling, with different casing.
  const key = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  const source = key(receipt.sourceRoot), moves = []
  for (const { from, originalRoot, to } of workspacesMoved) {
    if (!workspaceRoots && (key(dirname(to)) !== key(join(dataDir, 'workspaces')) || resolve(to) !== to)) continue
    for (const path of [originalRoot, from]) {
      if (path === undefined) continue
      if (workspaceRoots) workspaceRoots.push(path)
      else if (typeof path === 'string' && isAbsolute(path) && within(source, key(path))) moves.push({ from: path, to })
    }
  }
  if (!workspaceRoots) return { importedAt: Date.parse(receipt.createdAt), moves }
  return {
    workspacesDetailFile, workspacesDetailUnavailable: false,
    workspacesMoved: (external ? workspacesMoved.slice(0, 100) : workspacesMoved).map(({ id, from, to }) => ({ id, from, to })),
    workspacesMissing: external ? workspacesMissing.slice(0, 100) : workspacesMissing,
    workspacesMovedTotal: workspacesMoved.length, workspacesMissingTotal: workspacesMissing.length,
  }
}

async function directoryExists(path) {
  const parent = dirname(path)
  if (parent !== path && !await directoryExists(parent)) return false
  const info = await lstat(path).catch(missing)
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('目录或其上级位置包含链接或不是目录')
  return true
}

export function desktopMigrationNotice({ settings, paths, platform = process.platform, openPath, startupArgs, showMessageBox }) {
  // The portable Windows build omits dataLayout. Its writable root is also
  // the program root, but the actual profile lives alongside dsh and logs.
  if (platform !== 'win32') return async () => unavailable
  const dataLayout = settings.dataLayout ?? 'portable'
  return migrationNotice({ dataLayout, distribution: settings.distribution, productVersion: settings.productVersion,
    programDir: paths.root, dataDir: dataLayout === 'installed' ? paths.userRoot : dirname(paths.home), openPath, startupArgs, showMessageBox })
}

export function migrationNotice({ dataLayout, distribution, productVersion, programDir, dataDir, openPath, startupArgs = [], showMessageBox, processes }) {
  if (dataLayout !== 'portable' && dataLayout !== 'installed') return async () => unavailable
  const location = { dataLayout, programDir, dataDir }
  const stateDir = join(dataDir, 'data', 'state')
  const marker = join(stateDir, 'migration-notice-dismissed.json')
  const readDismissal = async () => {
    if (!await directoryExists(stateDir)) return
    const info = await lstat(marker).catch(missing)
    if (info?.isFile() && info.size <= 1024) return JSON.parse(await readFile(marker, 'utf8'))
  }
  const read = async (forResume = false) => {
    if (dataLayout !== 'installed' || !await directoryExists(resolve(dataDir)).catch(() => false)) return
    const receipt = readPortableMigrationReceipt(dataDir, { distribution })
    if (!receipt || sameMigrationPath(receipt.sourceRoot, programDir) || sameMigrationPath(receipt.sourceRoot, dataDir)
      || !Number.isFinite(Date.parse(receipt.createdAt)) || typeof receipt.sourceVersion !== 'string'
      || !VERSION.test(receipt.sourceVersion) || (receipt.intentId !== undefined && typeof receipt.intentId !== 'string')) return
    if (forResume) return workspaceDetails(await realpath(dataDir), receipt)
    const workspaceRoots = []
    const details = workspaceDetails(dataDir, receipt, workspaceRoots)
    if (!details) return
    const { sourceRoot: legacyDir, createdAt, sourceVersion } = receipt
    const receiptKey = keyForReceipt(receipt)
    const saved = await readDismissal().catch(() => null)
    const dismissed = saved?.schemaVersion === 1 && saved.receiptKey === receiptKey
    const legacyExists = await directoryExists(resolve(legacyDir)).catch(() => false)
    // Only the relaunch that follows a successful import carries this receipt's key.
    const showOnStartup = !dismissed && startupArgs.includes(noticeArg + receiptKey)
    // Older receipts do not record the installer version. Only the relaunch
    // tied to an explicit migration can compare the source with this build.
    const versionInfo = showOnStartup && receipt.intentId && VERSION.test(productVersion)
      ? { sameVersion: sourceVersion === productVersion } : {}
    const complete = receipt.workspacesFile === migrationWorkspacesFile ||
      (receipt.workspacesFile === undefined && Array.isArray(receipt.workspacesMoved) && Array.isArray(receipt.workspacesMissing))
    const canClean = complete && showMessageBox && legacyExists && receipt.legacyProgram?.directory &&
      /^[a-f0-9]{64}$/.test(receipt.legacyProgram.sha256) && !details.workspacesDetailUnavailable && !details.workspacesMissingTotal
    return { receiptKey, receipt, workspaceRoots, status: { ...location, available: true, dismissed, showOnStartup, createdAt, sourceVersion, legacyDir,
      legacyExists, ...versionInfo, ...details, ...(canClean ? { canCleanLegacy: true } : {}) } }
  }
  const clean = legacyCleanup({ read, showMessageBox, processes })
  return async (action, target) => {
    if (action === 'migration-workspaces') return await read(true) ?? {}
    if (action === 'open-migration-directory' && !['program', 'data', 'legacy'].includes(target)) throw Error('未知的迁移目录')
    const current = await read()
    const status = current?.status ?? { ...unavailable, ...location }
    if (action === 'migration-notice-status') return status
    if (action === 'preview-legacy-cleanup' || action === 'confirm-legacy-cleanup') {
      if (target !== undefined) throw Error('清理请求不接受外部路径')
      try { return { ...status, cleanup: await clean(action, current) } }
      catch (error) { return { ...status, error: error.code ? '无法检查或清理旧版程序，请核对目录后重试。' : error.message } }
    }
    if (action === 'dismiss-migration-notice') {
      if (!current) return status
      const { receiptKey } = current
      if (!status.dismissed) {
        await mkdir(stateDir, { recursive: true })
        if (!await directoryExists(stateDir)) throw Error('无法保存迁移说明的关闭状态')
        const temporary = `${marker}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify({ schemaVersion: 1, receiptKey }) + '\n', { flag: 'wx', mode: 0o600 })
          await rename(temporary, marker)
        } finally { await unlink(temporary).catch(missing) }
      }
      return { ...status, dismissed: true, showOnStartup: false }
    }
    if (action !== 'open-migration-directory') throw Error('未知的迁移说明操作')
    if (target === 'legacy' && !current) return { ...status, error: '没有可用的迁移记录。' }
    const path = resolve({ program: programDir, data: dataDir, legacy: status.legacyDir }[target])
    try {
      if (!await directoryExists(path)) throw Error(target === 'legacy' ? '旧目录已移除或移动' : '该目录不存在')
      const error = await openPath(path)
      if (error) throw Error('系统未能打开该目录')
      return status
    } catch (error) { return { ...status, error: error.message } }
  }
}
