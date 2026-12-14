import { isAbsoluteWorkspacePath, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

// Use the owning Studio tab's Session, never the globally selected Session.
// The official reader resolves and authorizes the original file on the Host.
export function openStudioFilePreview(sidebar: { openResource(address: string): unknown }, sessionId: string, path: string) {
  if (!sessionId || !path) throw new Error('A Session and a saved file are required for preview')
  return sidebar.openResource(sessionFileAddress(sessionId, path))
}

type OpenResult = { ok: boolean; error?: { message?: string } }
type SourceRemote = {
  desktopFiles?: { open(request: { path: string }): Promise<OpenResult> }
  session?: { openWorkspacePath?(request: { path: string }): Promise<OpenResult> }
}

// Keep the Host responsible for filesystem checks and the native opener.
// Choose once. A rejection or a cancelled request must never launch a second attempt.
export async function openStudioSource(remote: SourceRemote, workspace: string, source: string) {
  const path = resolveWorkspacePath(workspace, source)
  if (!source || !isAbsoluteWorkspacePath(path))
    throw new Error('An absolute workspace file path is required')
  let result: OpenResult
  if (remote.desktopFiles) {
    result = await remote.desktopFiles.open({ path })
  } else if (remote.session?.openWorkspacePath) {
    result = await remote.session.openWorkspacePath({ path })
  } else {
    throw new Error('Desktop file opening is unavailable')
  }
  if (!result?.ok)
    throw new Error(result?.error?.message || 'Failed to open workspace file')
}
