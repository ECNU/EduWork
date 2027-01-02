import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { readPublishedPackageLocks, verifyDependencyOverlay, publishedPackageFiles } from '../published-package-inputs.mjs'
import { finalizeWindowsPlugins } from '../../dsh-electron/scripts/assemble-windows.mjs'
import { pruneRuntimeFiles } from '../lib/runtime-file-policy.mjs'
import { checkDevelopmentPlugins, verifyInstalledPlugins, windowsPluginFiles } from './product-inputs.mjs'
import { checkLock, copyStagedPin, pluginPlan, stagedPin } from './prepare-plugins.mjs'
import { packages, productPackages } from '../packages/catalog.mjs'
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
  const { dependencies, builds } = await pluginPlan()
  const dir = join(candidate, 'desktop-plugins')
  const manifest = await read(join(dir, 'package.json'))
  const lock = await read(join(dir, 'package-lock.json'))
  checkLock(manifest, lock, dependencies)
  assert.equal(builds.length, new Set(productPackages.map(p => p.group)).size)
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

test('only the four staged source dependencies may use the exact published locks', async () => {
  const { nested } = await pluginPlan()
  assert.deepEqual(nested.map(({ parent, name, version }) => [parent, name, version]), [
    ['@eduwork/dsh-auto-approval', '@eduwork/dsh-decision', '0.1.4'],
    ['@eduwork/dsh-calendar-subscriptions', '@eduwork/dsh-calendar', '0.1.4'],
    ['@eduwork/dsh-academic-calendar', '@eduwork/dsh-calendar', '0.1.4'],
    ['@eduwork/dsh-academic-calendar', '@eduwork/dsh-calendar-subscriptions', '0.1.4'],
  ])
  const root = fileURLToPath(new URL('../../packages/dsh-academic-calendar', import.meta.url))
  const manifest = await read(join(root, 'package.json'))
  const lock = await read(join(root, 'package-lock.json'))
  const published = await read(join(candidate, 'source-probe/package-lock.json'))
  const name = '@eduwork/dsh-calendar-subscriptions'
  const check = (pkg = manifest, source = manifest.version) => stagedPin(pkg, name, source, lock, published)
  assert.deepEqual(check(), nested.at(-1))
  assert.throws(() => check({ ...manifest, name: '@eduwork/dsh-auto-approval' }))
  assert.throws(() => check(manifest, '0.1.5'))
  assert.throws(() => check({ ...manifest, dependencies: { [name]: '0.1.4' } }), /Nested dependency/)
  const key = 'node_modules/' + name
  const original = lock.packages[key]
  for (const change of [{ version: '0.1.3' }, { link: true }, { integrity: 'sha512-bad' }, { resolved: 'file:../local' }]) {
    lock.packages[key] = { ...original, ...change }
    assert.throws(() => check(), /Different published pin/)
  }
  lock.packages[key] = original
  lock.packages[key + '/node_modules/@eduwork/dsh-calendar'] = { version: '0.1.3' }
  assert.throws(() => check(), /Unexpected nested dependency/)
})

test('staged plugins resolve from their own build, including the indirect calendar dependency', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-staged-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  const modules = join(root, 'desktop/node_modules')
  const parent = join(modules, '@eduwork/dsh-academic-calendar')
  const { nested } = await pluginPlan()
  for (const pin of nested.filter(p => p.parent === '@eduwork/dsh-academic-calendar')) {
    const { name, version } = pin
    const local = join(build, 'node_modules', name)
    await mkdir(local, { recursive: true })
    await mkdir(join(modules, name), { recursive: true })
    const dev = JSON.stringify({ name, version: '0.1.5-dev.20270102.1' })
    await writeFile(join(modules, name, 'package.json'), dev)
    await writeFile(join(local, 'package.json'), dev)
    await assert.rejects(copyStagedPin(build, parent, pin), { code: 'ERR_ASSERTION' })
    await writeFile(join(local, 'package.json'), JSON.stringify({ name, version }))
    if (name === '@eduwork/dsh-calendar-subscriptions') {
      const shadow = join(local, 'node_modules/@eduwork/dsh-calendar')
      await mkdir(shadow, { recursive: true })
      await writeFile(join(shadow, 'package.json'), '{"version":"0.1.3"}')
    }
    await copyStagedPin(build, parent, pin)
    assert.equal(createRequire(join(parent, 'index.js'))(name + '/package.json').version, version)
    assert.equal((await read(join(modules, name, 'package.json'))).version, '0.1.5-dev.20270102.1')
  }
  const fromSubscription = createRequire(join(parent, 'node_modules/@eduwork/dsh-calendar-subscriptions/index.js'))
  assert.equal(fromSubscription('@eduwork/dsh-calendar/package.json').version, '0.1.4')
})

