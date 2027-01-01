// Pack and verify Windows installed-layout `resources/product/d` into
// `resources/product/app.asar/dsh` + `resources/product/app.asar.unpacked/dsh`.
// Aligns with upstream DSH 0.3.0-rc.5 (`apps/desktop/scripts/windows-runtime-signature.mjs`,
// `scripts/libreoffice-packages.mjs`, `apps/desktop/scripts/windows-asar-unpack.mjs`)
// while keeping `resources/app/` and Go updater identity checks intact.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { finished } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { run } from './build-util.mjs'
import { resolveLockedUpstreamCommit } from './windows-installer-ui.mjs'
import { RUNTIME_LAYOUT_ASAR_DSH } from '../../dsh-host/runtime-layout.mjs'

const BUILDER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../electron-builder')

const STATIC_UNPACK_DIR_PREFIXES = Object.freeze([
  'node_modules/@deepseek-ai/dsh-app-cast/native/bin/',
  'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/',
  'node_modules/@deepseek-ai/dsh-cua-animations/native/bin/',
  'node_modules/@deepseek-ai/dsh-cua-macos/native/bin/',
  'node_modules/@vscode/ripgrep/bin/',
  'node_modules/@eduwork/node_modules/@remotion/compositor-win32-x64-msvc/',
  'node_modules/@eduwork/node_modules/@esbuild/win32-x64/',
  'node_modules/@eduwork/dsh-artifact-services/python/',
  'node_modules/@eduwork/dsh-artifact-services/templates/',
  'node_modules/@eduwork/dsh-artifact-services/media/bgm/',
  'node_modules/@eduwork/dsh-verymath/skills/AI4Math-MathTool/skills/math-glossary/',
  'node_modules/@eduwork/dsh-verymath/skills/AI4Math-Optimization/skills/osqp-solver/',
  'node_modules/@eduwork/dsh-verymath/skills/AI4Math-Lean-Agents/skills/lean-runtime/',
  'node_modules/@eduwork/dsh-verymath/skills/AI4Math-Paper-Reading/skills/after-ocr/',
])

const STATIC_UNPACK_EXACT_FILES = new Set([
  'node_modules/@eduwork/dsh-artifact-services/lib/speech.ps1',
  'node_modules/@eduwork/dsh-media-openai/lib/resize-image.py',
])

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const toPosix = path => path.split(sep).join('/')

