import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { checkLock, pluginPlan } from './prepare-plugins.mjs'
import { packages } from '../packages/catalog.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { validateNpmRuntimeLock } from '../../dsh-desktop/scripts/prepare-dsh-runtime.mjs'
import { candidate, checkPlugin, declaresDshRequirement, verifyRuntime } from './check.mjs'

const runtime = process.env.EDUWORK_DSH030_RUNTIME
const read = async path => JSON.parse(await readFile(path, 'utf8'))

test('desktop production pins follow the plugin build locks without installing published peers', async () => {
  const { dependencies, builds, nested } = await pluginPlan()
  const dir = join(candidate, 'desktop-plugins')
  const manifest = await read(join(dir, 'package.json'))
  const lock = await read(join(dir, 'package-lock.json'))
  checkLock(manifest, lock, dependencies)
  assert.equal(builds.length, new Set(packages.map(p => p.group)).size)
  assert.deepEqual(nested.map(({ parent, name, version }) => [parent, name, version]),
    [
      ['@eduwork/dsh-auto-approval', '@eduwork/dsh-decision', '0.1.1'],
      ['@eduwork/dsh-calendar-subscriptions', '@eduwork/dsh-calendar', '0.1.1'],
      ['@eduwork/dsh-academic-calendar', '@eduwork/dsh-calendar', '0.1.1'],
    ])
  assert(!Object.keys(dependencies).some(name => name.startsWith('@eduwork/')))
  assert.throws(() => checkLock(manifest, lock, { ...dependencies, react: '0.0.0' }))
  const key = 'node_modules/react'
  const pin = lock.packages[key]
  for (const change of [{ dev: true }, { link: true }, { integrity: 'sha512-bad' },
    { resolved: 'file:../react' }, { version: '0.0.0' }]) {
    lock.packages[key] = { ...pin, ...change }
    assert.throws(() => checkLock(manifest, lock, dependencies))
  }
  lock.packages[key] = pin
  lock.packages['node_modules/@eduwork/dsh-calendar'] = {
    ...pin, resolved: 'https://registry.npmjs.org/@eduwork/dsh-calendar/-/dsh-calendar-' + pin.version + '.tgz',
  }
  assert.throws(() => checkLock(manifest, lock, dependencies), /Unexpected production package/)
})

test('empty plugin arguments fail and missing declarations are distinguishable', () => {
  const cli = fileURLToPath(new URL('./check.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, '--runtime', '.', '--plugin='], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Use --runtime/)
  assert.equal(declaresDshRequirement({ peerDependencies: { react: '^19' } }), false)
  assert.ok(declaresDshRequirement({ peerDependencies: { '@deepseek-ai/dsh-session': '0.3.0-rc.4' } }))
  assert.ok(declaresDshRequirement({ engines: { dsh: '0.3.0-rc.4' } }))
})

test('candidate is a pinned development Runtime, independent of the desktop', async () => {
  const lock = await read(join(candidate, 'LOCK.json'))
  assert.equal(lock.qualification.desktop, false)
  assert.equal(lock.packageVersion, '0.3.0-rc.4')
  const desktop = await read(join(candidate, 'desktop-probe/package-lock.json'))
  assert.equal(desktop.packages['node_modules/@deepseek-ai/dsh-util-file-drag'].version, lock.packageVersion)
  assert.equal(lock.sourceCheckout.tag, 'dsh-v' + lock.packageVersion)
  const manifest = await read(join(candidate, lock.runtime.npm.manifest))
  const packageLockBytes = await readFile(join(candidate, lock.runtime.npm.packageLock))
  const packageLock = JSON.parse(packageLockBytes)
  const input = { manifest, packageLock, packageLockBytes, lock }
  validateNpmRuntimeLock(input)
  const sqlite = '@deepseek-ai/dsh-storage-sqlite'
  assert.equal(manifest.dependencies[sqlite], lock.packageVersion)
  assert.equal(packageLock.packages['node_modules/' + sqlite].version, lock.packageVersion)
  assert.equal(packageLock.packages['node_modules/@deepseek-ai/dsh'].integrity, lock.runtime.npm.dshIntegrity)
  assert.throws(() => validateNpmRuntimeLock({ ...input, packageLockBytes: Buffer.from('changed') }), /hash mismatch/)
})

test('isolated profile rejects an unrelated receipt before loading any plugin', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'eduwork-030-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '.chatecnu-dsh-runtime.json'), JSON.stringify({ source: 'npm-lock', dshCommit: 'other' }))
  await assert.rejects(verifyRuntime(dir), /Unexpected Runtime source revision/)
})

test('real app-boot rejects old declarations and accepts the target, without loading plugin code',
  { skip: !runtime && 'Set EDUWORK_DSH030_RUNTIME to the isolated npm output' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'eduwork-030-plugin-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const check = async fields => {
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        name: 'eduwork-compat-example', version: '1.0.0', main: 'does-not-exist.js', ...fields,
      }))
      return checkPlugin(resolve(runtime), dir)
    }
    const peerDependencies = { '@deepseek-ai/dsh-session': '>=0.2.2-rc.1 <0.3.0-0' }
    await assert.rejects(check({ peerDependencies }), /incompatible.*dsh-session/)
    await assert.rejects(check({ engines: { dsh: '0.2.2-rc.3' } }), /incompatible.*engines.dsh/)
    await assert.rejects(check({ engines: { dsh: '0.3.0-rc.1' } }), /incompatible.*engines.dsh/)
    await assert.rejects(check({ engines: { dsh: '0.3.0-rc.2' } }), /incompatible.*engines.dsh/)
    await assert.rejects(check({ engines: { dsh: '0.3.0-rc.3' } }), /incompatible.*engines.dsh/)
    const result = await check({ engines: { dsh: '0.3.0-rc.4' } })
    assert.equal(result.name, 'eduwork-compat-example')
  })

