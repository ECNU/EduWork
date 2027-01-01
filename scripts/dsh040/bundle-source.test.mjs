import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { adaptPinnedBundleSource } from '../lib/optional-bundle-source.mjs'
import { bootModule, readInputs, verifyRuntime } from './check.mjs'

const runtime = process.env.EDUWORK_DSH040_RUNTIME
const options = { skip: !runtime && 'Set EDUWORK_DSH040_RUNTIME to the isolated npm Runtime' }
const link = (target, path) => symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
const save = (path, obj) => writeFile(path, JSON.stringify(obj))

// Exercise the desktop-only adjustment in a disposable copy. The npm Web Runtime
// and its receipt must continue to identify the unmodified upstream code.
async function isolatedBoot(root) {
  const { lock } = await readInputs()
  const dir = join(root, 'boot')
  const source = resolve(runtime, 'node_modules/@deepseek-ai/dsh-app-boot')
  await mkdir(join(dir, 'lib'), { recursive: true })
  await link(resolve(runtime, 'node_modules'), join(dir, 'node_modules'))
  await copyFile(join(source, 'package.json'), join(dir, 'package.json'))
  const entry = join(dir, 'lib/index.js')
  const bytes = await readFile(join(source, 'lib/index.js'))
  const patch = {
    beforeSHA256: lock.runtime.npm.appBootSHA256,
    afterSHA256: '886b86645599c3a8785a33f03705ee95226abf50457dc38d345160d4a4a16814',
  }
  assert.throws(() => adaptPinnedBundleSource(Buffer.from('unknown'), patch), /Unexpected DSH app-boot/)
  await writeFile(entry, adaptPinnedBundleSource(bytes, patch))
  return import(pathToFileURL(entry))
}

async function inspect(boot, root, installed, linked, layout = 'd') {
  const name = '@eduwork/fixture'
  const d = join(root, 'product', layout), anchor = join(d, 'package.json')
  const dir = join(root, 'profiles/web'), marker = join(root, 'import.txt'), applied = join(root, 'apply.txt')
  const store = join(dir, 'node_modules/.pnpm/local/node_modules', name)
  const shipped = join(d, 'node_modules', name)
  for (const [folder, id, version] of [[shipped, 'shipped', '1.0.0'], [store, 'local', '2.0.0']]) {
    await mkdir(folder, { recursive: true })
    await save(join(folder, 'package.json'), { name, version, main: 'index.js', dsh: { bundle: { patch: './patch.yml' } } })
    await save(join(folder, 'patch.yml'), [{ insert: [{ id, name }] }])
    await writeFile(join(folder, 'index.js'),
      `const fs = require('node:fs')
       fs.writeFileSync(${JSON.stringify(marker)}, '${id}')
       module.exports.apply = () => fs.writeFileSync(${JSON.stringify(applied)}, '${id}')\n`)
  }
  if (linked) {
    await mkdir(join(dir, 'node_modules/@eduwork'))
    await link(store, join(dir, 'node_modules', name))
  }
  await save(anchor, { name: 'eduwork-product-runtime', private: true, dependencies: { [name]: '1.0.0' } })
  await save(join(root, 'product/assembly.json'), { kind: 'eduwork-web', optionalBundles: [name] })
  await save(join(dir, 'package.json'), { dependencies: installed ? { [name]: '2.0.0' } : {}, dsh: { profile: { bundles: [name] } } })
  const profile = boot.loadProfileDirectory('dsh', dir, anchor)
  assert.deepEqual(profile.skippedBundles, [])
  const initial = profile.layers[0].patches[0].insert[0].id
  const refresh = boot.readBundlePatches('dsh', { dir, installAnchor: anchor })[0].insert[0].id
  await boot.generateConfigSchema(profile, profile.layers.map(layer => layer.patches), anchor)
  const schema = await readFile(marker, 'utf8')
  const config = join(dir, 'cordis.yml')
  await save(config, [])
  const resolution = await boot.createRuntimeResolution({ installAnchor: anchor, profile, home: root })
  const ctx = await boot.boot('dsh', config, profile.layers.flatMap(layer => layer.patches), async host => {
    host.provide('profileContext', { dir, home: root, installAnchor: anchor })
    await host.plugin(boot.PluginPackages, { resolution })
  })
  try {
    const entry = [...ctx.loader.entries()].find(row => row.options.name === name)
    assert.equal(entry?.fiber?.state, 2, 'Expected the optional bundle to be active')
    return [initial, refresh, schema, await readFile(applied, 'utf8')]
  } finally {
    await ctx.fiber.dispose()
  }
}

test('optional bundle selection agrees at startup, refresh, schema import and execution even with a residual link', options, async t => {
  await verifyRuntime(runtime)
  const root = await mkdtemp(join(tmpdir(), 'eduwork-optional-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const upstream = await bootModule(runtime)
  const adjusted = await isolatedBoot(root)
  const shipped = ['shipped', 'shipped', 'shipped', 'shipped']
  assert.deepEqual(await inspect(upstream, join(root, 'control'), false, false), shipped)
  for (const layout of ['d', 'app.asar/dsh']) {
    const base = join(root, layout)
    assert.deepEqual(await inspect(adjusted, join(base, 'installed'), true, true, layout), ['local', 'local', 'local', 'local'])
    assert.deepEqual(await inspect(adjusted, join(base, 'residual'), false, true, layout), shipped)
    assert.deepEqual(await inspect(adjusted, join(base, 'removed'), false, false, layout), shipped)
  }
  await verifyRuntime(runtime)
})
