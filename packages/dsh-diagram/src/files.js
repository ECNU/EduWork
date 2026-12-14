// Exported figures go into the session's workspace: paths resolve from its
// project root and stay inside it, and a file is replaced whole, so a reader
// never sees half of one.
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, relative, sep } from 'node:path'

/**
 * A workspace file of the calling session.
 * @param extension - the extension it must have, such as '.png'.
 * @returns its absolute path and its path from the workspace root.
 */
export async function workspaceFile(ctx, exec, path, extension) {
  const cwd = exec.agent?.session.header.cwd
  if (typeof cwd !== 'string' || !cwd) throw new Error('导出图需要会话工作区')
  if (typeof path !== 'string' || extname(path).toLowerCase() !== extension) throw new Error(`导出文件的扩展名要是 ${extension}`)
  const options = { cwd, signal: exec.signal }
  const root = await ctx.fs.resolve('.', options), target = await ctx.fs.resolve(path, options)
  if (!ctx.fs.contains(root, target)) throw new Error(`${path} 不在工作区里`)
  const absolute = ctx.fs.processPath(target)
  return { absolute, relative: relative(ctx.fs.processPath(root), absolute).split(sep).join('/') }
}

/** Write a file whole: next to it first, then in its place, unless the call was stopped meanwhile. */
export async function writeWhole(file, data, signal) {
  await mkdir(dirname(file.absolute), { recursive: true })
  const temporary = `${file.absolute}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, data)
    signal?.throwIfAborted()
    await rename(temporary, file.absolute)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