// Load the exact release scripts beside the already-installed builder dependencies.
// The build checkout may be sparse or patched, so read the locked Git objects.
async function windowsScanners(upstream, builderRoot) {
  if (!upstream) throw new Error('Windows ASAR: pinned DSH checkout is required')
  const commit = await resolveLockedUpstreamCommit()
  const dir = await mkdtemp(join(builderRoot, 'node_modules', '.dsh-asar-'))
  try {
    const archive = join(dir, 'scripts.tar')
    await run('git', ['-C', upstream, 'archive', '--output', archive, commit,
      'scripts/libreoffice-packages.mjs', 'apps/desktop/scripts/*.mjs'])
    await run('tar', ['-xf', archive, '-C', dir])
    const load = path => import(pathToFileURL(join(dir, path)).href)
    const { windowsRuntimeCode } = await load('apps/desktop/scripts/windows-runtime-signature.mjs')
    const { officePackageDirectories } = await load('scripts/libreoffice-packages.mjs')
    return { windowsRuntimeCode, officePackageDirectories }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Keep third-party files ahead of DSH, product dependencies and plugin entry points.
function archiveGroup({ rel }) {
  if (!rel.includes('/') || rel.endsWith('/package.json') || /^node_modules\/@(eduwork|chatecnu-work)\/[^/]+\/lib\//.test(rel)) return 3
  if (rel.startsWith('node_modules/@eduwork/node_modules/')) return 2
  return Number(rel.startsWith('node_modules/@deepseek-ai/'))
}

export function matchesStaticUnpackRule(rel) {
  if (STATIC_UNPACK_EXACT_FILES.has(rel)) return true
  if (STATIC_UNPACK_DIR_PREFIXES.some(prefix => rel.startsWith(prefix))) return true
  if (/(?:^|\/)@vscode\/ripgrep-[^/]+\/bin\//u.test(rel)) return true
  if (/(?:^|\/)spawn-helper$/u.test(rel)) return true
  if (/(?:^|\/)frame-forwarding\.json$/u.test(rel)) return true
  if (/\.node$/iu.test(rel)) return true
  return false
}

export async function collectWindowsAsarUnpackSet(dRoot, relativeFiles, {
  upstream, builderRoot = BUILDER_ROOT, target = { platform: 'win32', arch: 'x64' }, requireOfficeKit = false,
}) {
  const hasOffice = existsSync(join(dRoot, 'node_modules/@deepseek-ai/libreoffice-kit/package.json'))
  if (requireOfficeKit && !hasOffice) throw new Error('Windows ASAR: @deepseek-ai/libreoffice-kit is missing')
  const { windowsRuntimeCode, officePackageDirectories } = await windowsScanners(upstream, builderRoot)
  const [office, code] = await Promise.all([
    hasOffice ? officePackageDirectories(dRoot, target) : [],
    windowsRuntimeCode(dRoot),
  ])
  const relativeName = path => toPosix(relative(dRoot, path))
  const peFiles = code.map(relativeName)
  const officePrefixes = office.map(path => relativeName(path) + '/').sort((a, b) => a.localeCompare(b, 'en'))
  const unpacked = new Set(peFiles)
  for (const rel of relativeFiles) {
    if (unpacked.has(rel)) continue
    if (matchesStaticUnpackRule(rel) || officePrefixes.some(prefix => rel.startsWith(prefix))) {
      unpacked.add(rel)
    }
  }
  return { unpacked, peFiles, officePrefixes }
}

async function walkRealTree(root) {
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`Windows ASAR: expected a real directory: ${root}`)
  }
  const directories = []
  const files = []
  const seenLower = new Set()
  async function visit(directory, prefix) {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    for (const entry of entries) {
      const abs = join(directory, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const lower = rel.toLowerCase()
      if (seenLower.has(lower)) {
        throw new Error(`Windows ASAR: case-insensitive path collision: ${rel}`)
      }
      seenLower.add(lower)
      const info = await lstat(abs)
      if (info.isSymbolicLink()) {
        throw new Error(`Windows ASAR: symbolic link is not allowed in runtime tree: ${rel}`)
      }
      if (info.isDirectory()) {
        directories.push(rel)
        await visit(abs, rel)
      } else if (info.isFile()) {
        files.push({ rel, abs, stat: info })
      } else {
        throw new Error(`Windows ASAR: unsupported filesystem entry: ${rel}`)
      }
    }
  }
  await visit(root, '')
  return { directories, files }
}

async function digestFilesConcurrently(fileEntries) {
  const digests = new Map()
  let next = 0
  let failure
  async function worker() {
    while (failure === undefined && next < fileEntries.length) {
      const entry = fileEntries[next++]
      try {
        const bytes = await readFile(entry.abs)
        digests.set(entry.rel, { size: bytes.length, sha256: sha256(bytes) })
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, fileEntries.length) }, worker))
  if (failure !== undefined) throw failure.error
  return digests
}

function loadLockedAsar(builderRoot = BUILDER_ROOT) {
  const requireBuilder = createRequire(join(builderRoot, 'package.json'))
  return requireBuilder('@electron/asar')
}

function collectHeaderFiles(node, prefix = '', result = new Map()) {
  if (!node || typeof node !== 'object' || !node.files) return result
  for (const [name, child] of Object.entries(node.files)) {
    const rel = prefix ? `${prefix}/${name}` : name
    if (child.files) collectHeaderFiles(child, rel, result)
    else result.set(rel, child)
  }
  return result
}

/**
 * Verify every logical file in `app.asar` and every physical file in `app.asar.unpacked`
 * against the exact pre-pack inventory, rejecting missing/extra entries, links, inline PEs,
 * or byte drift.
 */
export async function verifyWindowsProductAsar({ product, expectedFiles, unpackedFiles, peFiles, asarModule }) {
  const asar = asarModule ?? loadLockedAsar()
  const asarPath = join(product, 'app.asar')
  const unpackedRoot = join(product, 'app.asar.unpacked')
  const asarStat = await lstat(asarPath)
  if (!asarStat.isFile() || asarStat.isSymbolicLink() || asarStat.size <= 0) {
    throw new Error('Windows ASAR: app.asar is missing or invalid')
  }
  asar.uncache(asarPath)
  const raw = asar.getRawHeader(asarPath)
  const headerFiles = collectHeaderFiles(raw.header)
  const dataOffset = 8 + raw.headerSize

  if (headerFiles.size !== expectedFiles.size) {
    throw new Error(`Windows ASAR: logical file count mismatch (archive=${headerFiles.size}, expected=${expectedFiles.size})`)
  }
  for (const pe of peFiles) {
    const entry = headerFiles.get(`dsh/${pe}`)
    if (!entry || entry.unpacked !== true || entry.link !== undefined) {
      throw new Error(`Windows ASAR: PE binary must be unpacked: ${pe}`)
    }
  }

  const handle = await open(asarPath, 'r')
  let unpackedBytes = 0
  try {
    for (const [rel, expected] of expectedFiles) {
      const archiveKey = `dsh/${rel}`
      const entry = headerFiles.get(archiveKey)
      if (!entry) throw new Error(`Windows ASAR: missing logical entry: ${archiveKey}`)
      if (entry.link !== undefined) throw new Error(`Windows ASAR: unexpected link entry: ${archiveKey}`)
      if (Number(entry.size) !== expected.size) {
        throw new Error(`Windows ASAR: size mismatch for ${archiveKey} (archive=${entry.size}, expected=${expected.size})`)
      }
      const expectUnpacked = unpackedFiles.has(rel)
      if (Boolean(entry.unpacked) !== expectUnpacked) {
        throw new Error(`Windows ASAR: unpacked state mismatch for ${archiveKey}`)
      }
      if (expectUnpacked) {
        const physical = join(unpackedRoot, 'dsh', rel)
        const info = await lstat(physical)
        if (!info.isFile() || info.isSymbolicLink()) {
          throw new Error(`Windows ASAR: expected real unpacked file: ${physical}`)
        }
        const bytes = await readFile(physical)
        if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256) {
          throw new Error(`Windows ASAR: unpacked file bytes changed: ${rel}`)
        }
        unpackedBytes += bytes.length
      } else {
        const offset = Number(entry.offset)
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw new Error(`Windows ASAR: invalid archive offset for ${archiveKey}`)
        }
        const buf = Buffer.alloc(expected.size)
        if (expected.size > 0) {
          const { bytesRead } = await handle.read(buf, 0, expected.size, dataOffset + offset)
          if (bytesRead !== expected.size) {
            throw new Error(`Windows ASAR: short read for ${archiveKey}`)
          }
        }
        if (sha256(buf) !== expected.sha256) {
          throw new Error(`Windows ASAR: packed file bytes changed: ${rel}`)
        }
      }
    }
  } finally {
    await handle.close()
  }

  if (unpackedFiles.size > 0) {
    const actualUnpacked = await walkRealTree(unpackedRoot)
    if (actualUnpacked.files.length !== unpackedFiles.size) {
      throw new Error(`Windows ASAR: unpacked file count mismatch (actual=${actualUnpacked.files.length}, expected=${unpackedFiles.size})`)
    }
    for (const file of actualUnpacked.files) {
      if (!file.rel.startsWith('dsh/') || !unpackedFiles.has(file.rel.slice(4))) {
        throw new Error(`Windows ASAR: unexpected unpacked file: ${file.rel}`)
      }
    }
  } else if (existsSync(unpackedRoot)) {
    throw new Error('Windows ASAR: unexpected app.asar.unpacked directory when no files are unpacked')
  }

  return {
    totalFiles: expectedFiles.size,
    packedFiles: expectedFiles.size - unpackedFiles.size,
    unpackedFiles: unpackedFiles.size,
    peFiles: peFiles.length,
    asarBytes: asarStat.size,
    unpackedBytes,
  }
}