test('source packages targeting DSH 0.3 accept the installed development Host and renderer',
  { skip: !runtime && 'Set EDUWORK_DSH030_RUNTIME to the isolated npm output' }, async () => {
    const host = resolve(runtime)
    const { satisfies, minVersion } = createRequire(join(host, 'package.json'))('semver')
    const root = fileURLToPath(new URL('../../', import.meta.url))
    const renderer = await read(join(host, 'node_modules/@deepseek-ai/dsh-client-ui-renderer/package.json'))
    for (const { name, directory } of packages) {
      const path = join(root, directory)
      const manifest = await read(join(path, 'package.json'))
      assert.equal((await checkPlugin(host, path)).name, name)
      if (manifest.engines?.dsh === undefined) continue
      const lock = await read(join(path, 'package-lock.json'))
      assert.equal(lock.packages[''].engines.dsh, manifest.engines.dsh)
      assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies)
      for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
        // React ships inside the browser bundle. Check the renderer's declared minimum.
        const version = peer === 'react' || peer === 'react-dom'
          ? minVersion(renderer.devDependencies[peer]).version
          : (await read(join(host, 'node_modules', peer, 'package.json'))).version
        assert.ok(satisfies(version, range), name + ' rejects ' + peer + '@' + version)
      }
    }
  })

test('Web loads a local bundle even when the parent has an identically named global package',
  { skip: !runtime && 'Set EDUWORK_DSH030_RUNTIME to the isolated npm output' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'eduwork local bundle-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const name = 'eduwork-local-example'
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name, version: '1.0.0', type: 'module', main: './index.js',
      engines: { dsh: '0.3.0-rc.4' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(dir, 'index.js'), 'export function apply() {}')
    await writeFile(join(dir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: name, name }] }]))
    const shadow = await mkdtemp(join(tmpdir(), 'eduwork-shadow-'))
    t.after(() => rm(shadow, { recursive: true, force: true }))
    await mkdir(join(shadow, name))
    await writeFile(join(shadow, name, 'package.json'), JSON.stringify({ name, version: '0.0.1' }))
    const cli = fileURLToPath(new URL('./web-smoke.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [cli, '--runtime', runtime, '--plugin', dir], {
      encoding: 'utf8', env: { ...process.env, NODE_PATH: shadow },
    })
    assert.equal(result.status, 0, result.stderr)
    const row = JSON.parse(result.stdout).entries.find(entry => entry.name === name)
    assert.equal(row?.local, true)
    assert.equal(row.state, 2)
  })

test('a desktop Runtime requires the complete patch receipt and the matching on-disk code',
  { skip: !process.env.EDUWORK_DSH030_DESKTOP_RUNTIME }, async t => {
    const original = process.env.EDUWORK_DSH030_DESKTOP_RUNTIME
    const receipt = await verifyRuntime(original, { desktop: true })
    const dir = await mkdtemp(join(tmpdir(), 'eduwork-runtime-check-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const copy = async file => {
      await mkdir(dirname(join(dir, file)), { recursive: true })
      await copyFile(join(original, file), join(dir, file))
    }
    await copy('.chatecnu-dsh-npm-install-lock.json')
    for (const name of ['dsh', 'dsh-web-app', 'dsh-storage-sqlite']) {
      await copy(join('node_modules/@deepseek-ai', name, 'package.json'))
    }
    const patches = receipt.compatibilityPatches
    for (const patch of patches) {
      await copy(join('node_modules', patch.package, 'package.json'))
      await copy(join('node_modules', patch.package, patch.file))
    }
    const save = compatibilityPatches => writeFile(join(dir, '.chatecnu-dsh-runtime.json'),
      JSON.stringify({ ...receipt, compatibilityPatches }))
    const check = () => verifyRuntime(dir, { desktop: true })
    await save(patches.slice(0, 1))
    await assert.rejects(check(), /Unexpected Runtime patches/)
    await save([...patches, patches[1]])
    await assert.rejects(check(), /Unexpected Runtime patches/)
    await save(patches)
    await check()
    for (const patch of patches.slice(1)) {
      const file = join('node_modules', patch.package, patch.file)
      await writeFile(join(dir, file), 'stale code')
      await assert.rejects(check(), /Unexpected Runtime bytes/)
      await copy(file)
    }
  })
