import { createHash } from 'node:crypto'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { assertSeparateRoots } from './desktop-paths.mjs'
import { readMigrationJSON, sameMigrationPath } from './first-run-migration-intent.mjs'
import { currentWorkspaceRoots, inspectPortableSource, portableInventory, windowsSourceProcessLister } from './portable-import.mjs'

// Keep the two identity files and inventory so an interrupted cleanup can be
// checked again. Never walk the old directory or delete directories recursively.
const launchers = ['EduWork-Electron.exe', 'EduWork.exe', 'ChatECNU-Work.exe']
const rootFiles = new Set([...launchers, 'chrome_100_percent.pak', 'chrome_200_percent.pak',
  'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
  'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll'])
const identityFile = 'resources/app/eduwork.desktop.json'
const hashPattern = /^[a-f0-9]{64}$/
const invalid = () => Error('无法核实旧版程序，请保留旧目录。')
const changed = () => Error('旧版目录或文件已变化，请重新检查。')
const missing = error => { if (error.code !== 'ENOENT') throw error; return null }

function programFile(name) {
  if (name.toLowerCase() === identityFile || /(?:^|\/)\.(?:env(?:\.|$)|ssh\/|git\/)/i.test(name)) return false
  return rootFiles.has(name) || /^locales\/[\w-]+\.pak$/.test(name) ||
    /^resources\/(app|brand|product|runtime|update)\//.test(name)
}

function validPath(name) {
  return typeof name === 'string' && name.split('/').every(part => part && !/[. ]$|[\x00-\x1f\\:*?"<>|]/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
}

async function inventory({ status, receipt, workspaceRoots }) {
  const { legacyDir: root, dataDir, programDir, sourceVersion } = status
  if (!status.canCleanLegacy || !isAbsolute(root) || root === dirname(root) ||
    (process.platform === 'win32' && !/^[a-z]:\\/i.test(root))) throw invalid()
  for (const dir of [dataDir, programDir]) assertSeparateRoots(root, await realpath(dir))
  const { distribution, legacyProgram } = receipt
  const source = await inspectPortableSource({ sourceRoot: root, distribution })
  if (source.version !== sourceVersion || !sameMigrationPath(root, source.root)) throw changed()
  const { identity, bytes } = await portableInventory(root)
  if (identity.directory !== legacyProgram.directory || identity.sha256 !== legacyProgram.sha256) throw changed()
  const manifest = JSON.parse(bytes.toString('utf8'))
  const desktop = readMigrationJSON(join(root, identityFile))
  if (manifest?.schemaVersion !== 1 || manifest.kind !== 'eduwork-portable-release' ||
    manifest.shell !== 'electron' || manifest.platform !== 'windows-x64' || manifest.distribution !== distribution ||
    manifest.version !== sourceVersion || desktop.productVersion !== sourceVersion || !Array.isArray(manifest.files)) throw invalid()
  const protectedRoots = new Set()
  const home = join(dataDir, 'data', distribution + '-electron', 'dsh')
  const original = await currentWorkspaceRoots(root, source.home)
  const active = await currentWorkspaceRoots(dataDir, home)
  for (const dir of [...workspaceRoots, ...original, ...active]) {
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw invalid()
    protectedRoots.add(resolve(dir).toLowerCase())
  }
  const protectedPath = path => {
    for (let dir = path.toLowerCase(); ; dir = dirname(dir)) {
      if (protectedRoots.has(dir)) return true
      if (dir === dirname(dir)) return false
    }
  }
  const seen = new Set(), entries = []
  for (const entry of manifest.files) {
    const name = entry?.path
    if (!validPath(name) || seen.has(name.toLowerCase()) || !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0 || !hashPattern.test(entry.sha256)) throw invalid()
    seen.add(name.toLowerCase())
    if (!programFile(name)) continue
    const path = join(root, name)
    if (protectedPath(path)) continue
    entries.push({ path, name, bytes: entry.bytes, sha256: entry.sha256 })
  }
  if (!seen.has('release.json') || !seen.has(identityFile) || !seen.has(launchers[0].toLowerCase())) throw invalid()
  return entries
}

// Use an open handle for the digest. Reject hard links and re-check the entry
// against that handle after hashing, immediately before any unlink.
const stamp = info => [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
async function matchFile(entry, remove = false) {
  const info = await lstat(entry.path, { bigint: true }).catch(missing)
  if (!info?.isFile() || info.nlink !== 1n || info.size !== BigInt(entry.bytes) ||
    !sameMigrationPath(await realpath(entry.path), entry.path)) return
  const file = await open(entry.path, 'r')
  try {
    const id = stamp(info)
    if ((entry.id && entry.id !== id) || stamp(await file.stat({ bigint: true })) !== id) return
    if (remove) {
      // Keep the verified file open while removing its directory entry.
      if (stamp(await lstat(entry.path, { bigint: true })) !== id) throw changed()
      await unlink(entry.path)
      return id
    }
    const hash = createHash('sha256')
    if (entry.bytes <= 128 * 1024) hash.update(await file.readFile())
    else for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (hash.digest('hex') !== entry.sha256 || stamp(await lstat(entry.path, { bigint: true })) !== id) return
    return id
  } finally { await file.close() }
}

async function eachFile(files, visit) {
  // Bound outstanding disk operations, including on a cancelled/failed scan.
  let index = 0, failure
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (!failure && index < files.length) {
      try { await visit(files[index++]) } catch (error) { failure = error }
    }
  }))
  if (failure) throw failure
}

