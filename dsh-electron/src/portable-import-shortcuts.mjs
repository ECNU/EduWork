import { constants } from 'node:fs'
import { copyFile, lstat, mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sameMigrationPath } from './first-run-migration-intent.mjs'

// Electron's 'create' can replace a shortcut. Stage it privately and only
// publish with exclusive creation, even if another file appeared mid-import.
async function addShortcut(desktop, productName, options, write) {
  if (typeof productName !== 'string' || !productName.trim() || /[<>:"/\\|?*\x00-\x1f]/.test(productName)
    || /^(con|prn|aux|nul|com[0-9]|lpt[0-9]) *(\.|$)/i.test(productName)) {
    throw Error('无法确定桌面快捷方式的名称')
  }
  const stage = await mkdtemp(join(tmpdir(), 'eduwork-shortcut-'))
  const file = join(stage, 'installed.lnk')
  try {
    // Only links we create carry the uninstall marker. Preserve user links on refresh.
    if (!write(file, 'create', { ...options, description: `打开 ${productName}（标准安装版）` })) throw Error('无法创建桌面快捷方式')
    try { await copyFile(file, join(desktop, productName + '.lnk'), constants.COPYFILE_EXCL) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      await copyFile(file, join(desktop, productName + '（标准安装版）.lnk'), constants.COPYFILE_EXCL)
    }
  } finally {
    await unlink(file).catch(() => {})
    await rmdir(stage).catch(() => {})
  }
}

export async function refreshPortableShortcuts({ desktop, sourceRoot, executable, productName, appId, read, write, warn }) {
  let entries
  try { entries = await readdir(desktop, { withFileTypes: true }) }
  catch (error) { warn(error); return }
  const oldTargets = ['EduWork-Electron.exe', 'EduWork.exe', 'ChatECNU-Work.exe'].map(name => join(sourceRoot, name))
  const options = { target: executable, cwd: dirname(executable), args: '', icon: executable,
    iconIndex: 0, appUserModelId: appId }
  let linked = false
  for (const entry of entries) {
    if (!entry.isFile() || !/\.lnk$/i.test(entry.name)) continue
    const path = join(desktop, entry.name)
    try {
      const info = await lstat(path)
      if (!info.isFile()) continue
      const { target } = read(path)
      if (sameMigrationPath(target, executable)) { linked = true; continue }
      if (info.nlink !== 1 || !oldTargets.some(oldTarget => sameMigrationPath(target, oldTarget))) continue
      if (!write(path, 'update', options)) throw Error(`无法更新快捷方式：${entry.name}`)
      linked = true
    } catch (error) { warn(error) }
  }
  if (!linked) await addShortcut(desktop, productName, options, write).catch(warn)
}
