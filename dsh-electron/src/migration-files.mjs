import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, statfs } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

async function fileDigest(path) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex') }
export const within = (root, path) => path !== root && path.startsWith(root.endsWith(sep) ? root : root + sep)
export const exists = async path => lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error })

export async function assertNoLinks(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    const info = await exists(current)
    if (info?.isSymbolicLink()) throw Error('迁移路径包含文件系统链接，请改用真实目录')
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
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw Error('旧数据包含链接，拒绝复制；请改用真实目录')
  if (info.isDirectory()) {
    await visit({ rel, directory: true })
    for (const name of (await readdir(path)).sort()) await walkTree(base, rel ? `${rel}/${name}` : name, visit)
    return
  }
  if (!info.isFile()) throw Error('旧数据包含非常规文件条目')
  await visit({ rel, bytes: info.size, sha256: await fileDigest(path) })
}

export function copyPlan(root) {
  const files = [], directories = []
  const addTree = (base, targetPrefix, rel = '') => walkTree(base, rel, entry => {
    const target = join(targetPrefix, entry.rel)
    if (entry.directory) directories.push(target)
    else files.push({ sourcePath: join(base, entry.rel), target, bytes: entry.bytes, sha256: entry.sha256 })
  })
  const addFile = async (path, target) => {
    const info = await sourceEntry(root, path)
    if (info) files.push({ sourcePath: path, target, bytes: requireSourceFile(info).size, sha256: await fileDigest(path) })
  }
  return { files, directories, addTree, addFile }
}

export async function requireSpace(parent, totalBytes, freeSpace = statfs) {
  const volume = await freeSpace(parent)
  if (volume.bavail * volume.bsize < totalBytes * 1.1) throw Error('目标磁盘空间不足，未开始复制；旧目录保持原样')
}

export async function copyVerified(root, stage, plan, onProgress = () => {}) {
  const totalBytes = plan.files.reduce((sum, file) => sum + file.bytes, 0)
  for (const directory of plan.directories) await mkdir(join(stage, directory), { recursive: true })
  for (let i = 0; i < plan.files.length; i++) {
    const file = plan.files[i], destination = join(stage, file.target)
    await mkdir(dirname(destination), { recursive: true })
    const info = await sourceEntry(root, file.sourcePath)
    if (!info) throw Error('旧数据仍在被写入，已放弃启用目标；旧目录保持原样')
    requireSourceFile(info)
    await copyFile(file.sourcePath, destination)
    if (await fileDigest(destination) !== file.sha256) throw Error('复制校验失败：旧数据可能仍在被写入；旧目录保持原样')
    if (i % 32 === 0 || i === plan.files.length - 1) {
      await onProgress({ copied: i + 1, total: plan.files.length, bytes: totalBytes })
    }
  }
}