test('published desktop plugins have exact registry pins and no conflicting Runtime overlays', async () => {
  const receipts = await readPublishedPackageLocks(candidate)
  const manifest = await read(join(candidate, 'source-probe/package.json'))
  const lock = await read(join(candidate, 'source-probe/package-lock.json'))
  const runtime = await read(join(candidate, 'npm-runtime/package-lock.json'))
  assert.deepEqual(receipts.map(p => p.name), productPackages.map(p => p.name).sort())
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies)
  verifyDependencyOverlay(lock, runtime)
  for (const receipt of receipts) {
    const { name, version, npm } = receipt
    const pin = lock.packages['node_modules/' + name]
    assert.equal(receipt.publicationStatus, 'published')
    assert.equal(receipt.repository, 'https://github.com/ECNU/EduWork')
    assert.match(receipt.commit, /^[a-f0-9]{40}$/)
    assert.match(receipt.tarballSHA256, /^[a-f0-9]{64}$/)
    assert.match(receipt.installedFilesSHA256, /^[a-f0-9]{64}$/)
    assert.equal(manifest.dependencies[name], version)
    assert.equal(pin.version, version)
    assert.equal(pin.integrity, npm.integrity)
    assert.equal(pin.resolved, npm.tarball)
    for (const [dep, range] of Object.entries(pin.dependencies ?? {})) {
      if (dep.startsWith('@eduwork/')) assert.equal(manifest.dependencies[dep], range)
    }
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue
    assert(!entry.dev && !entry.link && !key.includes('node_modules/@deepseek-ai/'), key)
    assert(!key.includes('/node_modules/@eduwork/'), key)
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
    const name = key.split('node_modules/').at(-1)
    assert.equal(entry.resolved, 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + entry.version + '.tgz')
  }
  lock.packages['node_modules/path-key'].version = '4.0.0'
  assert.throws(() => verifyDependencyOverlay(lock, runtime), /Conflicting Runtime dependency/)
})

test('npm receipt checks bytes and paths, including after the copy into the desktop', async t => {
  const modules = await mkdtemp(join(tmpdir(), 'eduwork-npm-'))
  t.after(() => rm(modules, { recursive: true, force: true }))
  const name = '@eduwork/test', dir = join(modules, name)
  await mkdir(dir, { recursive: true })
  const hash = x => createHash('sha256').update(x).digest('hex')
  const installedFilesSHA256 = hash(JSON.stringify([['client.js', hash('original')]]))
  const check = () => verifyInstalledPlugins([{ name, installedFilesSHA256 }], modules)
  await writeFile(join(dir, 'client.js'), 'original')
  await check()
  await writeFile(join(dir, 'client.js'), 'changed')
  await assert.rejects(check(), /Changed installed npm files/)
  await writeFile(join(dir, 'client.js'), 'original')
  await writeFile(join(dir, 'unexpected.js'), 'original')
  await assert.rejects(check(), /Changed installed npm files/)
  await writeFile(join(modules, 'package.json'), '{"name":"unreviewed"}')
  await assert.rejects(checkDevelopmentPlugins(modules, modules), /Unexpected plugin input/)
})

test('Windows pruning removes declarations but cannot drop or rewrite a published plugin script', async t => {
  const product = await mkdtemp(join(tmpdir(), 'eduwork-windows-'))
  t.after(() => rm(product, { recursive: true, force: true }))
  const modules = join(product, 'd/node_modules'), name = '@eduwork/test'
  const lib = join(modules, name, 'lib')
  await mkdir(lib, { recursive: true })
  await writeFile(join(lib, 'index.d.ts'), 'export {}')
  const entry = join(lib, 'index.js')
  await writeFile(entry, 'original')
  const inputs = await publishedPackageFiles([{ name }], modules)
  const expected = windowsPluginFiles(inputs)
  assert.deepEqual(Object.keys(expected[name]), ['lib/index.js'])
  await pruneRuntimeFiles(product, 'win32-x64')
  const summary = { developmentOnly: true, automaticUpdates: false, pluginInstallLockSHA256: 'a'.repeat(64) }
  const identity = { ...summary, publishedPackageFiles: inputs }
  const finalize = () => finalizeWindowsPlugins(product, identity, expected)
  await finalize()
  assert.deepEqual(await read(join(product, 'assembly.json')), summary)
  assert.deepEqual(identity.publishedPackageFiles, inputs)
  await writeFile(entry, 'changed')
  await assert.rejects(finalize(), /Assembly changed/)
  await rm(entry)
  await assert.rejects(finalize(), /Assembly changed/)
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
  assert.equal(lock.packageVersion, '0.3.0-rc.5')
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
    await assert.rejects(check({ engines: { dsh: '0.3.0-rc.4' } }), /incompatible.*engines.dsh/)
    const result = await check({ engines: { dsh: '0.3.0-rc.5' } })
    assert.equal(result.name, 'eduwork-compat-example')
  })

test('plugin declarations cover the 0.3.0 release line without opting into 0.3.1',
  { skip: !runtime && 'Set EDUWORK_DSH030_RUNTIME to the isolated npm output' }, async () => {
    const { satisfies } = createRequire(join(resolve(runtime), 'package.json'))('semver')
    const root = fileURLToPath(new URL('../../', import.meta.url))
    for (const { directory } of [...packages, { directory: 'dsh-plugins/browser-upstream' }]) {
      const manifest = await read(join(root, directory, 'package.json'))
      const ranges = Object.entries(manifest.peerDependencies ?? {})
        .filter(([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name))
      if (manifest.engines?.dsh) ranges.push(['engines.dsh', manifest.engines.dsh])
      assert.ok(ranges.length, manifest.name)
      for (const [field, range] of ranges) {
        for (const v of ['0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.3.1-rc.1', '0.3.1']) {
          assert.equal(satisfies(v, range, { includePrerelease: true }), v.startsWith('0.3.0'),
            [manifest.name, field, range, v].join(' '))
        }
      }
    }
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
      engines: { dsh: '0.3.0-rc.5' }, dsh: { bundle: { patch: './cordis.patch.yml' } },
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
