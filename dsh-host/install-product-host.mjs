import { readFile, writeFile, mkdir, copyFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve, join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { privateDesktopPeers, isDsh030Development, isDsh030PublicInput, isDsh030Runtime, isDsh040PublicInput, rebuiltDshPeers } from './dsh-compatibility.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Build time only. Read the copied Runtime and plugin installation, never
// promote a source trial or apply the adapter projection to published plugins.
async function checkDesktop040(product, identity) {
  if (!isDsh040PublicInput(identity)) throw Error('Expected locked 0.4 npm inputs for the public Host')
  const runtime = join(product, 'd')
  const lock = await readFile(join(runtime, '.eduwork-plugin-install-lock.json'))
  if (hash(lock) !== identity.pluginInstallLockSHA256) {
    throw Error('Unexpected 0.4 plugin installation lock')
  }
  const dependencies = JSON.parse(lock).packages?.['']?.dependencies
  const locked = Object.fromEntries(Object.entries(dependencies ?? {}).filter(([name]) => name.startsWith('@eduwork/')))
  const expected = Object.fromEntries(identity.externalPackages.map(({ name, version }) => [name, version]))
  if (!isDeepStrictEqual(locked, expected)) throw Error('0.4 plugin installation lock and external packages differ')
  const { verifyDesktopRuntime040 } = await import('../scripts/dsh040/desktop-inputs.mjs')
  const { desktopAdapterManifest040 } = await import('../scripts/dsh040/desktop-adapters.mjs')
  const { inspectSourcePackage040 } = await import('../scripts/dsh040/source-composition.mjs')
  const receipt = await verifyDesktopRuntime040(runtime)
  for (const { name, version, manifestSHA256 } of identity.externalPackages) {
    if (hash(await readFile(join(runtime, 'node_modules', name, 'package.json'))) !== manifestSHA256) {
      throw Error('Changed 0.4 plugin manifest: ' + name)
    }
    await inspectSourcePackage040(runtime, name, version)
  }
  return {
    manifest: source => desktopAdapterManifest040(source, receipt),
    verify: manifest => inspectSourcePackage040(runtime, manifest.name, manifest.version),
  }
}

export async function installProductHost({ product, adapter }) {
  product = resolve(product); adapter = resolve(adapter)
  if (/(?:^|[\\/])current(?:[\\/]|$)/i.test(product)) throw new Error('Prepare the desktop Host in a new product assembly')
  const identity = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  const receipt = JSON.parse(await readFile(join(adapter, 'receipt.json'), 'utf8'))
  if (identity.dshCommit !== receipt.upstreamCommit || identity.dshVersion !== receipt.upstreamVersion) throw new Error('Product and desktop Host baselines differ')
  const desktop040 = /^0\.4\./.test(identity.dshVersion) ? await checkDesktop040(product, identity) : undefined
  const files = []
  for (const [path, expected] of Object.entries(receipt.outputs)) {
    if (!path.startsWith('desktop-host/')) continue
    const bytes = await readFile(join(adapter, path))
    if (hash(bytes) !== expected) throw new Error('Prepared desktop Host differs from its source receipt')
    const target = join(product, 'd/node_modules/@deepseek-ai/dsh-desktop-host', path.slice('desktop-host/'.length))
    const existing = await readFile(target).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (existing && hash(existing) !== expected) throw new Error('Product already contains another desktop Host; use a new assembly')
    files.push({ path, target, existing })
  }
  if (!files.some(row => row.path === 'desktop-host/lib/index.js')) throw new Error('Desktop Host entry is missing from receipt')
  for (const { path, target, existing } of files) if (!existing) {
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(adapter, path), target)
  }
  const nativePlugins = {}
  const repository = resolve(import.meta.dirname, '..')
  const folders = ['credentials-native', 'desktop-boundary', 'desktop-services']
  if (isDsh030Runtime(identity) || desktop040) folders.push('desktop-directory-flow')
  for (const folder of folders) {
    const source = join(repository, 'dsh-plugins', folder)
    let manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    // Keep the same API declaration as the Web-to-desktop preparation step;
    // receipt and executable payload comparisons remain exact.
    if (desktop040) manifest = await desktop040.manifest(manifest)
    else manifest.peerDependencies = isDsh030Development(identity) || isDsh030PublicInput(identity)
      ? privateDesktopPeers(manifest, identity)
      : rebuiltDshPeers(manifest, identity.dshVersion)
    const destination = join(product, 'd/node_modules', manifest.name)
    const payload = ['package.json']
    const walk = async prefix => {
      for (const entry of await readdir(join(source, prefix), { withFileTypes: true })) {
        const path = prefix + '/' + entry.name
        if (entry.isDirectory()) await walk(path)
        else if (entry.isFile() && path.endsWith('.js')) payload.push(path)
      }
    }
    await walk('lib')
    const hashes = {}
    for (const path of payload) {
      const bytes = path === 'package.json'
        ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
        : await readFile(join(source, path))
      const expected = hash(bytes), target = join(destination, path)
      const existing = await readFile(target).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      // PowerShell emits CRLF JSON on Windows. Only the package manifest may
      // differ in formatting; executable files still require exact hashes.
      const equivalentManifest = existing && path === 'package.json' && isDeepStrictEqual(JSON.parse(existing.toString('utf8')), manifest)
      if (existing && hash(existing) !== expected && !equivalentManifest) throw new Error(`Product already contains another native adapter (${manifest.name}/${path}); use a new assembly`)
      if (!existing) { await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes) }
      hashes[path] = existing ? hash(existing) : expected
    }
    await desktop040?.verify(manifest)
    nativePlugins[manifest.name] = { version: manifest.version, files: hashes }
  }
  const metadata = { protocolVersion: receipt.protocolVersion, upstreamCommit: receipt.upstreamCommit,
    files: Object.fromEntries(Object.entries(receipt.outputs).filter(([path]) => path.startsWith('desktop-host/'))), nativePlugins }
  if (JSON.stringify(identity.desktopHost) !== JSON.stringify(metadata)) {
    identity.desktopHost = metadata
    await writeFile(join(product, 'assembly.json'), JSON.stringify(identity, null, 2) + '\n')
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { product: { type: 'string' }, adapter: { type: 'string' } } })
  if (!values.product || !values.adapter) throw new Error('Use --product <new-assembly> --adapter <verified-host>')
  await installProductHost(values)
  console.log('Verified official desktop Host installed in product.')
}
