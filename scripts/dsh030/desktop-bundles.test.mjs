import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { adaptBundleSource, bootEntry, bundlePatch, verifyBundleSource } from './bundle-source.mjs'

const runtime = process.env.EDUWORK_DSH030_DESKTOP_RUNTIME
const manual = '@eduwork/test-option', core = '@deepseek-ai/test-core'
const write = (file, data) => writeFile(file, JSON.stringify(data))
const json = async file => JSON.parse(await readFile(file, 'utf8'))

test('an unknown boot file or a stale patch receipt cannot qualify', () => {
  assert.throws(() => adaptBundleSource(Buffer.from('other')), /Unexpected DSH app-boot source/)
  assert.throws(() => verifyBundleSource(Buffer.from('other'), [bundlePatch]), /Unexpected app-boot bytes/)
  assert.throws(() => verifyBundleSource(Buffer.alloc(0), [{ ...bundlePatch, version: 'old' }]), /patch receipt/)
})

test('the desktop entry can be reproduced from the original npm package',
  { skip: !(runtime && process.env.EDUWORK_DSH030_RUNTIME) }, async () => {
    const original = await readFile(join(process.env.EDUWORK_DSH030_RUNTIME, bootEntry))
    const desktop = await readFile(join(runtime, bootEntry))
    assert.equal(adaptBundleSource(original), desktop.toString('utf8'))
    assert.equal(verifyBundleSource(original, []), false)
    assert.equal(verifyBundleSource(desktop, [bundlePatch]), true)
    assert.throws(() => verifyBundleSource(desktop, []), /Unexpected app-boot bytes/)
    assert.throws(() => verifyBundleSource(original, [bundlePatch]), /Unexpected app-boot bytes/)
  })

