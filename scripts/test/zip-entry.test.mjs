import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { ZipWriter } from '../lib/zip.mjs'
import { readZipEntry } from '../lib/zip-entry.mjs'
import { windowsTarExecutable } from '../lib/build-util.mjs'

const name = 'EduWork/resources/app/eduwork.desktop.json'
const body = Buffer.from('{"productVersion":"0.4.15","shell":"electron"}')
async function fixture(t, entries = [[name, body]]) {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-zip-entry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = join(root, 'release.zip'), writer = await ZipWriter.create(archive)
  for (const [path, data, options] of entries) await writer.addEntry(path, data, options)
  await writer.close()
  return archive
}
const digest = data => createHash('sha256').update(data).digest('hex')

test('reads metadata among UTF-8 resource names independently of Windows tar locale', async t => {
  const archive = await fixture(t, [
    ['EduWork/skills/论文/证明路径.md', Buffer.from('证明')], [name, body],
    ['EduWork/skills/研究/全局依赖图.md', Buffer.from('依赖')],
    ['EduWork/skills/数学/笔记_🧮.md', Buffer.from('计算')],
  ])
  assert.deepEqual(await readZipEntry(archive, name), body)
  assert.equal((await readZipEntry(archive, 'EduWork/skills/论文/证明路径.md')).toString(), '证明')
  if (process.platform === 'win32') {
    const tar = windowsTarExecutable()
    const version = spawnSync(tar, ['--version'], { encoding: 'utf8', windowsHide: true })
    const previous = spawnSync(tar, ['-xOf', archive, name], { encoding: 'utf8', windowsHide: true })
    const locale = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[cultureinfo]::CurrentCulture.Name; [cultureinfo]::CurrentCulture.TextInfo.ANSICodePage; [Console]::OutputEncoding.CodePage'], { encoding: 'utf8', windowsHide: true })
    t.diagnostic(JSON.stringify({ tar: version.stdout?.trim(), locale: locale.stdout?.trim(), oldReaderExit: previous.status, oldReaderError: previous.stderr?.trim() }))
    // Diagnostic only: tar behavior depends on the Windows image and locale.
    // The production indexed reader above must always pass.
  }
})

test('stored, deflated and empty members retain bytes, CRC and streamed hashes', async t => {
  for (const data of [Buffer.alloc(0), body, Buffer.alloc(8 << 20, 65)]) {
    for (const compress of [false, true]) {
      const archive = await fixture(t, [[name, data, { compress }]])
      assert.deepEqual(await readZipEntry(archive, name, { hash: true }), { sha256: digest(data), bytes: data.length })
      if (data.length <= 2 << 20) assert.deepEqual(await readZipEntry(archive, name), data)
      else await assert.rejects(readZipEntry(archive, name), /too large/)
    }
  }
})

test('missing and duplicate selected members are rejected', async t => {
  const archive = await fixture(t)
  await assert.rejects(readZipEntry(archive, 'missing'), /unavailable/)
  const duplicate = await fixture(t, [[name, body], [name, body]])
  await assert.rejects(readZipEntry(duplicate, name), /Duplicate/)
})

test('rejects damaged content, mismatched local name, unsupported encryption and truncation', async t => {
  for (const mutation of ['crc', 'local-name', 'encryption', 'truncated', 'size', 'local-crc', 'local-size', 'symlink']) {
    const archive = await fixture(t, [[name, body, { compress: false }]])
    let bytes = await readFile(archive)
    const central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
    if (mutation === 'crc') bytes[30 + Buffer.byteLength(name)] ^= 1
    if (mutation === 'local-name') bytes[30] ^= 1
    if (mutation === 'encryption') bytes.writeUInt16LE(0x0801, central + 8)
    if (mutation === 'truncated') bytes = bytes.subarray(0, bytes.length - 1)
    if (mutation === 'size') bytes.writeUInt32LE(body.length - 1, central + 24)
    if (mutation === 'local-crc') bytes.writeUInt32LE(0, 14)
    if (mutation === 'local-size') bytes.writeUInt32LE(body.length - 1, 22)
    if (mutation === 'symlink') bytes.writeUInt32LE(0xa1ff0000, central + 38)
    await writeFile(archive, bytes)
    await assert.rejects(readZipEntry(archive, name), /Corrupt|differs|unsupported|missing|too large|regular file/)
  }
})

