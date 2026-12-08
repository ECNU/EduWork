// Puts the pinned draw.io web app (drawio.lock.json) in vendor/drawio: the
// files the offline canvas and the background renderer load, with drawio/
// laid over them (an entry page and configuration that reach no service, and a
// service worker that unregisters itself), listed with their SHA-256 in
// vendor/drawio/.vendored.json for the archive check. A downloaded draw.war can
// be given instead of fetching it: node scripts/vendor-drawio.mjs [draw.war]
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'

const KEEP = [
  /^(images|img|math4|shapes|styles)\//,
  /^js\//,
  /^mxgraph\//,
  /^resources\/dia(_zh)?\.txt$/,
]
// Sources, other editors' integrations and features the canvas leaves off. libavoid-js (LGPL-2.1, its LICENSE
// kept beside it) stays: the canvas and the tools route orthogonal edges around shapes with it.
const DROP = [
  /^js\/(cryptojs|deflate|diagramly|dropbox|elk|freehand|gliffy|grapheditor|jquery|jszip|mermaid|onedrive|orgchart|rough|sanitizer|simplepeer|spin)\//,
  /^js\/libavoid-js\/(CLAUDE|README)\.md$/,
  /^js\/(clear|embed\.dev|export-init|export|integrate\.min|math-print|open|orgchart\.min|viewer-static\.min|viewer\.min|vsdxImporter)\.js$/,
  /^mxgraph\/(src\/|mxClient\.js$|css\/explorer\.css$)/,
]
const root = fileURLToPath(new URL('..', import.meta.url))
const target = join(root, 'vendor', 'drawio'), stampFile = join(target, '.vendored.json'), overlay = join(root, 'drawio')
const lock = JSON.parse(await readFile(join(root, 'drawio.lock.json'), 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function pinned({ url, sha256: expected }, local) {
  let bytes
  if (local) bytes = await readFile(local)
  else {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (sha256(bytes) !== expected) throw new Error(`${local ?? url}: sha256 ${sha256(bytes)}, expected ${expected}`)
  return bytes
}

async function overlayFiles() {
  const entries = await readdir(overlay, { recursive: true, withFileTypes: true })
  return Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [relative(overlay, path).split('\\').join('/'), await readFile(path)]
  }))
}

const laid = await overlayFiles()
const recipe = { lock, keep: KEEP.map(String), drop: DROP.map(String), overlay: Object.fromEntries(laid.map(([name, data]) => [name, sha256(data)])) }
const vendored = JSON.parse(await readFile(stampFile, 'utf8').catch(() => '{}'))
if (JSON.stringify(vendored.recipe) !== JSON.stringify(recipe)) {
  const wanted = name => KEEP.some(pattern => pattern.test(name)) && !DROP.some(pattern => pattern.test(name))
  const files = new Map(Object.entries(unzipSync(await pinned(lock.war, process.argv[2]), { filter: entry => wanted(entry.name) }))
    .filter(([name]) => !name.endsWith('/')))
  for (const [name, data] of laid) files.set(name, data)
  files.set('LICENSE', await pinned(lock.license))
  files.set('VERSION', Buffer.from(`${lock.version}\n`))
  const sorted = [...files].sort(([a], [b]) => a < b ? -1 : 1)
  const staging = `${target}.${process.pid}.tmp`
  await rm(staging, { recursive: true, force: true })
  for (const [name, data] of sorted) {
    await mkdir(dirname(join(staging, name)), { recursive: true })
    await writeFile(join(staging, name), data)
  }
  await writeFile(join(staging, '.vendored.json'), JSON.stringify({ recipe, files: Object.fromEntries(sorted.map(([name, data]) => [name, sha256(data)])) }, null, 1) + '\n')
  await rm(target, { recursive: true, force: true })
  await rename(staging, target)
  console.log(`draw.io ${lock.version}: ${sorted.length} files in vendor/drawio`)
}
