import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

// Use the owning Studio tab's Session, never the globally selected Session.
// The official reader resolves and authorizes the original file on the Host.
export function openStudioFilePreview(sidebar: { openResource(address: string): unknown }, sessionId: string, path: string) {
  if (!sessionId || !path) throw new Error('A Session and a saved file are required for preview')
  return sidebar.openResource(sessionFileAddress(sessionId, path))
}

export function resolveStudioPath(workspaceRoot: string, path: string): string {
  const target = String(path ?? '').trim()
  if (!target || /\0/.test(target)) throw new Error('A saved file is required')
  if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith('/')) return target
  const root = String(workspaceRoot ?? '').trim()
  if (!root || /\0/.test(root)) throw new Error('This session is not attached to a workspace')
  const normalized = target.replaceAll('\\', '/').replace(/^\/+/, '')
  const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..')) {
    throw new Error('Workspace path must stay inside the current workspace')
  }
  return `${root.replace(/[\\/]+$/, '')}/${segments.join('/')}`
}

// Reuse DSH's official session opener for both native-app opening and folder reveal.
export async function openStudioNativeFile(
  sessionRemote: { openWorkspacePath(request: { path: string; action?: 'open' | 'reveal' }): Promise<any> },
  workspaceRoot: string,
  path: string,
  action?: 'open' | 'reveal',
) {
  const resolved = resolveStudioPath(workspaceRoot, path)
  const request = action === 'reveal' ? { path: resolved, action: 'reveal' as const } : { path: resolved }
  const result = await sessionRemote.openWorkspacePath(request)
  if (!result?.ok) {
    throw new Error(
      result?.error?.message || (action === 'reveal' ? 'Failed to reveal workspace file' : 'Failed to open workspace file'),
    )
  }
}
