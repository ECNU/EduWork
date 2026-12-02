// Read one release ZIP member without a locale-dependent tar process or
// loading the entire archive into memory. The archive is never extracted.
import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'

const MAX_DIRECTORY = 128 * 1024 * 1024
const U32_MAX = 0xffffffff
const safeNumber = value => {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Unsupported ZIP offset or size')
  return n
}
const requireZip = (condition, message) => { if (!condition) throw new Error(message) }

async function readAt(handle, position, length, fileSize) {
  requireZip(Number.isSafeInteger(position + length) && position >= 0 && length >= 0 && position + length <= fileSize, 'Truncated ZIP range')
  const data = Buffer.alloc(length)
  for (let offset = 0; offset < length;) {
    const { bytesRead } = await handle.read(data, offset, length - offset, position + offset)
    requireZip(bytesRead > 0, 'Truncated ZIP read')
    offset += bytesRead
  }
  return data
}

async function directory(handle, fileSize) {
  const tailSize = Math.min(fileSize, 22 + 65535)
  const tail = await readAt(handle, fileSize - tailSize, tailSize, fileSize)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break }
  }
  requireZip(eocd >= 0, 'ZIP end record is missing')
  requireZip(tail.readUInt16LE(eocd + 4) === 0 && tail.readUInt16LE(eocd + 6) === 0, 'Multi-disk ZIP is unsupported')
  let count = tail.readUInt16LE(eocd + 10), size = tail.readUInt32LE(eocd + 12), offset = tail.readUInt32LE(eocd + 16)
  requireZip(tail.readUInt16LE(eocd + 8) === count, 'Inconsistent ZIP entry count')
  let end = fileSize - tailSize + eocd
  if (count === 0xffff || size === U32_MAX || offset === U32_MAX) {
    const legacy = { count, size, offset }
    const locator = await readAt(handle, end - 20, 20, fileSize)
    requireZip(locator.readUInt32LE(0) === 0x07064b50 && locator.readUInt32LE(4) === 0 && locator.readUInt32LE(16) === 1, 'Invalid ZIP64 locator')
    const zip64Offset = safeNumber(locator.readBigUInt64LE(8))
    const record = await readAt(handle, zip64Offset, 56, fileSize)
    const recordSize = safeNumber(record.readBigUInt64LE(4))
    requireZip(record.readUInt32LE(0) === 0x06064b50 && recordSize >= 44 && zip64Offset + 12 + recordSize === end - 20, 'Invalid ZIP64 end record')
    requireZip(record.readUInt32LE(16) === 0 && record.readUInt32LE(20) === 0 && record.readBigUInt64LE(24) === record.readBigUInt64LE(32), 'Multi-disk ZIP64 is unsupported')
    count = safeNumber(record.readBigUInt64LE(32)); size = safeNumber(record.readBigUInt64LE(40)); offset = safeNumber(record.readBigUInt64LE(48))
    requireZip((legacy.count === 0xffff || legacy.count === count) && (legacy.size === U32_MAX || legacy.size === size) && (legacy.offset === U32_MAX || legacy.offset === offset), 'ZIP64 end record contradicts ZIP end record')
    end = zip64Offset
  }
  requireZip(size <= MAX_DIRECTORY && count <= Math.floor(size / 46) && offset + size === end, 'Invalid or oversized ZIP directory')
  return { data: await readAt(handle, offset, size, fileSize), count, offset }
}

function findEntry(data, count, name) {
  const wanted = Buffer.from(name, 'utf8')
  let offset = 0, found
  for (let i = 0; i < count; i++) {
    requireZip(offset + 46 <= data.length && data.readUInt32LE(offset) === 0x02014b50, 'Invalid ZIP directory entry')
    const nameSize = data.readUInt16LE(offset + 28), extraSize = data.readUInt16LE(offset + 30), commentSize = data.readUInt16LE(offset + 32)
    const nameEnd = offset + 46 + nameSize, extraEnd = nameEnd + extraSize, end = extraEnd + commentSize
    requireZip(end <= data.length && nameSize > 0, 'Truncated ZIP directory entry')
    if (data.subarray(offset + 46, nameEnd).equals(wanted)) {
      requireZip(!found, `Duplicate ZIP entry: ${name}`)
      found = { name: wanted, flags: data.readUInt16LE(offset + 8), method: data.readUInt16LE(offset + 10), crc: data.readUInt32LE(offset + 16), compressed: data.readUInt32LE(offset + 20), size: data.readUInt32LE(offset + 24), offset: data.readUInt32LE(offset + 42) }
      requireZip(data.readUInt16LE(offset + 34) === 0, 'Multi-disk ZIP entry is unsupported')
      requireZip(!(found.flags & (1 | 64)) && [0, 8].includes(found.method), 'Encrypted or unsupported ZIP entry')
      const type = (data.readUInt32LE(offset + 38) >>> 16) & 0xf000
      requireZip(type === 0 || type === 0x8000, 'ZIP member is not a regular file')
      let zip64 = false
      for (let p = nameEnd; p < extraEnd;) {
        requireZip(p + 4 <= extraEnd, 'Truncated ZIP extra field')
        const id = data.readUInt16LE(p), length = data.readUInt16LE(p + 2), next = p + 4 + length
        requireZip(next <= extraEnd, 'Truncated ZIP extra field')
        if (id === 1) {
          requireZip(!zip64, 'Duplicate ZIP64 extra field'); zip64 = true
          let field = p + 4
          for (const key of ['size', 'compressed', 'offset']) if (found[key] === U32_MAX) {
            requireZip(field + 8 <= next, 'Missing ZIP64 size or offset')
            found[key] = safeNumber(data.readBigUInt64LE(field)); field += 8
          }
        }
        p = next
      }
      requireZip(zip64 || ![found.size, found.compressed, found.offset].includes(U32_MAX), 'Missing ZIP64 extra field')
    }
    offset = end
  }
  requireZip(offset === data.length, 'Unexpected ZIP directory bytes')
  requireZip(found, `ZIP entry is unavailable: ${name}`)
  return found
}

