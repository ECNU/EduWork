// Adapted from DeepSeek Harness dsh-v0.4.0-rc.1, apps/desktop/src/linux-appimage-entry.ts.
// Copyright (c) 2026 DeepSeek, MIT (third_party/dsh/LICENSE).
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, readlink, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isAppImageMount } from './linux-appimage-updates.mjs'

const managed = 'X-EduWork-Managed=true'
const validPath = path => typeof path === 'string' && isAbsolute(path) && !/[\r\n\0]/u.test(path)

async function previous(path) {
  try { return await lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function replace(path, create) {
  const tmp = path + '.' + randomUUID()
  try {
    await create(tmp)
    await rename(tmp, path)
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

// No custom URI scheme is registered, so no desktop MIME database rewrite is needed.
export async function installLinuxAppImageEntry({ settings, resources, env = process.env, uid = process.getuid?.() }) {
  const image = env.APPIMAGE
  const mount = env.APPDIR
  const id = settings.appId
  if (!uid || settings.sourceAlpha || env.EDUWORK_DESKTOP_TEST_DATA_ROOT || !validPath(image) ||
    !validPath(mount) || !isAppImageMount(mount, resources) ||
    !/^org\.eduwork\.[a-z0-9-]+\.electron$/.test(id)) return
  const home = env.XDG_DATA_HOME || join(homedir(), '.local/share')
  if (!validPath(home) || !(await previous(image))?.isFile()) return
  await access(image, constants.X_OK)
  const entry = join(home, 'applications', id + '.desktop')
  const info = await previous(entry)
  if (info && !info.isFile()) return
  const existing = info && await readFile(entry, 'utf8')
  if (existing !== undefined && !existing.split('\n').includes(managed)) return

  // The mounted template and icon disappear at exit. Keep a stable per-edition
  // link and icon so spaces, '%' and later AppImage renames work in launchers.
  const root = join(home, id)
  const launch = join(root, 'launch')
  const icon = join(root, 'icon.png')
  const template = await readFile(join(mount, 'EduWork.desktop'), 'utf8')
  if (!template.includes('\nExec=eduwork\n') || !template.includes('\nIcon=eduwork\n')) throw Error('Unknown AppImage desktop template')
  const executable = launch.replace(/["$`\\]/gu, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')
  const content = template.replace(/^Exec=eduwork$/mu, () => 'Exec=/usr/bin/env -- "' + executable + '"\n' + managed)
    .replace(/^Icon=eduwork$/mu, () => 'Icon=' + icon.replaceAll('\\', '\\\\').replaceAll('\t', '\\t'))

  await mkdir(root, { recursive: true })
  await mkdir(dirname(entry), { recursive: true })
  const link = await previous(launch)
  if (link && !link.isSymbolicLink()) return
  const png = await readFile(join(resources, 'brand/icon-256.png'))
  const currentIcon = await previous(icon)
  if (currentIcon && !currentIcon.isFile()) return
  if (!currentIcon || !png.equals(await readFile(icon))) {
    await replace(icon, tmp => writeFile(tmp, png, { flag: 'wx', mode: 0o644 }))
  }
  if (!link || await readlink(launch) !== image) await replace(launch, tmp => symlink(image, tmp))
  if (existing !== content) await replace(entry, tmp => writeFile(tmp, content, { flag: 'wx', mode: 0o644 }))
}