test('ZIP64 end records and member size/offset extras are read without changing payload', async t => {
  const archive = await fixture(t)
  const source = await readFile(archive), end = source.length - 22
  const centralOffset = source.readUInt32LE(end + 16)
  const central = Buffer.from(source.subarray(centralOffset, end))
  const extra = Buffer.alloc(28)
  extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2)
  extra.writeBigUInt64LE(BigInt(central.readUInt32LE(24)), 4)
  extra.writeBigUInt64LE(BigInt(central.readUInt32LE(20)), 12)
  extra.writeBigUInt64LE(BigInt(central.readUInt32LE(42)), 20)
  for (const offset of [20, 24, 42]) central.writeUInt32LE(0xffffffff, offset)
  central.writeUInt16LE(extra.length, 30)
  const zip64 = Buffer.alloc(56), locator = Buffer.alloc(20), eocd = Buffer.from(source.subarray(end))
  zip64.writeUInt32LE(0x06064b50, 0); zip64.writeBigUInt64LE(44n, 4)
  zip64.writeBigUInt64LE(1n, 24); zip64.writeBigUInt64LE(1n, 32)
  zip64.writeBigUInt64LE(BigInt(central.length + extra.length), 40); zip64.writeBigUInt64LE(BigInt(centralOffset), 48)
  locator.writeUInt32LE(0x07064b50, 0); locator.writeBigUInt64LE(BigInt(end + extra.length), 8); locator.writeUInt32LE(1, 16)
  eocd.writeUInt16LE(0xffff, 8); eocd.writeUInt16LE(0xffff, 10)
  eocd.writeUInt32LE(0xffffffff, 12); eocd.writeUInt32LE(0xffffffff, 16)
  await writeFile(archive, Buffer.concat([source.subarray(0, centralOffset), central, extra, zip64, locator, eocd]))
  assert.deepEqual(await readZipEntry(archive, name), body)
  assert.deepEqual(await readZipEntry(archive, name, { hash: true }), { sha256: digest(body), bytes: body.length })
  const conflicting = await readFile(archive)
  conflicting.writeUInt32LE(1, conflicting.length - 22 + 16)
  await writeFile(archive, conflicting)
  await assert.rejects(readZipEntry(archive, name), /contradicts/)
})

test('local ZIP64 sizes must be present and match the central directory', async t => {
  const archive = await fixture(t, [[name, body, { compress: false }]])
  const source = await readFile(archive), endOffset = source.length - 22, centralOffset = source.readUInt32LE(endOffset + 16)
  const headerEnd = 30 + Buffer.byteLength(name), header = Buffer.from(source.subarray(0, headerEnd))
  const extra = Buffer.alloc(20), end = Buffer.from(source.subarray(endOffset))
  extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2)
  extra.writeBigUInt64LE(BigInt(body.length), 4); extra.writeBigUInt64LE(BigInt(body.length), 12)
  header.writeUInt32LE(0xffffffff, 18); header.writeUInt32LE(0xffffffff, 22); header.writeUInt16LE(extra.length, 28)
  end.writeUInt32LE(centralOffset + extra.length, 16)
  const bytes = Buffer.concat([header, extra, source.subarray(headerEnd, endOffset), end])
  await writeFile(archive, bytes)
  assert.deepEqual(await readZipEntry(archive, name), body)
  bytes.writeBigUInt64LE(BigInt(body.length - 1), headerEnd + 4)
  await writeFile(archive, bytes)
  await assert.rejects(readZipEntry(archive, name), /differs/)
  bytes.writeUInt16LE(2, headerEnd)
  await writeFile(archive, bytes)
  await assert.rejects(readZipEntry(archive, name), /Missing ZIP64/)
})

test('data-descriptor archives and ZIP comments do not change member selection', async t => {
  const archive = await fixture(t)
  const source = await readFile(archive), oldEnd = source.length - 22, centralOffset = source.readUInt32LE(oldEnd + 16)
  const local = Buffer.from(source.subarray(0, centralOffset)), central = Buffer.from(source.subarray(centralOffset, oldEnd)), end = Buffer.from(source.subarray(oldEnd))
  const descriptor = Buffer.alloc(16), comment = Buffer.from('a comment with PK\x05\x06 inside')
  descriptor.writeUInt32LE(0x08074b50, 0)
  central.copy(descriptor, 4, 16, 28)
  local.writeUInt16LE(0x0808, 6); local.fill(0, 14, 26); central.writeUInt16LE(0x0808, 8)
  end.writeUInt32LE(centralOffset + descriptor.length, 16); end.writeUInt16LE(comment.length, 20)
  await writeFile(archive, Buffer.concat([local, descriptor, central, end, comment]))
  assert.deepEqual(await readZipEntry(archive, name), body)
})

test('a large archive and streamed extractor hash do not require archive-sized memory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-large-zip-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = join(root, 'large.zip'), writer = await ZipWriter.create(archive)
  const block = Buffer.alloc(32 << 20, 65)
  for (let i = 0; i < 8; i++) await writer.addEntry(`unused-${i}.bin`, block, { compress: false })
  await writer.addEntry('Setup.exe', block, { compress: false })
  await writer.addEntry(name, body)
  await writer.close()
  const module = new URL('../lib/zip-entry.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--max-old-space-size=32', '--input-type=module', '-e', `
    import { readZipEntry } from ${JSON.stringify(module)};
    const archive = process.argv[1];
    const identity = await readZipEntry(archive, ${JSON.stringify(name)});
    const hash = await readZipEntry(archive, 'Setup.exe', {hash:true});
    console.log(JSON.stringify({identity:identity.toString(),hash,maxRSS:process.resourceUsage().maxRSS}));
  `, archive], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.equal(result.identity, body.toString())
  assert.deepEqual(result.hash, { sha256: digest(block), bytes: block.length })
  // The archive is 288 MiB; a full-buffer reader would exceed this ceiling.
  assert.ok(result.maxRSS < 192 * 1024, `ZIP reader used ${result.maxRSS} KiB RSS`)
  t.diagnostic(`288 MiB ZIP: reader peak RSS ${result.maxRSS} KiB`)
})
