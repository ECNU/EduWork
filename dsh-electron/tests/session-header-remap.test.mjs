import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { rewriteSessionHeaderCwd, remapSessionLogCwd, sessionDirectoryCwd } from '../src/session-header-remap.mjs'

const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM)
const headerLine = cwd => JSON.stringify({ type: 'session', version: 4, id: 'session-x', createdAt: 1794645447166, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
const oldPath = 'D:\\Workspace\\EduWork\\wm13\\EduWork\\sample-workspace-internal'
const newPath = 'D:\\Workspace\\EduWork\\experiments\\accept-3\\root-import\\workspaces\\sample-workspace-internal'
const events = ['{"type":"event","seq":1,"kind":"message"}\n', '{"type":"event","seq":2,"kind":"message"}\n']
const artifact = cwd => Buffer.concat([frame(headerLine(cwd)), ...events.map(frame)])

test('rewrites the header cwd and preserves event frames byte-for-byte', () => {
  const after = rewriteSessionHeaderCwd(artifact(oldPath), { compressed: true, oldPath, newPath })
  // Only the header cwd changes; deterministic JSON+zstd means the result equals
  // a freshly built artifact with the new cwd, event frames included.
  assert.deepEqual(after, artifact(newPath))
})

test('the rewritten header frame decompresses with checksum validation', () => {
  const after = rewriteSessionHeaderCwd(artifact(oldPath), { compressed: true, oldPath, newPath })
  const headerFrame = frame(headerLine(newPath))
  const decoded = zstdDecompressSync(after.subarray(0, headerFrame.length))
  assert.equal(decoded.toString('utf8'), headerLine(newPath))
})

test('leaves the artifact unchanged when the header names a different cwd', () => {
  assert.equal(rewriteSessionHeaderCwd(artifact('D:\\other'), { compressed: true, oldPath, newPath }), null)
})

test('handles a plaintext .jsonl header', () => {
  const text = headerLine(oldPath) + events.join('')
  const after = rewriteSessionHeaderCwd(Buffer.from(text, 'utf8'), { compressed: false, oldPath, newPath })
  assert.deepEqual(after, Buffer.from(headerLine(newPath) + events.join(''), 'utf8'))
})

test('preserves undecodable bytes after the plaintext header', () => {
  const tail = Buffer.from([0xff, 0x80])
  const log = cwd => Buffer.concat([Buffer.from(headerLine(cwd)), tail])
  assert.deepEqual(rewriteSessionHeaderCwd(log(oldPath), { compressed: false, oldPath, newPath }), log(newPath))
})

test('reads only the first frame and keeps a torn event frame for DSH recovery', () => {
  const tail = frame(events[1]).subarray(0, 9)
  const log = cwd => Buffer.concat([frame(headerLine(cwd) + events[0]), tail])
  assert.deepEqual(rewriteSessionHeaderCwd(log(oldPath), { compressed: true, oldPath, newPath }), log(newPath))
})

test('supports Chinese workspace paths', () => {
  const cnOld = 'C:\\Users\\测试\\项目', cnNew = 'D:\\数据\\工作区\\项目'
  const after = rewriteSessionHeaderCwd(artifact(cnOld), { compressed: true, oldPath: cnOld, newPath: cnNew })
  assert.deepEqual(after, artifact(cnNew))
})

test('skips torn, non-zstd and non-session artifacts without throwing', () => {
  assert.equal(rewriteSessionHeaderCwd(Buffer.from('not zstd'), { compressed: true, oldPath, newPath }), null)
  assert.equal(rewriteSessionHeaderCwd(artifact(oldPath).subarray(0, 10), { compressed: true, oldPath, newPath }), null)
  assert.equal(rewriteSessionHeaderCwd(Buffer.concat([frame('{"type":"other"}\n')]), { compressed: true, oldPath, newPath }), null)
})

test('remapSessionLogCwd rewrites every session log under a project directory', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-session-remap-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const project = join(base, 'project')
  await mkdir(join(project, 'session-a'), { recursive: true })
  await mkdir(join(project, 'session-b'), { recursive: true })
  await writeFile(join(project, 'session-a', 'session.v4.jsonl.zstd'), artifact(oldPath))
  await writeFile(join(project, 'session-b', 'session.v4.jsonl.zstd'), artifact(oldPath))
  await writeFile(join(project, 'session-b', 'notes.txt'), 'leave me alone')
  await remapSessionLogCwd(project, oldPath, newPath)
  assert.deepEqual(await readdir(join(project, 'session-a')), ['session.v4.jsonl.zstd'])
  assert.deepEqual((await readdir(join(project, 'session-b'))).sort(), ['notes.txt', 'session.v4.jsonl.zstd'])
  for (const name of ['session-a', 'session-b']) {
    assert.deepEqual(await readFile(join(project, name, 'session.v4.jsonl.zstd')), artifact(newPath))
  }
  assert.equal(await readFile(join(project, 'session-b', 'notes.txt'), 'utf8'), 'leave me alone')
})

test('remapSessionLogCwd and sessionDirectoryCwd handle format v0 session.jsonl logs', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-session-v0-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const project = join(base, 'project')
  const v0Header = cwd => JSON.stringify({ type: 'session', version: 0, id: 'session-v0', createdAt: 100, cwd, delegationDepth: 0 }) + '\n'
  const v0Plain = v0Header(oldPath) + events[0]
  const v0Zstd = Buffer.concat([frame(v0Header(oldPath)), frame(events[0])])
  await mkdir(join(project, 'plain'), { recursive: true })
  await mkdir(join(project, 'zstd'), { recursive: true })
  await writeFile(join(project, 'plain', 'session.jsonl'), v0Plain)
  await writeFile(join(project, 'zstd', 'session.jsonl.zstd'), v0Zstd)
  assert.equal(await sessionDirectoryCwd(join(project, 'plain')), oldPath)
  assert.equal(await sessionDirectoryCwd(join(project, 'zstd')), oldPath)
  await remapSessionLogCwd(project, oldPath, newPath)
  assert.equal(await sessionDirectoryCwd(join(project, 'plain')), newPath)
  assert.equal(await sessionDirectoryCwd(join(project, 'zstd')), newPath)
})
