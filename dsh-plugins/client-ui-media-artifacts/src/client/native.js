// DSH owns file intake, deliverable cards and general document previews.
// Extend its public Sidebar only for audio/video playback.
import previewRemote from '@chatecnu-work/dsh-artifact-preview-native/remote'
import { formatPreviewError, installSidebarPreview, observeSessionOpenFile } from './sidebar-preview.js'
import { installDocumentPreviewLayout } from './document-preview-layout.js'

export const inject = ['slots', 'remote', 'sidebarRight', 'sidebarRightTabs']
const unwrap = async operation => {
  const result = await operation
  if (result.ok) return result.value
  throw Object.assign(new Error(formatPreviewError(result.error)), {
    ...(result.error?.code ? { code: result.error.code } : {}),
    ...(result.error?.details !== undefined ? { details: result.error.details } : {}),
  })
}
export async function apply(ctx) {
  installDocumentPreviewLayout(ctx)
  const dispose = await ctx.remote.$mount(previewRemote)
  ctx.inject(['remote.artifactPreview'], inner => {
    installSidebarPreview(inner, {
      previewFile: (sessionId, path) => unwrap(inner.remote.artifactPreview.read(sessionId, path)),
      revealFile: (sessionId, path) => unwrap(inner.remote.artifactPreview.reveal(sessionId, path)),
      openFileStore: observeSessionOpenFile(inner),
    })
  })
  return dispose
}