export async function readZipEntry(archive, name, { hash = false, limit = 2 << 20 } = {}) {
  requireZip(typeof name === 'string' && name.length > 0 && !name.includes('\0'), 'Invalid ZIP entry name')
  requireZip(Number.isSafeInteger(limit) && limit >= 0, 'Invalid ZIP entry limit')
  const handle = await open(archive, 'r')
  try {
    const fileSize = safeNumber((await handle.stat()).size)
    const index = await directory(handle, fileSize)
    const entry = findEntry(index.data, index.count, name)
    requireZip(hash || entry.size <= limit, `ZIP entry is too large: ${name}`)
    const local = await readAt(handle, entry.offset, 30, fileSize)
    requireZip(local.readUInt32LE(0) === 0x04034b50 && local.readUInt16LE(6) === entry.flags && local.readUInt16LE(8) === entry.method, 'ZIP local header differs from directory')
    const nameSize = local.readUInt16LE(26), extraSize = local.readUInt16LE(28)
    const localName = await readAt(handle, entry.offset + 30, nameSize, fileSize)
    requireZip(localName.equals(entry.name), 'ZIP local filename differs from directory')
    if (!(entry.flags & 8)) {
      const sizes = { size: local.readUInt32LE(22), compressed: local.readUInt32LE(18) }
      const extra = await readAt(handle, entry.offset + 30 + nameSize, extraSize, fileSize)
      let zip64 = false
      for (let p = 0; p < extra.length;) {
        requireZip(p + 4 <= extra.length, 'Truncated ZIP local extra field')
        const id = extra.readUInt16LE(p), next = p + 4 + extra.readUInt16LE(p + 2)
        requireZip(next <= extra.length, 'Truncated ZIP local extra field')
        if (id === 1) {
          requireZip(!zip64, 'Duplicate ZIP64 local extra field'); zip64 = true
          let field = p + 4
          for (const key of ['size', 'compressed']) if (sizes[key] === U32_MAX) {
            requireZip(field + 8 <= next, 'Missing ZIP64 local size')
            sizes[key] = safeNumber(extra.readBigUInt64LE(field)); field += 8
          }
        }
        p = next
      }
      requireZip(zip64 || !Object.values(sizes).includes(U32_MAX), 'Missing ZIP64 local extra field')
      requireZip(local.readUInt32LE(14) === entry.crc && sizes.compressed === entry.compressed && sizes.size === entry.size, 'ZIP local CRC or size differs from directory')
    }
    const start = entry.offset + 30 + nameSize + extraSize
    requireZip(Number.isSafeInteger(start + entry.compressed) && start + entry.compressed <= index.offset, 'ZIP member overlaps directory')
    let bytes = 0, crc = 0
    const digest = createHash('sha256'), chunks = []
    const output = new Writable({ write(chunk, encoding, done) {
      bytes += chunk.length
      if (bytes > entry.size || (!hash && bytes > limit)) return done(new Error(`ZIP entry is too large: ${name}`))
      crc = crc32(chunk, crc)
      if (hash) digest.update(chunk); else chunks.push(chunk)
      done()
    } })
    const input = entry.compressed ? handle.createReadStream({ start, end: start + entry.compressed - 1, autoClose: false }) : Readable.from([])
    const inflate = entry.method === 8 ? createInflateRaw() : null
    await pipeline(...[input, inflate, output].filter(Boolean))
    requireZip(bytes === entry.size && (crc >>> 0) === entry.crc && (!inflate || inflate.bytesWritten === entry.compressed), `Corrupt ZIP entry: ${name}`)
    return hash ? { sha256: digest.digest('hex'), bytes } : Buffer.concat(chunks, bytes)
  } finally { await handle.close() }
}
