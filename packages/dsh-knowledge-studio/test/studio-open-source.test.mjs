import assert from 'node:assert/strict'
import test from 'node:test'
import { openStudioSource, openStudioFilePreview } from '../src/client/file-preview.ts'

test('open the evidence on the Host using the owning workspace and the native desktop route', async () => {
  const opened = []
  const remote = {
    desktopFiles: { open: async request => { opened.push(request.path); return { ok: true, value: { opened: true } } } },
    session: { openWorkspacePath: () => assert.fail('unexpected legacy dispatch') },
  }
  await openStudioSource(remote, 'C:/projects/session A', './材料/报告.pdf')
  await openStudioSource(remote, '/work', '/another/doc.txt')
  await openStudioSource(remote, 'C:/work', String.raw`\\server\share\file.txt`)
  assert.deepEqual(opened, ['C:/projects/session A/材料/报告.pdf', '/another/doc.txt', String.raw`\\server\share\file.txt`])
})

test('a failed or cancelled desktop request cannot trigger a second open through the session', async () => {
  let retries = 0
  const remote = {
    desktopFiles: { open: async () => ({ ok: false, error: { message: 'Host declined' } }) },
    session: { openWorkspacePath: () => { retries++; return { ok: true } } },
  }
  await assert.rejects(openStudioSource(remote, '/a', 'demo.md'), /Host declined/)
  remote.desktopFiles.open = async () => { throw new Error('cancelled') }
  await assert.rejects(openStudioSource(remote, '/a', 'demo.md'), /cancelled/)
  assert.equal(retries, 0)
})

test('a legacy Host uses its session route and missing endpoints fail before opening', async () => {
  const opened = []
  const remote = { session: { openWorkspacePath: async request => { opened.push(request); return { ok: true } } } }
  await openStudioSource(remote, '/project/', 'old.docx')
  await assert.rejects(openStudioSource({}, '/project', 'old.docx'), /unavailable/)
  await assert.rejects(openStudioSource(remote, '', 'old.docx'), /absolute/)
  await assert.rejects(openStudioSource(remote, '/project', ''), /absolute/)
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
