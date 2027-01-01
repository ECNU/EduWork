import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

export function studioCwd(ctx, execution) {
  const session = execution.agent?.session
  const service = ctx.get?.('workingDirectory')
  if (!session || execution.host || service?.host?.(session)) throw new Error('Studio 需要本地工作区')
  const cwd = service ? service.get(session) : session.header.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Studio 当前目录不可用')
  return cwd
}

// Persist a prefix relative to a registered source so that a later checkout
// switch does not retarget citations. The owner always comes from the session.
export async function studioToolSources(ctx, execution, workspace, args) {
  if (!ctx.get?.('workingDirectory') && !execution.host) return args
  const cwd = studioCwd(ctx, execution)
  const options = { signal: execution.signal }
  const current = await ctx.fs.resolve(cwd, options)
  let closest
  for (const directory of workspace.directories ?? [{ path: workspace.path }]) {
    const parent = await ctx.fs.resolve(directory.path, options)
    if (!ctx.fs.contains(parent, current)) continue
    const prefix = relative(ctx.fs.processPath(parent), ctx.fs.processPath(current)).split(sep).join('/')
    if (!closest || prefix.length < closest.prefix.length) closest = { id: directory.id, prefix }
  }
  if (!closest) throw new Error('当前目录不属于此工作区的资料目录')
  // An explicit source selected in Studio can be another registered directory.
  if (args.sourceDirectory && args.sourceDirectory !== closest.id) return args
  const input = String(args.pathPrefix ?? '').replaceAll('\\', '/').replace(/^\.\//, '')
  if (input.startsWith('/') || /^[A-Za-z]:/.test(input) || input.split('/').includes('..')) throw new Error('资料范围必须是当前目录内的相对路径')
  const pathPrefix = [closest.prefix, input === '.' ? '' : input].filter(Boolean).join('/')
  return { ...args, ...(closest.id && { sourceDirectory: closest.id }), pathPrefix }
}

// Session ownership and the current directory are independent in DSH 0.4.
// Resolve choices afresh on the Host, never treat an RPC argument as a root.
export function studioWorkspace(registry, workspace, sourceDirectory) {
  if (!workspace) return undefined
  if (!workspace.defaultEnvironmentId) return sourceDirectory ? undefined : workspace
  const { environments } = registry
  const environment = environments.get(workspace.defaultEnvironmentId)
  if (!environment) return undefined
  const main = environments.mainDirectory(environment.id)
  const directories = environment.resources.filter(item => item.kind === 'dir').map(({ path }) => ({
    path, id: createHash('sha256').update(String(workspace.id)).update('\0').update(path).digest('hex').slice(0, 24),
  }))
  const selected = directories.find(row => sourceDirectory ? row.id === sourceDirectory : row.path === main)
  if (!selected) return undefined
  return { id: workspace.id, title: workspace.title, path: selected.path, sourceDirectory: selected.id, directories }
}

export async function workspaceForPath(registry, path) {
  if (!path) return undefined
  if (!registry.findByMainDirectory) return registry.resolveByPath(path)
  const matches = await registry.findByMainDirectory(path)
  return matches.length === 1 ? matches[0] : undefined
}

export function sessionWorkspace(registry, sessionId, legacyPath) {
  if (!registry.resolveBySession) return workspaceForPath(registry, legacyPath)
  return sessionId ? registry.resolveBySession(sessionId) : undefined
}

export function assertOwner(registry, sessionId, workspaceId) {
  if (registry.resolveBySession && (!sessionId || registry.resolveBySession(sessionId)?.id !== workspaceId)) {
    throw new Error('当前会话不属于该工作区，请重新选择。')
  }
}

export function withSourceChoices(capabilities, workspace) {
  if (!(workspace.directories?.length > 1)) return capabilities
  const directory = {
    id: 'sourceDirectory', type: 'select', label: '资料目录', default: workspace.sourceDirectory,
    options: workspace.directories.map(item => ({ value: item.id, label: item.path })),
  }
  return capabilities.map(capability => capability.execution === 'artifact'
    ? { ...capability, parameters: [directory, ...(capability.parameters ?? [])] }
    : capability)
}