// Keep the dependency bytes at the same file offset when a plugin changes the index.
// Use the public Pickle codec already used by electron-builder. File offsets stay relative to the body.
async function alignAsarIndex(asarPath, asar, builderRoot) {
  const { headerString, headerSize } = asar.getRawHeader(asarPath)
  const start = 8 + headerSize
  // The current ~10 MiB index can grow to 16 MiB without shifting the compressed payload.
  const boundary = 8 * 1024 * 1024
  const padding = Math.ceil(start / boundary) * boundary - start
  if (!padding) return
  const pickle = createRequire(join(builderRoot, 'package.json'))('chromium-pickle-js')
  const header = pickle.createEmpty(), size = pickle.createEmpty()
  header.writeString(headerString + ' '.repeat(padding))
  size.writeUInt32(header.toBuffer().length)
  async function* aligned() {
    yield size.toBuffer()
    yield header.toBuffer()
    yield* createReadStream(asarPath, { start })
  }
  await atomicWriteFile(asarPath, aligned())
}

async function atomicWriteFile(filePath, content) {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, filePath)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Seal `product/d` into `product/app.asar/dsh` + `product/app.asar.unpacked/dsh`,
 * verify every byte, then replace `product/d` and record `runtimeLayout: 'asar-dsh'`.
 */
