import { isAbsoluteWorkspacePath, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

export const STUDIO_FILE_ERROR_CODES = Object.freeze({
  FILE_MISSING: 'STUDIO_FILE_MISSING',
  WORKSPACE_MISSING: 'STUDIO_WORKSPACE_MISSING',
  PATH_TRAVERSAL: 'STUDIO_PATH_TRAVERSAL',
  OPEN_FAILED: 'STUDIO_OPEN_FAILED',
  REVEAL_FAILED: 'STUDIO_REVEAL_FAILED',
})

function codedError(code: string, message: string, details?: unknown) {
  return Object.assign(new Error(message), {
    code,
    ...(details !== undefined ? { details } : {}),
  })
}

// Use the owning Studio tab's Session, never the globally selected Session.
// The official reader resolves and authorizes the original file on the Host.
export function openStudioFilePreview(sidebar: { openResource(address: string): unknown }, sessionId: string, path: string) {
  if (!sessionId || !path) {
    throw codedError(STUDIO_FILE_ERROR_CODES.FILE_MISSING, 'A Session and a saved file are required for preview')
  }
  return sidebar.openResource(sessionFileAddress(sessionId, path))
}

export function resolveStudioPath(workspaceRoot: string, path: string): string {
  const target = String(path ?? '').trim()
  if (!target || /\0/.test(target)) throw codedError(STUDIO_FILE_ERROR_CODES.FILE_MISSING, 'A saved file is required')
  if (/^[A-Za-z]:(?![\\/])/.test(target)) {
    throw codedError(STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL, 'Drive-relative path is not allowed')
  }
  if (/^(?:\\\\|\/\/)/.test(target) || target.startsWith('\\')) {
    throw codedError(STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL, 'UNC or backslash-rooted path is not allowed')
  }
  if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith('/')) {
    const absoluteSegments = target.replaceAll('\\', '/').split('/')
    if (absoluteSegments.includes('..')) {
      throw codedError(STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL, 'Absolute path must not contain traversal segments')
    }
    return target
  }
  const root = String(workspaceRoot ?? '').trim()
  if (!isAbsoluteWorkspacePath(root) || /\0/.test(root)) {
    throw codedError(STUDIO_FILE_ERROR_CODES.WORKSPACE_MISSING, 'This session is not attached to a workspace')
  }
  const normalized = target.replaceAll('\\', '/').replace(/^\/+/, '')
  const segments = normalized.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.length === 0 || segments.includes('..') || /^[A-Za-z]:/.test(segments[0])) {
    throw codedError(STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL, 'Workspace path must stay inside the current workspace')
  }
  return resolveWorkspacePath(root, segments.join('/'))
}

type FileRequest = { path: string; action?: 'reveal' }
type FileResult = { ok: boolean; error?: { code?: string; message?: string; details?: unknown } }
type StudioFileRemote = {
  desktopFiles?: { open(request: FileRequest): Promise<FileResult> }
  session?: { openWorkspacePath?(request: FileRequest): Promise<FileResult> }
}

// Cordis rejects even optional property access outside the injected scope.
// Keep Studio usable on older hosts that only expose the session route.
export function bindStudioFileRemote(ctx: any): StudioFileRemote {
  const remote: StudioFileRemote = { session: ctx.remote.session }
  ctx.inject(['remote.desktopFiles'], (scope: any) => {
    scope.effect(() => {
      remote.desktopFiles = scope.remote.desktopFiles
      return () => { delete remote.desktopFiles }
    })
  })
  return remote
}

export async function openStudioNativeFile(
  remote: StudioFileRemote,
  workspaceRoot: string,
  path: string,
  action?: 'open' | 'reveal',
) {
  const resolved = resolveStudioPath(workspaceRoot, path)
  const request = action === 'reveal' ? { path: resolved, action: 'reveal' as const } : { path: resolved }
  const fallbackCode = action === 'reveal' ? STUDIO_FILE_ERROR_CODES.REVEAL_FAILED : STUDIO_FILE_ERROR_CODES.OPEN_FAILED
  // Choose once. A denied or cancelled Host request must never be retried via the session.
  let result: FileResult
  if (remote.desktopFiles?.open) {
    result = await remote.desktopFiles.open(request)
  } else if (remote.session?.openWorkspacePath) {
    result = await remote.session.openWorkspacePath(request)
  } else {
    throw codedError(fallbackCode, 'Desktop file opening is unavailable')
  }
  if (!result?.ok) {
    const code = typeof result?.error?.code === 'string' ? result.error.code : fallbackCode
    const message = result?.error?.message || (action === 'reveal' ? 'Failed to reveal workspace file' : 'Failed to open workspace file')
    throw codedError(code, message, result?.error?.details)
  }
}

export async function unwrapStudioResult<T = any>(operation: Promise<any>): Promise<T> {
  const result = await operation
  if (result?.ok === true) return result.value as T
  throw Object.assign(
    new Error(result?.error?.message || result?.error?.code || 'Remote operation failed'),
    {
      ...(typeof result?.error?.code === 'string' && result.error.code ? { code: result.error.code } : {}),
      ...(result?.error?.details !== undefined ? { details: result.error.details } : {}),
    },
  )
}

export function formatStudioFileError(error: any, t: (key: string) => string): string {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
  if (code === STUDIO_FILE_ERROR_CODES.FILE_MISSING) return t('errFileMissing')
  if (code === STUDIO_FILE_ERROR_CODES.WORKSPACE_MISSING) return t('noWorkspace')
  if (code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL) return t('errPathInvalid')
  if (code === 'ARTIFACT_PREVIEW_TOO_LARGE' || /exceeds the \d+\s*MB inline preview limit/iu.test(message)) {
    return t('errPreviewTooLarge')
  }
  if (code === 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE' || /does not support inline preview/iu.test(message)) {
    return t('errPreviewUnsupported')
  }
  if (code === STUDIO_FILE_ERROR_CODES.OPEN_FAILED && (!message || message === 'Failed to open workspace file')) {
    return t('errOpenFailed')
  }
  if (code === STUDIO_FILE_ERROR_CODES.REVEAL_FAILED && (!message || message === 'Failed to reveal workspace file')) {
    return t('errRevealFailed')
  }
  return message || t('error')
}
