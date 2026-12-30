import { createHash } from 'node:crypto'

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
