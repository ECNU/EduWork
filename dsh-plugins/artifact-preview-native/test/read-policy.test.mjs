import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

let officeRenderError = null
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-typert-protocol') {
      return { url: 'virtual:typert-protocol', shortCircuit: true }
    }
    if (specifier === '@eduwork/dsh-artifact-services/office-preview') {
      return { url: 'virtual:office-preview', shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:typert-protocol') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const Remote = () => () => {}
          export class TypertRemoteService {
            constructor(ctx) { this.ctx = ctx }
          }
        `,
      }
    }
    if (url === 'virtual:office-preview') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const MAX_OFFICE_SOURCE_BYTES = 64 * 1024 * 1024
          export const MAX_OFFICE_PREVIEW_BYTES = 24 * 1024 * 1024
          export function assertOfficeSourceSize(size) {
            if (Number.isFinite(size) && size > MAX_OFFICE_SOURCE_BYTES) {
              throw new Error('Office 文件超过 64 MB，请使用本机应用打开')
            }
          }
          export async function renderOfficePreview() {
            if (globalThis.__testOfficeRenderError) throw globalThis.__testOfficeRenderError
            return { html: '<!doctype html><main>ok</main>', bytes: 32, description: { schemaVersion: 1, kind: 'document' } }
          }
        `,
      }
    }
    return next(url, context)
  },
})

const { default: ArtifactPreviewService } = await import('../lib/index.js')
test.after(() => {
  delete globalThis.__testOfficeRenderError
  hooks.deregister()
})

function createService({ files, contained = true }) {
  const readCalls = []
  const ctx = {
    sessions: {
      get: id => id === 'session-1' ? { header: { cwd: '/workspace' } } : undefined,
    },
    fs: {
      async resolve(target, { cwd }) {
        const displayPath = target === '.' ? cwd : `${cwd}/${target}`
        return { displayPath, raw: target }
      },
      contains: () => contained,
      async stat(target) {
        const entry = files[target.raw]
        if (!entry) throw Object.assign(new Error('missing'), { code: 'FS_NOT_FOUND' })
        return { type: entry.type ?? 'file', size: entry.size }
      },
      processPath: target => target.displayPath,
      async readBytes(target, _signal, limit) {
        readCalls.push({ path: target.raw, limit })
        return Buffer.from(files[target.raw].content ?? 'ok')
      },
    },
    inject() {},
    effect() {},
    get() { return undefined },
  }
  const service = new ArtifactPreviewService(ctx)
  service.fetchAvailable = true
  return { service, readCalls }
}

test('an additional directory ticket is revoked when the directory leaves its owning environment', async () => {
  const { service } = createService({ files: { '/extra/report.md': { size: 3, content: 'yes' } } })
  const resources = [{ kind: 'dir', path: '/workspace' }, { kind: 'dir', path: '/extra' }]
  const registry = {
    resolveBySession: () => ({ id: 'A', defaultEnvironmentId: 'env-A' }),
    environments: { get: id => id === 'env-A' ? { resources } : undefined },
  }
  service.ctx.get = name => name === 'workspaceRegistry' ? registry : undefined
  service.ctx.fs.resolve = async (path, { cwd }) => ({ raw: path, displayPath: path === '.' ? cwd : path })
  service.ctx.fs.contains = (root, target) => target.displayPath.startsWith(root.displayPath + '/')
  const before = await service.read('session-1', '/extra/report.md')
  assert.equal(before.data, 'yes')
  resources.pop()
  const response = await service.fetchStream(new Request('https://app' + before.downloadUrl))
  assert.equal(response.status, 404)
  assert.equal(service.streams.size, 0)
  await assert.rejects(service.read('session-1', '/extra/report.md'), /inside the current workspace/)
})

test('oversized inline text and images fail upfront without reading bytes or leaking stream tickets', async () => {
  const { service, readCalls } = createService({
    files: {
      'huge.md': { size: 3 * 1024 * 1024, content: 'x' },
      'huge.png': { size: 17 * 1024 * 1024, content: 'x' },
      'small.md': { size: 12, content: '# small note' },
    },
  })
  await assert.rejects(service.read('session-1', 'huge.md'), err => {
    assert.match(err.message, /2 MB inline preview limit; use Open instead/)
    assert.equal(err.code, 'ARTIFACT_PREVIEW_TOO_LARGE')
    assert.equal(err.isDSHRemoteError, true)
    assert.deepEqual(err.details, { limitMB: 2 })
    return true
  })
  await assert.rejects(service.read('session-1', 'huge.png'), err => {
    assert.match(err.message, /16 MB inline preview limit; use Open instead/)
    assert.equal(err.code, 'ARTIFACT_PREVIEW_TOO_LARGE')
    assert.deepEqual(err.details, { limitMB: 16 })
    return true
  })
  assert.deepEqual(readCalls, [])
  assert.equal(service.streams.size, 0)

  const ok = await service.read('session-1', 'small.md')
  assert.equal(ok.encoding, 'utf8')
  assert.equal(ok.data, '# small note')
  assert.match(ok.downloadUrl, /^\/api\/artifactPreview\/file\?token=[A-Za-z0-9_-]{32}&download=1$/)
  assert.equal(readCalls.length, 1)
  assert.equal(service.streams.size, 1)
})

test('oversized or failed Office conversions and workspace escapes never leak stream tickets', async () => {
  const oversized = createService({
    files: { 'deck.pptx': { size: 65 * 1024 * 1024 } },
  })
  await assert.rejects(oversized.service.read('session-1', 'deck.pptx'), /超过 64 MB/)
  assert.equal(oversized.service.streams.size, 0)

  const renderFailure = createService({
    files: { 'report.docx': { size: 4096 } },
  })
  globalThis.__testOfficeRenderError = new Error('Office 预览运行时尚未就绪，请稍后重试')
  try {
    await assert.rejects(renderFailure.service.read('session-1', 'report.docx'), /尚未就绪/)
    assert.equal(renderFailure.service.streams.size, 0)
  } finally {
    delete globalThis.__testOfficeRenderError
  }

  const escaped = createService({
    files: { '../secret.mp4': { size: 1024 } },
    contained: false,
  })
  await assert.rejects(escaped.service.read('session-1', '../secret.mp4'), err => {
    assert.match(err.message, /inside the current workspace/)
    assert.equal(err.code, 'ARTIFACT_PREVIEW_OUTSIDE_WORKSPACE')
    assert.equal(err.isDSHRemoteError, true)
    assert.deepEqual(err.details, {})
    return true
  })
  assert.equal(escaped.service.streams.size, 0)

  const unsupported = createService({
    files: { 'archive.zip': { size: 512 } },
  })
  await assert.rejects(unsupported.service.read('session-1', 'archive.zip'), err => {
    assert.match(err.message, /does not support inline preview/)
    assert.equal(err.code, 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE')
    assert.equal(err.isDSHRemoteError, true)
    assert.deepEqual(err.details, {})
    return true
  })
  assert.equal(unsupported.service.streams.size, 0)
})

test('large audio and video files stream via opaque URL without calling readBytes', async () => {
  const { service, readCalls } = createService({
    files: { 'lecture.mp4': { size: 220 * 1024 * 1024 } },
  })
  const preview = await service.read('session-1', 'lecture.mp4')
  assert.equal(preview.encoding, 'url')
  assert.equal(preview.mime, 'video/mp4')
  assert.equal(preview.bytes, 220 * 1024 * 1024)
  assert.equal(preview.downloadUrl, `${preview.data}&download=1`)
  assert.deepEqual(readCalls, [])
  assert.equal(service.streams.size, 1)
})
