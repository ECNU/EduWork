import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { sessionFrames } from '../../dsh-plugins/workbench-native/lib/import-zstd.js'

const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const SESSION_LOG = /^session\.v\d+\.jsonl(?:\.zstd)?$/u

// Only the first frame belongs to the header. Leave later frames (including
// a torn tail) to DSH, and preserve bytes after the first line verbatim.
function readHeader(bytes, compressed) {
  try {
    const frame = compressed ? sessionFrames(bytes).next().value : bytes
    if (!frame) return null
    const content = compressed ? zstdDecompressSync(frame) : frame
    const newline = content.indexOf(10)
    const end = newline < 0 ? content.length : newline
    const header = JSON.parse(content.toString('utf8', 0, end))
    if (header?.type !== 'session' || typeof header.cwd !== 'string') return null
    return { header, tail: content.subarray(end), frameLength: frame.length }
  } catch { return null }
}

export function rewriteSessionHeaderCwd(bytes, { compressed, oldPath, newPath }) {
  const parsed = readHeader(bytes, compressed)
  if (!parsed || parsed.header.cwd !== oldPath) return null
  parsed.header.cwd = newPath
  const content = Buffer.concat([Buffer.from(JSON.stringify(parsed.header)), parsed.tail])
  if (!compressed) return content
  return Buffer.concat([zstdCompressSync(content, CHECKSUM_OPTIONS), bytes.subarray(parsed.frameLength)])
}

// A project directory holds one subdirectory per session; rewrite each session
// log whose header still names the old workspace path. Unparsable artifacts are
// left untouched so a corrupt source session cannot block the whole import.
export async function remapSessionLogCwd(projectDir, oldPath, newPath) {
  const rewritten = []
  for (const sessionName of await readdir(projectDir)) {
    const sessionDir = join(projectDir, sessionName)
    for (const name of await readdir(sessionDir).catch(() => [])) {
      if (!SESSION_LOG.test(name)) continue
      const path = join(sessionDir, name)
      const bytes = await readFile(path)
      const next = rewriteSessionHeaderCwd(bytes, { compressed: name.endsWith('.zstd'), oldPath, newPath })
      if (next === null) continue
      await writeFile(path, next)
      rewritten.push(`${sessionName}/${name}`)
    }
  }
  return rewritten
}

// Classify a session subdirectory by its first readable header. Lossy project
// keys can map two workspaces to one directory, so ownership must come from
// the header cwd, never from the directory name. Null when nothing is readable.
export async function sessionDirectoryCwd(sessionDir) {
  for (const name of await readdir(sessionDir).catch(() => [])) {
    if (!SESSION_LOG.test(name)) continue
    const bytes = await readFile(join(sessionDir, name)).catch(() => null)
    if (!bytes) continue
    const parsed = readHeader(bytes, name.endsWith('.zstd'))
    if (parsed) return parsed.header.cwd
  }
  return null
}