async function fixture(t, layout) {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-bundles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const d = join(root, 'product', layout), dir = join(root, 'home/profiles/desktop')
  const anchor = join(d, 'package.json'), manifest = join(dir, 'package.json')
  const { loadProfileDirectory, readBundlePatches, resolveBundleDir } = await import(
    pathToFileURL(resolve(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')))
  async function install(folder, name, version, id) {
    await mkdir(folder, { recursive: true })
    await write(join(folder, 'package.json'), { name, version, dsh: { bundle: { patch: './' + id + '.yml' } } })
    await write(join(folder, id + '.yml'), [{ insert: [{ id, name }] }])
  }
  for (const name of [manual, core]) await install(join(d, 'node_modules', name), name, '1.0.0', 'shipped')
  const local = join(dir, 'node_modules', manual), store = join(dir, 'node_modules/.pnpm/test-option/node_modules', manual)
  await install(store, manual, '2.0.0', 'new-entry')
  await mkdir(join(dir, 'node_modules/@eduwork'), { recursive: true })
  await symlink(store, local, process.platform === 'win32' ? 'junction' : 'dir')
  await install(join(dir, 'node_modules', core), core, '2.0.0', 'shadow')
  await write(anchor, { name: 'eduwork-product-runtime', private: true, dependencies: { [manual]: '1.0.0', [core]: '1.0.0' } })
  const assembly = join(root, 'product/assembly.json')
  await write(assembly, { kind: 'eduwork-web', optionalBundles: [manual],
    ...(layout === 'app.asar/dsh' && { runtimeLayout: 'asar-dsh' }) })
  await write(manifest, { dependencies: { [manual]: '2.0.0', [core]: '2.0.0' },
    dsh: { profile: { bundles: [manual] } } })
  const load = () => loadProfileDirectory('dsh', dir, anchor)
  const reread = () => readBundlePatches('dsh', { dir, installAnchor: anchor })
  return { assembly, d, dir, manifest, local, load, reread,
    locate: (name, file = anchor) => resolveBundleDir('dsh', name, file, dir) }
}

const options = { skip: !runtime && 'Set EDUWORK_DSH030_DESKTOP_RUNTIME to the isolated desktop Runtime' }
function testLayouts(title, run) {
  for (const layout of ['d', 'app.asar/dsh']) {
    test(`${title} (${layout})`, options, async t => run(await fixture(t, layout)))
  }
}

testLayouts('a retained optional install supplies its own entry at boot and on settings reload', async f => {
  const profile = f.load()
  assert.deepEqual(profile.skippedBundles, [])
  assert.equal(profile.layers[0].patches[0].insert[0].id, 'new-entry')
  assert.equal(f.locate(manual), f.local)
  assert.equal(f.reread()[0].insert[0].id, 'new-entry')
  await write(f.manifest, { dependencies: { [manual]: '2.0.0' }, dsh: { profile: { bundles: [] } } })
  assert.deepEqual(f.reread(), [])
})

testLayouts('the product controls eligibility and a stray folder cannot override a bundled plugin', async f => {
  const shipped = join(f.d, 'node_modules', manual)
  assert.equal(f.locate(core), join(f.d, 'node_modules', core))
  const assembly = await json(f.assembly)
  await write(f.assembly, { ...assembly, optionalBundles: [] })
  assert.equal(f.locate(manual), shipped)
  await write(f.assembly, assembly)
  await write(f.manifest, { ...await json(f.manifest), dependencies: {} })
  assert.equal(f.locate(manual), shipped)
  await write(f.manifest, { dependencies: { [manual]: '2.0.0' } })
  await unlink(f.local)
  assert.equal(f.locate(manual), shipped)
})

test('only app.asar/dsh may use the outer assembly and never an inner copy', options, async t => {
  const f = await fixture(t, 'app.asar/dsh')
  const otherAnchor = join(f.d, 'other.json')
  await write(otherAnchor, await json(join(f.d, 'package.json')))
  assert.equal(f.locate(manual, otherAnchor), join(f.d, 'node_modules', manual))
  await write(join(f.d, '..', 'assembly.json'), await json(f.assembly))
  await unlink(f.assembly)
  assert.equal(f.locate(manual), join(f.d, 'node_modules', manual))
  for (const layout of ['other.asar/dsh', 'app.asar.unpacked/dsh', 'app.asar/other']) {
    const other = await fixture(t, layout)
    assert.equal(other.locate(manual), join(other.d, 'node_modules', manual), layout)
  }
})

testLayouts('an incompatible retained bundle is skipped instead of combining it with a shipped patch', async f => {
  const path = join(f.local, 'package.json')
  await write(path, { ...await json(path), engines: { dsh: '0.2.2-rc.3' } })
  const profile = f.load()
  assert.deepEqual(profile.layers, [])
  assert.deepEqual(profile.skippedBundles.map(item => item.packageName), [manual])
  assert.match(profile.skippedBundles[0].reason, /incompatible.*engines.dsh/i)
})

testLayouts('a removed optional install cannot supply code for a shipped entry', async f => {
  const marker = join(f.dir, 'loaded.txt')
  for (const dir of [f.local, join(f.d, 'node_modules', manual)]) {
    const { version } = await json(join(dir, 'package.json'))
    await writeFile(join(dir, 'index.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '${version}')\nmodule.exports = {}\n`)
  }
  // Schema discovery imports the real plugin through the same interception as boot.
  // Each module runs once, so loading the cached local copy again leaves the old marker.
  const { generateConfigSchema } = await import(pathToFileURL(resolve(runtime, bootEntry)))
  async function importedVersion() {
    const profile = f.load()
    await generateConfigSchema(profile, profile.layers.map(layer => layer.patches), join(f.d, 'package.json'))
    return readFile(marker, 'utf8')
  }
  assert.equal(await importedVersion(), '2.0.0')
  await write(f.manifest, { ...await json(f.manifest), dependencies: {} })
  assert.equal(f.reread()[0].insert[0].id, 'shipped')
  assert.equal(await importedVersion(), '1.0.0')
  assert.equal((await json(join(f.local, 'package.json'))).version, '2.0.0')
})