export async function packWindowsProductAsar({
  product,
  upstream,
  asarModule,
  builderRoot = BUILDER_ROOT,
  target = { platform: 'win32', arch: 'x64' },
  requireOfficeKit = false,
}) {
  product = resolve(product)
  const dRoot = join(product, 'd')
  const asarPath = join(product, 'app.asar')
  const unpackedRoot = join(product, 'app.asar.unpacked')
  if (existsSync(asarPath) || existsSync(unpackedRoot)) {
    throw new Error('Windows ASAR: target product already contains app.asar or app.asar.unpacked')
  }
  // Pre-read and validate both manifests before creating archives so malformed JSON
  // or unexpected DSH_MEDIA_NODE_ENV fails cleanly without writing partial files.
  const assemblyPath = join(product, 'assembly.json')
  const assemblyRaw = await readFile(assemblyPath, 'utf8')
  const assembly = JSON.parse(assemblyRaw)
  const nextAssemblyRaw = JSON.stringify({ ...assembly, runtimeLayout: RUNTIME_LAYOUT_ASAR_DSH }, null, 2) + '\n'

  const resourcesPath = join(product, 'desktop-resources.json')
  let resourcesRaw = null
  let nextResourcesRaw = null
  if (existsSync(resourcesPath)) {
    resourcesRaw = await readFile(resourcesPath, 'utf8')
    const resources = JSON.parse(resourcesRaw)
    const media = resources?.environment?.DSH_MEDIA_NODE_ENV
    if (media === 'd/node_modules/@eduwork') {
      resources.environment.DSH_MEDIA_NODE_ENV = 'app.asar/dsh/node_modules/@eduwork'
      nextResourcesRaw = JSON.stringify(resources, null, 2) + '\n'
    } else if (media === 'd') {
      resources.environment.DSH_MEDIA_NODE_ENV = 'app.asar/dsh'
      nextResourcesRaw = JSON.stringify(resources, null, 2) + '\n'
    } else if (media !== undefined) {
      throw new Error(`Windows ASAR: unexpected DSH_MEDIA_NODE_ENV in desktop-resources.json: ${String(media)}`)
    }
  }

  const asar = asarModule ?? loadLockedAsar(builderRoot)
  const { directories, files } = await walkRealTree(dRoot)
  const relativeFiles = files.map(f => f.rel)
  const [expectedFiles, { unpacked: unpackedFiles, peFiles, officePrefixes }] = await Promise.all([
    digestFilesConcurrently(files),
    collectWindowsAsarUnpackSet(dRoot, relativeFiles, { upstream, builderRoot, target, requireOfficeKit }),
  ])

  files.sort((a, b) => archiveGroup(a) - archiveGroup(b))
  const streams = [
    { type: 'directory', path: 'dsh', unpacked: false },
    ...directories.map(dir => ({
      type: 'directory',
      path: `dsh/${dir}`,
      unpacked: false,
    })),
    ...files.map(file => ({
      type: 'file',
      path: `dsh/${file.rel}`,
      unpacked: unpackedFiles.has(file.rel),
      stat: file.stat,
      streamGenerator: () => createReadStream(file.abs),
    })),
  ]

  let assemblyUpdated = false
  let resourcesUpdated = false
  let removingLoose = false
  try {
    const out = await asar.createPackageFromStreams(asarPath, streams)
    await finished(out)
    await alignAsarIndex(asarPath, asar, builderRoot)
    const summary = await verifyWindowsProductAsar({
      product,
      expectedFiles,
      unpackedFiles,
      peFiles,
      asarModule: asar,
    })

    // Verification passed: commit pre-validated manifests atomically, then retire loose `product/d`.
    await atomicWriteFile(assemblyPath, nextAssemblyRaw)
    assemblyUpdated = true
    if (nextResourcesRaw !== null) {
      await atomicWriteFile(resourcesPath, nextResourcesRaw)
      resourcesUpdated = true
    }
    removingLoose = true
    await rm(dRoot, { recursive: true, force: false })
    return { ...summary, officePackageCount: officePrefixes.length }
  } catch (error) {
    if (removingLoose) {
      throw new Error(`Windows ASAR: failed while retiring loose product/d (${error.message}); discard this candidate directory`, { cause: error })
    }
    const rollbackErrors = []
    if (resourcesUpdated && resourcesRaw !== null) {
      try { await atomicWriteFile(resourcesPath, resourcesRaw) } catch (e) { rollbackErrors.push(`restore desktop-resources.json: ${e.message}`) }
    }
    if (assemblyUpdated) {
      try { await atomicWriteFile(assemblyPath, assemblyRaw) } catch (e) { rollbackErrors.push(`restore assembly.json: ${e.message}`) }
    }
    try { await rm(asarPath, { force: true }) } catch (e) { rollbackErrors.push(`remove app.asar: ${e.message}`) }
    try { await rm(unpackedRoot, { recursive: true, force: true }) } catch (e) { rollbackErrors.push(`remove app.asar.unpacked: ${e.message}`) }
    if (rollbackErrors.length > 0) {
      throw new Error(`Windows ASAR failed (${error.message}); rollback incomplete: ${rollbackErrors.join('; ')}`, { cause: error })
    }
    throw error
  }
}
