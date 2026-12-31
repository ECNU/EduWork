import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

async function fileDigest(path) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex') }
export const within = (root, path) => path !== root && path.startsWith(root.endsWith(sep) ? root : root + sep)
export const exists = async path => lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error })

const systemAliases = process.platform === 'darwin' ? new Map([['/var', '/private/var'], ['/tmp', '/private/tmp']]) : new Map()

export async function assertNoLinks(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    const info = await exists(current)
    if (info?.isSymbolicLink() && (!systemAliases.has(current) || await realpath(current) !== systemAliases.get(current))) {
      throw Error('迁移路径包含文件系统链接，请改用真实目录')
    }
    if (dirname(current) === current) break
  }
}

export async function sourceEntry(root, path) {
  if (!within(root, path)) throw Error('旧数据路径越界')
  let current = root, info = await exists(root)
  for (const part of relative(root, path).split(sep)) {
    if (info?.isSymbolicLink()) throw Error('旧数据包含链接，拒绝复制；请改用真实目录')
    if (!info) return null
    current = join(current, part)
    info = await exists(current)
  }
  if (info?.isSymbolicLink()) throw Error('旧数据包含链接，拒绝复制；请改用真实目录')
  if (info && !within(root, await realpath(path))) throw Error('旧数据路径越界')
  return info
}

export function requireSourceFile(info) {
  if (!info?.isFile()) throw Error('旧数据包含非常规文件条目')
  return info
}

async function walkTree(base, rel, visit) {
  const path = rel ? join(base, rel) : base
  const info = await lstat(path, { bigint: true })
  if (info.isSymbolicLink()) throw Error('旧数据包含链接，拒绝复制；请改用真实目录')
  if (info.isDirectory()) {
    await visit({ rel, directory: true })
    for (const name of (await readdir(path)).sort()) await walkTree(base, rel ? `${rel}/${name}` : name, visit)
    return
  }
  if (!info.isFile()) throw Error('旧数据包含非常规文件条目')
  const identity = info.nlink > 1n && info.ino !== 0n ? `${info.dev}:${info.ino}` : undefined
  await visit({ rel, bytes: Number(info.size), identity })
}

export function copyPlan(root) {
  const files = [], directories = []
  const addTree = (base, targetPrefix, rel = '', aliases) => walkTree(base, rel, async entry => {
    const target = join(targetPrefix, entry.rel)
    if (entry.directory) return directories.push(target)
    const sourcePath = join(base, entry.rel)
    const alias = entry.identity && aliases?.get(entry.identity)
    const file = { sourcePath, target, bytes: entry.bytes, sha256: alias?.sha256 ?? await fileDigest(sourcePath) }
    if (alias) file.linkTo = alias.target
    else if (entry.identity) aliases?.set(entry.identity, file)
    files.push(file)
  })
  const addFile = async (path, target) => {
    const info = await sourceEntry(root, path)
    if (info) files.push({ sourcePath: path, target, bytes: requireSourceFile(info).size, sha256: await fileDigest(path) })
  }
  return { files, directories, addTree, addFile }
}

export const copyBytes = plan => plan.files.reduce((sum, file) => sum + (file.linkTo ? 0 : file.bytes), 0)
export const requiredSpace = bytes => Math.ceil(bytes * 1.1)

async function requireSpace(parent, totalBytes, freeSpace = statfs) {
  const volume = await freeSpace(parent)
  if (volume.bavail * volume.bsize < requiredSpace(totalBytes)) throw Error('目标磁盘空间不足，未开始复制；旧目录保持原样')
}

async function copyVerified(root, stage, plan, totalBytes, onProgress = () => {}) {
  for (const directory of plan.directories) await mkdir(join(stage, directory), { recursive: true })
  for (let i = 0; i < plan.files.length; i++) {
    const file = plan.files[i], destination = join(stage, file.target)
    await mkdir(dirname(destination), { recursive: true })
    const info = await sourceEntry(root, file.sourcePath)
    if (!info) throw Error('旧数据仍在被写入，已放弃启用目标；旧目录保持原样')
    requireSourceFile(info)
    // Preserve aliases within the new tree only. Never link back to live data.
    if (file.linkTo) await link(join(stage, file.linkTo), destination)
    else await copyFile(file.sourcePath, destination)
    if (await fileDigest(destination) !== file.sha256) throw Error('复制校验失败：旧数据可能仍在被写入；旧目录保持原样')
    if (i % 32 === 0 || i === plan.files.length - 1) {
      await onProgress({ copied: i + 1, total: plan.files.length, bytes: totalBytes })
    }
  }
}

const importStageSuffix = /^[0-9a-f]{16}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function importOwnerExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

async function reclaimImportStages(target, distribution, hash) {
  const parent = dirname(target)
  const prefixes = [`.eduwork-import-${distribution}-`, '.eduwork-import-']
  for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
    const { name } = entry
    if (!entry.isDirectory() || !prefixes.some(prefix => {
      const suffix = name.slice(prefix.length)
      return name.startsWith(prefix) && suffix.startsWith(`${hash}-`) && importStageSuffix.test(suffix)
    })) continue
    const stage = join(parent, name), progress = join(stage, '.eduwork-import-progress.json')
    try {
      const info = await lstat(progress)
      if (!info.isFile() || info.size > 4096) continue
      const marker = JSON.parse(await readFile(progress, 'utf8'))
      if (marker?.schemaVersion === 1 && marker.state === 'copying' && marker.stage === name
        && marker.distribution === distribution && marker.target === target
        && importOwnerExited(marker.ownerPid)) await rm(stage, { recursive: true, force: true })
    } catch { /* Unreadable or unconfirmed stages do not block this import. */ }
  }
}

export async function publishVerifiedCopy({ source, target, distribution, plan, freeSpace, onProgress, folder = '' }, prepare) {
  if (typeof distribution !== 'string' || !/^[\w.-]+$/.test(distribution)) throw Error('无效的发行标识')
  const totalBytes = copyBytes(plan)
  const parent = dirname(target)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const stageKey = createHash('sha256').update(JSON.stringify([distribution, target])).digest('hex').slice(0, 16)
  await reclaimImportStages(target, distribution, stageKey)
  await requireSpace(parent, totalBytes, freeSpace)
  const stageName = `.eduwork-import-${distribution}-${stageKey}-${randomUUID()}`, stage = join(parent, stageName)
  await mkdir(stage, { mode: 0o700 })
  const progressFile = join(stage, '.eduwork-import-progress.json')
  const progressTemp = join(stage, `.eduwork-import-progress.${randomUUID()}.tmp`)
  const progress = { schemaVersion: 1, state: 'copying', target, distribution, stage: stageName,
    ownerPid: process.pid, total: plan.files.length, bytes: totalBytes, copied: 0 }
  try {
    // Publish the stage ownership record once before copying any user data and
    // never reopen it for write during the copy loop, so an abrupt exit cannot
    // truncate it to 0 bytes while sessions are already staged.
    await writeFile(progressTemp, JSON.stringify(progress) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    await rename(progressTemp, progressFile)
    await copyVerified(source, join(stage, folder), plan, totalBytes, onProgress)
    const result = await prepare(stage, totalBytes)
    // Keep the ownership marker until the rename succeeds so a retry can reclaim an interrupted copy.
    await rename(stage, target)
    await rm(join(target, '.eduwork-import-progress.json'), { force: true }).catch(() => {})
    return result
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
