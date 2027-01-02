import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, createReadStream, linkSync, lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

export const appImageChannels = {
  names: { stable: 'stable', develop: 'develop' },
  accepts: (channel, version) => channel === 'stable' ? /^\d+\.\d+\.\d+$/.test(version)
    : channel === 'develop' && /^\d+\.\d+\.\d+-dev\.\d{8}\.[1-9]\d*$/.test(version),
}

function regularFile(path) {
  if (!path || !isAbsolute(path)) return
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat?.isFile()) return stat
}

// The AppImage runtime may retain a TMPDIR symlink in APPDIR while Electron
// derives its resource directory from the resolved executable location.
export function isAppImageMount(mount, resources) {
  if (!mount || !isAbsolute(mount) || !isAbsolute(resources)) return false
  try { return realpathSync.native(resources) === join(realpathSync.native(mount), 'usr/lib/eduwork/resources') }
  catch { return false }
}

export function runningAppImage({ settings, resources, app, env = process.env, uid = process.getuid?.(), diagnose = () => {} }) {
  if (settings.linuxAppImageUpdates !== true || settings.sourceAlpha || !app.isPackaged || !uid ||
    env.EDUWORK_DESKTOP_TEST_DATA_ROOT) return void diagnose('disabled')
  if (!isAppImageMount(env.APPDIR, resources)) return void diagnose('mount')
  if (app.getVersion() !== settings.productVersion) return void diagnose('version')
  const path = env.APPIMAGE
  try {
    if (!regularFile(join(resources, 'app-update.yml'))) return void diagnose('metadata')
    const stat = regularFile(path)
    if (!stat || stat.uid !== uid) return void diagnose('ownership')
    accessSync(dirname(path), constants.W_OK | constants.X_OK)
    return { path, stat }
  } catch { return void diagnose('permissions') }
}

function unchanged(path, previous) {
  const current = regularFile(path)
  return current && current.dev === previous.dev && current.ino === previous.ino &&
    current.mtimeMs === previous.mtimeMs && current.size === previous.size
}

function invalidDownload(message) {
  return Object.assign(Error(message), { redownload: true })
}

// electron-updater 6.8.9 unlinks the old image before moving the new one.
// Keep its installation and relaunch path, but retain the original inode
// until the synchronous quitAndInstall handoff has succeeded.
export async function guardAppImageInstall(image, updater, downloaded, version) {
  const { path, stat } = image
  const installer = updater.installerPath
  const files = downloaded?.files
  const staged = regularFile(installer)
  if (!staged || !downloaded || downloaded.version !== version || downloaded.downloadedFile !== installer ||
    files?.length !== 1 || (!files[0].sha512 && !/^[0-9a-f]{64}$/.test(files[0].sha2)) ||
    staged.size !== files[0].size || !installer.endsWith('.AppImage'))
    throw invalidDownload('新版 AppImage 不完整，请重新下载')
  const hash = createHash(files[0].sha512 ? 'sha512' : 'sha256')
  for await (const chunk of createReadStream(installer)) hash.update(chunk)
  if (hash.digest(files[0].sha512 ? 'base64' : 'hex') !== (files[0].sha512 || files[0].sha2))
    throw invalidDownload('新版 AppImage 校验失败，请重新下载')
  await access(installer, constants.X_OK)
  const target = join(dirname(path), basename(installer))
  function verify(canRedownload = true) {
    const changed = updater.installerPath !== installer || !unchanged(installer, staged)
    if (changed && canRedownload) throw invalidDownload('新版 AppImage 已变化，请重新下载')
    if (changed || process.env.APPIMAGE !== path || !unchanged(path, stat) ||
      (target !== path && lstatSync(target, { throwIfNoEntry: false })))
      throw Error('AppImage 路径已变化或新版文件已存在，已取消替换')
  }
  verify()
  const backup = join(dirname(path), '.eduwork-' + randomUUID() + '.bak')
  linkSync(path, backup)
  return {
    verify,
    finish(success) {
      if (!success && !lstatSync(path, { throwIfNoEntry: false })) linkSync(backup, path)
      if (success || unchanged(path, stat)) unlinkSync(backup)
    },
  }
}
