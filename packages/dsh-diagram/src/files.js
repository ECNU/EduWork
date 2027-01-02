// Exported figures go into the session's current checkout. A file is
// replaced whole, so a reader never sees half of one.
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, sep } from 'node:path'

// The same execution passes through approval and dispatch. Do not retarget
// an approved call after a checkout switch, including during rendering.
const checkouts = new WeakMap()

export async function diagramRoot(ctx, exec, approving = false) {
  const session = exec.agent?.session
  const service = ctx.get?.('workingDirectory')
  if (!session || service?.host?.(session) || exec.host) throw new Error('画图需要本地会话工作区')
  const cwd = service ? service.get(session) : session.header.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('画图需要会话工作区')
  const options = { cwd, signal: exec.signal }
  const root = await ctx.fs.resolve('.', options)
  if (cwd !== session.header.cwd) {
    const project = session.header.cwd && await ctx.fs.resolve(session.header.cwd, options)
    if (!project || !ctx.fs.contains(project, root)) throw new Error('当前目录不在工作区里')
  }
  const key = ctx.fs.processPath(root)
  if (checkouts.has(exec) && checkouts.get(exec) !== key) throw new Error('工作目录已切换，请重试')
  if (approving) checkouts.set(exec, key)
  return { root, options }
}

export async function diagramTarget(ctx, exec, path) {
  const { root, options } = await diagramRoot(ctx, exec)
  const target = await ctx.fs.resolve(path, options)
  if (!ctx.fs.contains(root, target)) throw new Error(`${path} 不在工作区里`)
  return { root, target }
}

/**
 * A workspace file of the calling session.
 * @param extension - the extension it must have, such as '.png'.
 * @returns its absolute path and its path from the workspace root.
 */
export async function workspaceFile(ctx, exec, path, extension) {
  if (typeof path !== 'string' || extname(path).toLowerCase() !== extension) throw new Error(`导出文件的扩展名要是 ${extension}`)
  const { root, target } = await diagramTarget(ctx, exec, path)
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
