import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/client/file-preview.ts', import.meta.url))
const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
  platform: 'node',
})
const { openStudioFilePreview, openStudioNativeFile, resolveStudioPath } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'),
)

test('resolveStudioPath keeps relative paths inside workspace while preserving persisted absolute export paths', () => {
  assert.equal(resolveStudioPath('/workspace/demo', '资料/规则.md'), '/workspace/demo/资料/规则.md')
  assert.equal(resolveStudioPath('/workspace/demo/', './sub/note.md'), '/workspace/demo/sub/note.md')
  assert.equal(resolveStudioPath('/workspace/demo', '/exports/artifact_1/report.docx'), '/exports/artifact_1/report.docx')
  assert.equal(resolveStudioPath('C:\\work', 'C:\\saved exports\\中文 #50%.pptx'), 'C:\\saved exports\\中文 #50%.pptx')
  assert.throws(() => resolveStudioPath('', 'notes.md'), /workspace/)
  assert.throws(() => resolveStudioPath('/workspace/demo', '../secret.md'), /inside the current workspace/)
  assert.throws(() => resolveStudioPath('/workspace/demo', ''), /saved file/)
})

test('openStudioNativeFile reuses session.openWorkspacePath for both open and reveal actions', async () => {
  const requests = []
  const remote = {
    async openWorkspacePath(request) {
      requests.push(request)
      if (request.path.includes('blocked')) return { ok: false, error: { message: 'remote session cannot open desktop apps' } }
      return { ok: true }
    },
  }
  await openStudioNativeFile(remote, '/workspace/demo', 'notes/source.md')
  await openStudioNativeFile(remote, '/workspace/demo', '/exports/a1/slides.pptx', 'reveal')
  assert.deepEqual(requests, [
    { path: '/workspace/demo/notes/source.md' },
    { path: '/exports/a1/slides.pptx', action: 'reveal' },
  ])
  await assert.rejects(openStudioNativeFile(remote, '/workspace/demo', 'blocked.docx'), /remote session cannot open desktop apps/)
})

test('openStudioFilePreview requires owning session and saved path', () => {
  const addresses = []
  openStudioFilePreview({ openResource: address => addresses.push(address) }, 'session-9', 'C:/saved exports/中文 #50%.docx')
  assert.equal(addresses.length, 1)
  assert.match(addresses[0], /session-9/)
  assert.throws(() => openStudioFilePreview({ openResource() {} }, '', 'a.docx'), /Session/)
  assert.throws(() => openStudioFilePreview({ openResource() {} }, 'session-9', ''), /saved file/)
})
