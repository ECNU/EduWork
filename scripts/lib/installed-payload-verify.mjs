import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { statEntry } from './build-util.mjs'

export const installedUninstallerName = 'Uninstall EduWork-Electron.exe'
const installerFiles = new Set([
  installedUninstallerName,
  '7zip-installer-LICENSE.txt',
  '7zip-installer-COPYING.txt',
  'uninstallerIcon.ico',
])

async function inventory(root) {
  if (!(await statEntry(root))?.isDirectory()) throw new Error(`Expected a real payload directory: ${root}`)
  const files = new Map()
  async function walk(directory) {
    for (const name of await readdir(directory)) {
      const path = join(directory, name)
      const stat = await statEntry(path)
      if (stat?.isDirectory()) await walk(path)
      else if (stat?.isFile()) files.set(relative(root, path), stat.size)
      else throw new Error(`Payload entry is missing or is not a regular file or directory: ${path}`)
    }
  }
  await walk(root)
  return files
}

async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function verifyInstalledPayload({ source, installDir }) {
  const expected = await inventory(source)
  const actual = await inventory(installDir)
  for (const name of installerFiles) {
    if (expected.has(name)) throw new Error(`Candidate includes a reserved installer file: ${name}`)
    if (!actual.delete(name)) throw new Error(`Installed payload is missing an installer file: ${name}`)
  }
  for (const [name, bytes] of expected) {
    if (!actual.has(name)) throw new Error(`Installed payload is missing: ${name}`)
    if (actual.get(name) !== bytes) throw new Error(`Installed payload size differs: ${name}`)
  }
  for (const name of actual.keys()) {
    if (!expected.has(name)) throw new Error(`Unexpected installed file: ${name}`)
  }
  for (const name of expected.keys()) {
    if (await digest(join(source, name)) !== await digest(join(installDir, name))) {
      throw new Error(`Installed payload SHA-256 differs: ${name}`)
    }
  }
  return { files: expected.size, installerFiles: installerFiles.size }
}
