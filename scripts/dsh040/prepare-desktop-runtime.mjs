// Prepare only a new, independent tree. The source is shared with the Web checks.
import { cp, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { adaptPinnedBundleSource } from '../lib/optional-bundle-source.mjs'
import { adaptBrowserStorage, browserStoragePatch } from './browser-storage.mjs'
import { desktopManifest040 } from './desktop-manifest.mjs'
import { desktopBundlePatch, verifyDesktopRuntime040 } from './desktop-inputs.mjs'

// Accept --workspace-browser for older callers. Storage isolation is always on.
const { values } = parseArgs({ options: { runtime: { type: 'string' }, output: { type: 'string' }, 'workspace-browser': { type: 'boolean' } } })
if (!values.runtime || !values.output) throw new Error('Use --runtime <0.4 npm Runtime> --output <new desktop directory>')
const source = resolve(values.runtime), output = resolve(values.output)
const receipt = await verifyDesktopRuntime040(source, { original: true })
const from = await realpath(source)
const to = join(await realpath(dirname(output)), basename(output))
const diff = relative(from, to)
if (!isAbsolute(diff) && !diff.startsWith('..' + sep)) throw new Error('Desktop output cannot be inside the source')
await mkdir(output)
for (const name of await readdir(source)) {
  await cp(join(source, name), join(output, name), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
}
async function checkPath(path) {
  if (await realpath(path) !== join(to, relative(output, path))) throw new Error('Unexpected linked desktop file')
}
async function apply(patch, adapt) {
  const entry = join(output, 'node_modules', patch.package, patch.file)
  await checkPath(entry)
  const manifest = JSON.parse(await readFile(join(output, 'node_modules', patch.package, 'package.json'), 'utf8'))
  if (manifest.name !== patch.package || manifest.version !== patch.version) throw new Error('Unexpected desktop package')
  await writeFile(entry, adapt(await readFile(entry), patch))
  receipt.compatibilityPatches.push(patch)
}
const manifestFile = join(output, 'package.json')
await checkPath(manifestFile)
const manifest = await desktopManifest040(output)
await apply(desktopBundlePatch, adaptPinnedBundleSource)
await apply(browserStoragePatch, adaptBrowserStorage)
await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n')
const receiptFile = join(output, '.chatecnu-dsh-runtime.json')
await checkPath(receiptFile)
await writeFile(receiptFile, JSON.stringify(receipt, null, 2) + '\n')
await verifyDesktopRuntime040(output)
await verifyDesktopRuntime040(source, { original: true })
console.log('Prepared isolated 0.4 desktop Runtime with verified optional bundle selection and workspace storage')
