import { createHash } from 'node:crypto'
import { lstat, open, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const scopes = new Set(['@deepseek-ai', '@chatecnu-work', '@eduwork'])
const entries = dir => readdir(dir, { withFileTypes: true }).catch(() => [])

async function readFirstByte(path) {
  const file = await open(path, 'r')
  try {
    await file.read(Buffer.alloc(1), 0, 1, 0)
  } finally {
    await file.close()
  }
}

// Overlap cold Windows file opens with Host startup. The Host still loads and
// verifies its own inputs. Only visit regular files in the packaged tree.
export async function warmStartupFiles({
  product, userData, version, cancelled, platform = process.platform, dataLayout = 'portable', read = readFirstByte,
}) {
  // The portable pack omits dataLayout. Only installed builds set it today.
  if (platform !== 'win32' || dataLayout !== 'portable') return
  const key = createHash('sha256').update(JSON.stringify([product, version])).digest('hex').slice(0, 20)
  const marker = join(userData, '.eduwork-startup-' + key)
  if (await lstat(marker).catch(() => null)) return
  const runtime = join(product, 'd')
  const modules = join(runtime, 'node_modules')
  for (const dir of [product, runtime, modules]) {
    if (!(await lstat(dir).catch(() => null))?.isDirectory()) return
  }

  const deadline = performance.now() + 20000
  const stopped = () => cancelled() || performance.now() >= deadline
  const packages = [], scripts = [], locales = []
  for (const entry of await entries(modules)) {
    if (stopped() || packages.length >= 1024) break
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(modules, entry.name)
    if (!entry.name.startsWith('@')) packages.push({ dir })
    else {
      for (const pkg of await entries(dir)) {
        if (packages.length >= 1024) break
        if (pkg.isDirectory() && pkg.name !== 'node_modules') {
          packages.push({ dir: join(dir, pkg.name), bundled: scopes.has(entry.name) })
        }
      }
    }
  }

  // Keep file handles bounded and stop scheduling as soon as the app exits.
  async function each(items, visit) {
    let next = 0
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (!stopped() && next < items.length) await visit(items[next++])
    }))
  }
  async function warm(path) {
    try { await read(path) } catch { /* Optional files can disappear during launch. */ }
  }
  await each(packages, async ({ dir, bundled }) => {
    for (const file of await entries(dir)) {
      if (stopped()) return
      const path = join(dir, file.name)
      if (file.isFile() && file.name === 'package.json') await warm(path)
      if (!bundled || !file.isDirectory() || !['lib', 'locale'].includes(file.name)) continue
      const list = file.name === 'lib' ? scripts : locales
      const extension = file.name === 'lib' ? /\.[cm]?js$/ : /\.json$/
      for (const child of await entries(path)) {
        if (scripts.length + locales.length >= 4000) break
        if (child.isFile() && extension.test(child.name)) list.push(join(path, child.name))
      }
    }
  })
  await each(scripts, warm)
  await each(locales, warm)
  if (!stopped() && packages.length) await writeFile(marker, '', { flag: 'wx' }).catch(() => {})
}
