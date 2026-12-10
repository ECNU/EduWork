import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { ZipWriter } from '../lib/zip.mjs'
import { readZipEntry, extractZip } from '../lib/zip-entry.mjs'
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
  const zip64Out = await mkdtemp(join(tmpdir(), 'eduwork-zip64-extract-'))
  t.after(() => rm(zip64Out, { recursive: true, force: true }))
  await extractZip(archive, zip64Out)
  assert.deepEqual(await readFile(join(zip64Out, ...name.split('/'))), body)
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
  const ddOut = await mkdtemp(join(tmpdir(), 'eduwork-dd-extract-'))
  t.after(() => rm(ddOut, { recursive: true, force: true }))
  await extractZip(archive, ddOut)
  assert.deepEqual(await readFile(join(ddOut, ...name.split('/'))), body)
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

test('extractZip unpacks UTF-8, empty, nested, long and large members without tar.exe', async t => {
  const large = Buffer.alloc(1024 * 1024 + 17, 0x5a)
  const longSegment = 'smoothing_bias_variance_balance_for_polynomial_wasserstein_rate'
  const longRel = `EduWork/skills/a/${longSegment}/${longSegment}/${longSegment}/note.yaml`
  const entries = [
    ['EduWork/skills/论文/证明路径.md', Buffer.from('证明')],
    ['EduWork/skills/数学/笔记_🧮.md', Buffer.from('计算')],
    ['EduWork/empty.txt', Buffer.alloc(0)],
    ['EduWork/large.bin', large, { compress: true }],
    ['EduWork/stored.bin', Buffer.from('stored-bytes'), { compress: false }],
    [longRel, Buffer.from('long-path-ok')],
  ]
  const archive = await fixture(t, entries)
  const out = await mkdtemp(join(tmpdir(), 'eduwork-zip-extract-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  await extractZip(archive, out)
  for (const [rel, expected] of entries) {
    const file = join(out, ...rel.split('/'))
    const actual = await readFile(process.platform === 'win32' && file.length >= 240 ? `\\\\?\\${file}` : file)
    assert.deepEqual(actual, expected, rel)
  }
})

test('extractZip rejects traversal, symlinks, duplicate paths and corrupt payloads', async t => {
  for (const badPath of ['../escape.txt', 'EduWork/../../escape.txt', '/abs.txt', 'EduWork\\win.txt']) {
    const archive = await fixture(t, [[badPath, Buffer.from('bad')]])
    const out = await mkdtemp(join(tmpdir(), 'eduwork-zip-bad-'))
    t.after(() => rm(out, { recursive: true, force: true }))
    await assert.rejects(extractZip(archive, out), /Unsafe|Absolute|Invalid|escapes/)
  }
  const dup = await fixture(t, [['EduWork/File.txt', Buffer.from('a')], ['EduWork/file.txt', Buffer.from('b')]])
  const dupOut = await mkdtemp(join(tmpdir(), 'eduwork-zip-dup-'))
  t.after(() => rm(dupOut, { recursive: true, force: true }))
  await assert.rejects(extractZip(dup, dupOut), /Duplicate/)

  const sym = await fixture(t, [['EduWork/link', Buffer.from('target'), { compress: false }]])
  const symBytes = await readFile(sym)
  symBytes.writeUInt32LE(0xa1ff0000, symBytes.indexOf(Buffer.from('504b0102', 'hex')) + 38)
  await writeFile(sym, symBytes)
  const symOut = await mkdtemp(join(tmpdir(), 'eduwork-zip-sym-'))
  t.after(() => rm(symOut, { recursive: true, force: true }))
  await assert.rejects(extractZip(sym, symOut), /regular file/)

  const badCrc = await fixture(t, [[name, body, { compress: false }]])
  const crcBytes = await readFile(badCrc)
  crcBytes[30 + Buffer.byteLength(name)] ^= 1
  await writeFile(badCrc, crcBytes)
  const crcOut = await mkdtemp(join(tmpdir(), 'eduwork-zip-crc-'))
  t.after(() => rm(crcOut, { recursive: true, force: true }))
  await assert.rejects(extractZip(badCrc, crcOut), /Corrupt/)

  // Small deflate member with trailing garbage bytes must be rejected.
  const trailing = await fixture(t, [[name, Buffer.from('hello '.repeat(12)), { compress: true }]])
  const trailingBytes = await readFile(trailing)
  const centralOff = trailingBytes.indexOf(Buffer.from('504b0102', 'hex'))
  const oldEnd = trailingBytes.length - 22
  const extraGarbage = Buffer.from('XYZ')
  const patchedLocal = Buffer.from(trailingBytes.subarray(0, centralOff))
  patchedLocal.writeUInt32LE(patchedLocal.readUInt32LE(18) + extraGarbage.length, 18)
  const patchedCentral = Buffer.from(trailingBytes.subarray(centralOff, oldEnd))
  patchedCentral.writeUInt32LE(patchedCentral.readUInt32LE(20) + extraGarbage.length, 20)
  const patchedEnd = Buffer.from(trailingBytes.subarray(oldEnd))
  patchedEnd.writeUInt32LE(centralOff + extraGarbage.length, 16)
  await writeFile(trailing, Buffer.concat([patchedLocal, extraGarbage, patchedCentral, patchedEnd]))
  const trailingOut = await mkdtemp(join(tmpdir(), 'eduwork-zip-trailing-'))
  t.after(() => rm(trailingOut, { recursive: true, force: true }))
  await assert.rejects(extractZip(trailing, trailingOut), /Corrupt/)

  // File/directory collisions in both orders must be rejected.
  const fileThenDir = await fixture(t, [['EduWork/item', Buffer.from('a')], ['EduWork/item/child.txt', Buffer.from('b')]])
  const out1 = await mkdtemp(join(tmpdir(), 'eduwork-zip-col1-'))
  t.after(() => rm(out1, { recursive: true, force: true }))
  await assert.rejects(extractZip(fileThenDir, out1))

  const dirThenFile = await fixture(t, [['EduWork/item/child.txt', Buffer.from('a')], ['EduWork/item', Buffer.from('b')]])
  const out2 = await mkdtemp(join(tmpdir(), 'eduwork-zip-col2-'))
  t.after(() => rm(out2, { recursive: true, force: true }))
  await assert.rejects(extractZip(dirThenFile, out2), /collides/)
})

test('reads and extracts ZipWriter archives with exactly 65,535 members without a ZIP64 locator', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-zip-65535-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = join(root, 'exact-65535.zip')
  const writer = await ZipWriter.create(archive)
  const empty = Buffer.alloc(0)
  for (let i = 0; i < 65534; i++) await writer.addEntry(`p/${i}`, empty, { compress: false })
  await writer.addEntry(name, body, { compress: false })
  await writer.close()
  assert.deepEqual(await readZipEntry(archive, name), body)
  const out = join(root, 'out')
  await extractZip(archive, out)
  assert.deepEqual(await readFile(join(out, ...name.split('/'))), body)
  assert.deepEqual(await readFile(join(out, 'p', '0')), empty)
})

test('extractZip streams 12+ large members without MaxListenersExceededWarning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-zip-many-large-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = join(root, 'many-large.zip'), writer = await ZipWriter.create(archive)
  const payload = Buffer.alloc(300 * 1024, 0x42)
  for (let i = 0; i < 12; i++) await writer.addEntry(`EduWork/large-${i}.bin`, payload, { compress: false })
  await writer.close()
  const warnings = []
  const onWarning = warning => warnings.push(warning)
  process.on('warning', onWarning)
  try {
    const out = join(root, 'out')
    await extractZip(archive, out)
    assert.deepEqual(await readFile(join(out, 'EduWork', 'large-11.bin')), payload)
  } finally {
    process.off('warning', onWarning)
  }
  assert.equal(warnings.filter(w => w.name === 'MaxListenersExceededWarning').length, 0)
})
