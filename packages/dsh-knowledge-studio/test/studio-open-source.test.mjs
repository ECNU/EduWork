import assert from 'node:assert/strict'
import test from 'node:test'
import { bindStudioFileRemote, openStudioNativeFile, openStudioFilePreview } from '../src/client/file-preview.ts'

test('Studio only reads desktopFiles from its injected scope and releases the route on unload', async () => {
  const calls = []
  const route = name => async request => { calls.push([name, request]); return { ok: true } }
  let mount
  const remote = bindStudioFileRemote({
    remote: {
      session: { openWorkspacePath: route('legacy') },
      get desktopFiles() { assert.fail('desktopFiles is unavailable outside the injected scope') },
    },
    inject(names, apply) {
      assert.deepEqual(names, ['remote.desktopFiles'])
      mount = apply
    },
  })
  const open = () => openStudioNativeFile(remote, '/work', 'report.docx')
  await open()
  let dispose
  mount({
    remote: { desktopFiles: { open: route('desktop') } },
    effect(setup) { dispose = setup() },
  })
  await open()
  await openStudioNativeFile(remote, '/work', 'report.docx', 'reveal')
  dispose()
  await open()
  const path = '/work/report.docx'
  assert.deepEqual(calls, [
    ['legacy', { path }],
    ['desktop', { path }],
    ['desktop', { path, action: 'reveal' }],
    ['legacy', { path }],
  ])
})

test('open the evidence on the Host using the owning workspace and the native desktop route', async () => {
  const opened = []
  const remote = {
    desktopFiles: { open: async request => { opened.push(request); return { ok: true, value: { opened: true } } } },
    session: { openWorkspacePath: () => assert.fail('unexpected legacy dispatch') },
  }
  await openStudioNativeFile(remote, 'C:/projects/session A', './材料/报告.pdf')
  await openStudioNativeFile(remote, '/work', '/another/doc.txt')
  await openStudioNativeFile(remote, 'C:/work', 'doc.pdf', 'reveal')
  assert.deepEqual(opened, [
    { path: 'C:/projects/session A/材料/报告.pdf' },
    { path: '/another/doc.txt' },
    { path: 'C:/work/doc.pdf', action: 'reveal' },
  ])
})

test('invalid file paths are rejected before invoking a native action', async () => {
  const remote = { desktopFiles: { open: () => assert.fail('unexpected dispatch') } }
  for (const path of [String.raw`\\server\share\file.txt`, '../outside', 'D:note.md', './C:/other/file', './D:note.md', '/exports/../file']) {
    await assert.rejects(openStudioNativeFile(remote, 'C:/work', path, 'reveal'), { code: 'STUDIO_PATH_TRAVERSAL' })
  }
  await assert.rejects(openStudioNativeFile(remote, 'relative', 'note.md'), { code: 'STUDIO_WORKSPACE_MISSING' })
})

test('a failed or cancelled desktop request cannot trigger a second open through the session', async () => {
  let retries = 0
  const remote = {
    desktopFiles: { open: async () => ({ ok: false, error: { message: 'Host declined', code: 'DENIED', details: { action: 'reveal' } } }) },
    session: { openWorkspacePath: () => { retries++; return { ok: true } } },
  }
  await assert.rejects(openStudioNativeFile(remote, '/a', 'demo.md', 'reveal'), {
    message: 'Host declined', code: 'DENIED', details: { action: 'reveal' },
  })
  remote.desktopFiles.open = async () => { throw new Error('cancelled') }
  await assert.rejects(openStudioNativeFile(remote, '/a', 'demo.md'), /cancelled/)
  assert.equal(retries, 0)
})

test('a legacy Host uses its session route and missing endpoints fail before opening', async () => {
  const opened = []
  const remote = { session: { openWorkspacePath: async request => { opened.push(request); return { ok: true } } } }
  await openStudioNativeFile(remote, '/project/', 'old.docx')
  await assert.rejects(openStudioNativeFile({}, '/project', 'old.docx'), /unavailable/)
  await assert.rejects(openStudioNativeFile(remote, '', 'old.docx'), /workspace/)
  await assert.rejects(openStudioNativeFile(remote, '/project', ''), /saved file/)
  assert.deepEqual(opened, [{ path: '/project/old.docx' }])
})

test('preview keeps the owning Studio session even when a second session has the same filename', () => {
  const targets = []
  const sidebar = { openResource: address => targets.push(address) }
  for (const id of ['first', 'second']) openStudioFilePreview(sidebar, id, 'export.pdf')
  assert.equal(targets.length, 2)
  assert.notEqual(targets[0], targets[1])
  assert.throws(() => openStudioFilePreview(sidebar, '', 'export.pdf'), /Session/)
})