function totals(entries) {
  return { files: entries.length, bytes: entries.reduce((sum, row) => sum + row.bytes, 0) }
}

function formatBytes(bytes) {
  const unit = bytes >= 2 ** 30 ? 3 : bytes >= 2 ** 20 ? 2 : bytes >= 1024 ? 1 : 0
  return (bytes / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + ['B', 'KB', 'MB', 'GB'][unit]
}

export function legacyCleanup({ read, showMessageBox, processes = windowsSourceProcessLister }) {
  let pending, busy = false
  return async (action, current) => {
    if (busy) throw Error('正在处理旧版程序，请稍候。')
    busy = true
    const previous = pending
    pending = undefined
    const removed = []
    try {
      if (!current?.status.canCleanLegacy || !showMessageBox) throw invalid()
      const { receiptKey, status } = current
      const { legacyDir, sourceVersion } = status
      if (action === 'preview-legacy-cleanup') {
        const entries = await inventory(current)
        const selected = []
        await eachFile(entries, async row => {
          const id = await matchFile(row)
          if (id) selected.push({ ...row, id })
        })
        if (selected.length) pending = { receiptKey, selected, inventoryHash: current.receipt.legacyProgram.sha256 }
        return totals(selected)
      }
      if (action !== 'confirm-legacy-cleanup' || !previous || previous.receiptKey !== receiptKey ||
        previous.inventoryHash !== current.receipt.legacyProgram.sha256) throw Error('请先检查可清理文件。')
      const { selected } = previous
      const summary = totals(selected)
      const { response } = await showMessageBox({
        type: 'warning', title: '清理旧版程序', message: '确认永久删除旧版程序文件？',
        detail: '旧版 ' + sourceVersion + '\n' + legacyDir + '\n\n将删除 ' + summary.files.toLocaleString('zh-CN') +
          ' 个已核实的程序文件（' + formatBytes(summary.bytes) + '）。\n保留会话、配置、工作区和个人文件。指向旧程序的快捷方式将失效。此操作无法撤销。',
        buttons: ['取消', '确认清理'], defaultId: 0, cancelId: 0, noLink: true,
      })
      if (response !== 1) return { ...summary, cancelled: true }
      // A change while the dialog was open must abort the entire operation,
      // including the launchers. Recheck the open file identity before removal.
      await eachFile(selected, async row => {
        if (await matchFile(row) !== row.id) throw changed()
      })
      if ((await processes(legacyDir, null)()).length) throw Error('旧版程序仍在运行，请退出后重新检查。')
      // Re-read the receipt and workspace registries after both slow checks.
      // A newly protected file must stop the batch before the first removal.
      const fresh = await read()
      if (fresh?.receiptKey !== receiptKey || !fresh?.status.canCleanLegacy ||
        previous.inventoryHash !== fresh.receipt.legacyProgram.sha256) throw changed()
      const allowed = new Map((await inventory(fresh)).map(row => [row.path, row.sha256]))
      if (selected.some(row => allowed.get(row.path) !== row.sha256)) throw changed()
      const remove = async row => {
        if (await matchFile(row, true) !== row.id) throw changed()
        removed.push(row)
      }
      for (const row of selected.filter(row => launchers.includes(row.name))) await remove(row)
      await eachFile(selected.filter(row => !launchers.includes(row.name)), remove)
      return { ...totals(removed), completed: true }
    } catch (error) {
      if (removed.length) throw Error('已清理 ' + removed.length + ' 个文件，部分文件无法核实或移除，请重新检查。')
      throw error
    } finally { busy = false }
  }
}
