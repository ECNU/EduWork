import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomBytes } from 'node:crypto'
import {
  PREVIEW_ERROR_CODES,
  assertInlinePreviewSize,
  isOfficePreview,
  isStreamPreview,
  isTextPreview,
  previewError,
  previewLimit,
  previewType,
} from './core.js'
import { assertOfficeSourceSize, renderOfficePreview } from './office.js'
import { revealInFileManager } from './reveal.js'
import { importGrantedWorkspaceFiles, importWorkspaceFiles } from './workspace-import.js'
import { PREVIEW_FETCH_PATH, PREVIEW_LEGACY_PREFIX, fileResponse, serveLegacyStream, streamFailure, streamToken } from './stream.js'
import { sessionCwd, sessionDirectories } from './session-workspace.js'

export const name = 'artifact-preview-native'
const initializers = []

export class ArtifactPreviewService extends TypertRemoteService {
  static inject = ['sessions', 'fs']
  constructor(ctx) {
    super(ctx, 'artifactPreview')
    this.streams = new Map()
    this.fetchAvailable = false
    this.legacyAvailable = false
    ctx.inject(['connection'], connectionCtx => {
      // Older hosts may have Connection RPC without the Fetch registry.
      if (typeof connectionCtx.connection.fetch?.register !== 'function') return
      connectionCtx.effect(() => connectionCtx.connection.fetch.register({
        path: PREVIEW_FETCH_PATH, methods: ['GET', 'HEAD'], requestBody: 'buffered',
        fetch: request => this.fetchStream(request),
      }), 'artifact-preview: shared Fetch stream')
      connectionCtx.effect(() => {
        this.fetchAvailable = true
        return () => { this.fetchAvailable = false }
      })
    })
    // Keep old issued URLs working whenever an HTTP carrier is present.
    ctx.inject(['webServer'], webCtx => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix', path: PREVIEW_LEGACY_PREFIX.slice(0, -1),
        handler: (request, response) => this.serveStream(request, response),
      }), 'artifact-preview: legacy media stream')
      webCtx.effect(() => {
        this.legacyAvailable = true
        return () => { this.legacyAvailable = false }
      })
    })
    ctx.effect(() => () => this.streams.clear(), 'artifact-preview: clear private tickets')
    for (const initialize of initializers) initialize.call(this)
  }
  issueStream(target, mime, size, root, grant) {
    if (!this.fetchAvailable && !this.legacyAvailable) {
      throw previewError(PREVIEW_ERROR_CODES.TRANSPORT_UNAVAILABLE, 'artifact preview transport is unavailable')
    }
    const now = Date.now()
    for (const [token, entry] of this.streams) if (entry.expiresAt <= now) this.streams.delete(token)
    while (this.streams.size >= 32) this.streams.delete(this.streams.keys().next().value)
    const token = randomBytes(24).toString('base64url')
    this.streams.set(token, {
      path: this.ctx.fs.processPath(target), root, grant, mime, size, expiresAt: now + 30 * 60_000,
    })
    return this.fetchAvailable ? `${PREVIEW_FETCH_PATH}?token=${token}` : `${PREVIEW_LEGACY_PREFIX}${token}`
  }
  async serveStream(request, response) {
    return serveLegacyStream(request, response, request => this.fetchStream(request))
  }
  async fetchStream(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return streamFailure(405, { Allow: 'GET, HEAD' })
    }
    const token = streamToken(request)
    const entry = this.streams.get(token)
    if (entry === undefined || entry.expiresAt <= Date.now()) {
      this.streams.delete(token)
      return streamFailure(404)
    }
    // Recheck realpath containment when reopening a ticket (e.g. after a symlink changes).
    try {
      if (entry.grant) {
        const current = sessionDirectories(this.ctx, entry.grant.sessionId)
        if (current?.workspaceId !== entry.grant.workspaceId || !current.paths.includes(entry.grant.path)) {
          this.streams.delete(token)
          return streamFailure(404)
        }
      }
      const target = await this.ctx.fs.resolve(entry.path, { signal: request.signal })
      if (!entry.root || !this.ctx.fs.contains(entry.root, target)) return streamFailure(404)
      entry.expiresAt = Date.now() + 30 * 60_000
      return await fileResponse(request, { ...entry, path: this.ctx.fs.processPath(target) })
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason
      if (['FS_NOT_FOUND', 'FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED'].includes(error?.code)) return streamFailure(404)
      throw error
    }
  }
  async resolveTarget(sessionId, relativePath, signal) {
    if (typeof sessionId !== 'string' || typeof relativePath !== 'string' || relativePath.trim().length === 0) {
      throw previewError(PREVIEW_ERROR_CODES.REQUEST_INCOMPLETE, 'preview request is incomplete')
    }
    const cwd = await sessionCwd(this.ctx, sessionId, signal)
    if (typeof cwd !== 'string' || cwd.length === 0) {
      throw previewError(PREVIEW_ERROR_CODES.WORKSPACE_UNAVAILABLE, 'the session workspace is unavailable')
    }
    const target = await this.ctx.fs.resolve(relativePath, { cwd, signal })
    const directories = sessionDirectories(this.ctx, sessionId)
    for (const path of directories?.paths ?? [cwd]) {
      let root
      try {
        root = await this.ctx.fs.resolve('.', { cwd: path, signal })
      } catch (error) {
        if (['FS_NOT_FOUND', 'FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED'].includes(error?.code)) continue
        throw error
      }
      if (!this.ctx.fs.contains(root, target)) continue
      const info = await this.ctx.fs.stat(target, signal)
      if (info?.type !== 'file') {
        throw previewError(PREVIEW_ERROR_CODES.NOT_REGULAR_FILE, 'preview target is not a regular file')
      }
      const grant = directories && { sessionId, workspaceId: directories.workspaceId, path }
      return { root, target, info, grant }
    }
    throw previewError(PREVIEW_ERROR_CODES.OUTSIDE_WORKSPACE, 'preview target must stay inside the current workspace')
  }
  async read(sessionId, relativePath) {
    const signal = AbortSignal.timeout(15_000)
    const { root, target, info, grant } = await this.resolveTarget(sessionId, relativePath, signal)
    const mime = previewType(target.displayPath)
    if (mime === undefined) {
      throw previewError(PREVIEW_ERROR_CODES.UNSUPPORTED_TYPE, 'this file type does not support inline preview yet; use Open instead')
    }
    const name = target.displayPath.split(/[\\/]/).pop() ?? relativePath
    // A desktop carrier may redirect across origins, where browsers ignore the
    // link's download attribute. Declare download intent in the response too.
    const downloadUrlFor = streamUrl => `${streamUrl}${streamUrl.includes('?') ? '&' : '?'}download=1`
    if (isOfficePreview(mime)) {
      assertOfficeSourceSize(Number(info?.size))
      const rendered = await renderOfficePreview(this.ctx.fs.processPath(target), signal)
      const streamUrl = this.issueStream(target, mime, Number(info.size), root, grant)
      return {
        path: relativePath, name,
        mime: 'text/html', bytes: rendered.bytes, encoding: 'utf8', data: rendered.html,
        officePreview: rendered.description, downloadUrl: downloadUrlFor(streamUrl),
      }
    }
    if (isStreamPreview(mime)) {
      const streamUrl = this.issueStream(target, mime, Number(info.size), root, grant)
      return {
        path: relativePath, name,
        mime, bytes: Number(info.size), encoding: 'url', data: streamUrl, downloadUrl: downloadUrlFor(streamUrl),
      }
    }
    assertInlinePreviewSize(mime, Number(info?.size))
    const bytes = await this.ctx.fs.readBytes(target, signal, previewLimit(mime))
    const streamUrl = this.issueStream(target, mime, bytes.byteLength, root, grant)
    return {
      path: relativePath, name,
      mime, bytes: bytes.byteLength,
      encoding: isTextPreview(mime) ? 'utf8' : 'base64',
      data: isTextPreview(mime) ? Buffer.from(bytes).toString('utf8') : Buffer.from(bytes).toString('base64'),
      downloadUrl: downloadUrlFor(streamUrl),
    }
  }
  async reveal(sessionId, relativePath) {
    const signal = AbortSignal.timeout(12_000)
    const { target } = await this.resolveTarget(sessionId, relativePath, signal)
    await revealInFileManager(this.ctx.fs.processPath(target), signal)
    return { path: relativePath, revealed: true }
  }
  async importFiles(sessionId, files) {
    if (typeof sessionId !== 'string') throw new Error('文件导入请求缺少会话')
    const signal = AbortSignal.timeout(120_000)
    const cwd = await sessionCwd(this.ctx, sessionId, signal)
    if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('当前会话没有可用的工作区')
    const root = await this.ctx.fs.resolve('.', { cwd, signal })
    const info = await this.ctx.fs.stat(root, signal)
    if (info?.type !== 'directory') throw new Error('当前会话工作区不可用')
    return { files: await importWorkspaceFiles(this.ctx.fs.processPath(root), files) }
  }
  async importNativeFiles(sessionId, grantID) {
    if (typeof sessionId !== 'string') throw new Error('文件导入请求缺少会话')
    const signal = AbortSignal.timeout(120_000)
    const cwd = await sessionCwd(this.ctx, sessionId, signal)
    if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('当前会话没有可用的工作区')
    const root = await this.ctx.fs.resolve('.', { cwd, signal })
    const info = await this.ctx.fs.stat(root, signal)
    if (info?.type !== 'directory') throw new Error('当前会话工作区不可用')
    return {
      files: await importGrantedWorkspaceFiles(
        this.ctx.fs.processPath(root), process.env.CHATECNU_WORK_FILE_INTAKE_ROOT, grantID,
      ),
    }
  }
}

Remote('read')(ArtifactPreviewService.prototype.read, {
  kind: 'method', name: 'read', static: false, private: false,
  addInitializer(initializer) { initializers.push(initializer) },
})
Remote('reveal')(ArtifactPreviewService.prototype.reveal, {
  kind: 'method', name: 'reveal', static: false, private: false,
  addInitializer(initializer) { initializers.push(initializer) },
})
Remote('importFiles')(ArtifactPreviewService.prototype.importFiles, {
  kind: 'method', name: 'importFiles', static: false, private: false,
  addInitializer(initializer) { initializers.push(initializer) },
})
Remote('importNativeFiles')(ArtifactPreviewService.prototype.importNativeFiles, {
  kind: 'method', name: 'importNativeFiles', static: false, private: false,
  addInitializer(initializer) { initializers.push(initializer) },
})
export default ArtifactPreviewService
