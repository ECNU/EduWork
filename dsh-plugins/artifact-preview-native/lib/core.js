import path from 'node:path'

const types = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif'],
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'], ['.opus', 'audio/ogg'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'], ['.flac', 'audio/flac'],
  ['.mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.mov', 'video/quicktime'],
  ['.pdf', 'application/pdf'], ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.json', 'application/json'], ['.csv', 'text/csv'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.js', 'text/javascript'], ['.ts', 'text/typescript'], ['.tsx', 'text/typescript'], ['.jsx', 'text/javascript'], ['.css', 'text/css'], ['.html', 'text/html'],
  ['.py', 'text/x-python'], ['.go', 'text/x-go'], ['.java', 'text/x-java'], ['.xml', 'application/xml'], ['.yml', 'text/yaml'], ['.yaml', 'text/yaml'],
])

export const PREVIEW_ERROR_CODES = Object.freeze({
  TRANSPORT_UNAVAILABLE: 'ARTIFACT_PREVIEW_TRANSPORT_UNAVAILABLE',
  REQUEST_INCOMPLETE: 'ARTIFACT_PREVIEW_REQUEST_INCOMPLETE',
  WORKSPACE_UNAVAILABLE: 'ARTIFACT_PREVIEW_WORKSPACE_UNAVAILABLE',
  OUTSIDE_WORKSPACE: 'ARTIFACT_PREVIEW_OUTSIDE_WORKSPACE',
  NOT_REGULAR_FILE: 'ARTIFACT_PREVIEW_NOT_REGULAR_FILE',
  UNSUPPORTED_TYPE: 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE',
  TOO_LARGE: 'ARTIFACT_PREVIEW_TOO_LARGE',
})

export function previewError(code, message, details = {}) {
  const safeDetails = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : {}
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    code,
    details: safeDetails,
    isDSHRemoteError: true,
  })
}

export function previewType(filePath) {
  return types.get(path.extname(filePath).toLowerCase())
}

export function previewLimit(mime) {
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml'
    ? 2 * 1024 * 1024
    : 16 * 1024 * 1024
}

export function assertInlinePreviewSize(mime, size) {
  const limit = previewLimit(mime)
  if (Number.isFinite(size) && size > limit) {
    const limitMB = Math.round(limit / (1024 * 1024))
    throw previewError(
      PREVIEW_ERROR_CODES.TOO_LARGE,
      `file exceeds the ${limitMB} MB inline preview limit; use Open instead`,
      { limitMB },
    )
  }
}

export function isTextPreview(mime) {
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml'
}

export function isOfficePreview(mime) {
  return mime.startsWith('application/vnd.openxmlformats-officedocument.')
}

export function isStreamPreview(mime) {
  return mime.startsWith('video/') || mime.startsWith('audio/') || mime === 'application/pdf'
}

export function parseByteRange(value, size) {
  if (typeof value !== 'string' || !Number.isSafeInteger(size) || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value.trim())
  if (match === null || (match[1] === '' && match[2] === '')) return null
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return null
    end = Math.min(end, size - 1)
  }
  return { start, end }
}
