import test from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeNativeProfile } from '../native-profile.mjs'

const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

async function writePackage(directory, manifest) {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
}

/** A product installation shipping `shipped` and a profile whose plugin manager installed `installed` before. */
async function setup(t, { shipped, installed, manifest }) {
  const home = await mkdtemp(join(tmpdir(), 'eduwork-shadow-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const installation = join(home, 'installation'), profile = join(home, 'profiles', 'desktop')
  for (const [name, version] of Object.entries(shipped)) await writePackage(join(installation, 'node_modules', name), { name, version })
  // Installs as pnpm lays them out: each package in its store directory, linked under its dependency name, which an alias
  // names apart from the package.
  for (const [name, package_] of Object.entries(installed)) {
    const real = package_.name ?? name
    const store = join(profile, 'node_modules', '.pnpm', `${real.replace('/', '+')}@${package_.version}`, 'node_modules', real)
    await writePackage(store, { name: real, ...package_ })
    await mkdir(dirname(join(profile, 'node_modules', name)), { recursive: true })
    await symlink(store, join(profile, 'node_modules', name), 'junction')
  }
  await writePackage(profile, manifest)
  return { home, installation, profile }
}

const REMOTE = '@eduwork/dsh-remote-access', EDIT = '@eduwork/dsh-message-edit', OTHER = '@example/calendar'

test('a manual install no newer than the shipped bundle retires and keeps its activation', async t => {
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7', [EDIT]: '0.1.2' },
    installed: { [REMOTE]: { version: '0.1.1' }, [EDIT]: { version: '0.1.2' }, [OTHER]: { version: '1.0.0' } },
    // Remote access was switched on; the earlier message edit install was switched off and is not provisioned yet.
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1', [EDIT]: '0.1.2', [OTHER]: '1.0.0' }, dsh: { profile: { bundles: [REMOTE, OTHER] } } },
  })
  const options = { profile, home, installation, bundles: ['@deepseek-ai/dsh-base', REMOTE, EDIT], optionalBundles: [EDIT], patches: [] }
  await writeNativeProfile(options)
  const first = await readFile(join(profile, 'package.json'), 'utf8')
  const after = JSON.parse(first)
  assert.deepEqual(after.dependencies, { [OTHER]: '1.0.0' }, 'only the shadowing installs are retired')
  for (const name of [REMOTE, EDIT]) assert.equal(await exists(join(profile, 'node_modules', name)), false, `${name} files are gone`)
  assert.equal(await exists(join(profile, 'node_modules', OTHER, 'package.json')), true, 'other installs stay')
  assert.ok(after.dsh.profile.bundles.includes(REMOTE), 'an enabled install stays enabled, now from the product')
  assert.equal(after.dsh.profile.bundles.includes(EDIT), false, 'a disabled install stays disabled')
  assert.ok(after.eduwork.optionalBundles.includes(EDIT), 'and is not offered as a new default later')
  await writeNativeProfile(options)
  assert.equal(await readFile(join(profile, 'package.json'), 'utf8'), first, 'a second start changes nothing')
})

test('a newer manual install, or one whose version cannot be compared, stays', async t => {
  const installed = { [REMOTE]: { version: '0.2.0-rc.1' }, [EDIT]: { version: '0.1.1+build.5' } }
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7', [EDIT]: '0.1.2' }, installed,
    manifest: { private: true, dependencies: { [REMOTE]: '0.2.0-rc.1', [EDIT]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE, EDIT] } } },
  })
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE, EDIT], patches: [] })
  const after = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  assert.deepEqual(after.dependencies, { [REMOTE]: '0.2.0-rc.1', [EDIT]: '^0.1.1' })
  for (const name of [REMOTE, EDIT]) assert.equal(await exists(join(profile, 'node_modules', name, 'package.json')), true, name)
})

test('missing files retire an exact old declaration but keep higher pins and unresolved ranges', async t => {
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7', [EDIT]: '0.1.2', [OTHER]: '0.1.5' }, installed: {},
    manifest: { private: true, dependencies: { [REMOTE]: '0.1.1', [EDIT]: '0.2.0-rc.1', [OTHER]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE] } } },
  })
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE, EDIT, OTHER], patches: [] })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, { [EDIT]: '0.2.0-rc.1', [OTHER]: '^0.1.1' })
})

test('missing files use the locked registry version and preserve a newer install across restarts', { skip: !process.env.EDUWORK_TEST_RUNTIME }, async t => {
  const yaml = await import(pathToFileURL(createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json')).resolve('yaml')).href)
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.8', [EDIT]: '0.1.2' }, installed: {},
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1', [EDIT]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE] } } },
  })
  const locked = {
    [REMOTE]: { specifier: '^0.1.1', version: '0.1.9(@deepseek-ai/cordis@4.0.5)' },
    [EDIT]: { specifier: '^0.1.1', version: '0.1.1(@deepseek-ai/cordis@4.0.5)' },
  }
  const lockPath = join(profile, 'pnpm-lock.yaml')
  await writeFile(lockPath, yaml.stringify({ lockfileVersion: '9.0', importers: { '.': { dependencies: locked } } }))
  const options = { profile, home, installation, bundles: [REMOTE, EDIT], optionalBundles: [REMOTE, EDIT], patches: [], yaml }
  for (let start = 0; start < 2; start++) {
    await writeNativeProfile(options)
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    assert.deepEqual(manifest.dependencies, { [REMOTE]: '^0.1.1' })
    assert.deepEqual(yaml.parse(await readFile(lockPath, 'utf8')).importers['.'].dependencies, { [REMOTE]: locked[REMOTE] })
    assert.ok(manifest.dsh.profile.bundles.includes(REMOTE))
    assert.ok(!manifest.dsh.profile.bundles.includes(EDIT))
  }
})

test('an install from a path, Git, a tarball or under an alias stays whatever its version', async t => {
  const sources = {
    '@eduwork/dsh-a': 'link:/srv/dev/dsh-a', '@eduwork/dsh-b': 'file:/srv/dev/dsh-b',
    '@eduwork/dsh-c': 'github:someone/dsh-c', '@eduwork/dsh-d': 'https://example.com/dsh-d-0.1.0.tgz',
    '@eduwork/dsh-e': 'npm:@someone/dsh-e@0.1.0',
  }
  const installed = Object.fromEntries(Object.keys(sources).map(name => [name, { version: '0.1.0' }]))
  installed['@eduwork/dsh-e'].name = '@someone/dsh-e'
  const { home, installation, profile } = await setup(t, {
    shipped: Object.fromEntries(Object.keys(sources).map(name => [name, '0.2.0'])), installed,
    manifest: { private: true, dependencies: sources, dsh: { profile: { bundles: Object.keys(sources) } } },
  })
  await writeNativeProfile({ profile, home, installation, bundles: Object.keys(sources), patches: [] })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, sources)
  for (const name of Object.keys(sources)) assert.equal(await exists(join(profile, 'node_modules', name, 'package.json')), true, name)
})

test('a directory that is not a pnpm link stays with its declaration, and the others still retire', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7', [EDIT]: '0.1.2' }, installed: { [EDIT]: { version: '0.1.1' } },
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1', [EDIT]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE, EDIT] } } },
  })
  await writePackage(join(profile, 'node_modules', REMOTE), { name: REMOTE, version: '0.1.1' })
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE, EDIT], patches: [] })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, { [REMOTE]: '^0.1.1' })
  assert.equal(await exists(join(profile, 'node_modules', REMOTE, 'package.json')), true, 'no file of it is deleted')
  assert.equal(await exists(join(profile, 'node_modules', EDIT)), false)
  assert.match(String(warn.mock.calls[0].arguments[0]), new RegExp(`kept: ${REMOTE}`))
})

test('a lockfile that cannot be read leaves every install in place, and startup goes on', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7' }, installed: { [REMOTE]: { version: '0.1.1' } },
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE] } } },
  })
  await writeFile(join(profile, 'pnpm-lock.yaml'), 'importers: [\n')
  const yaml = { parseDocument: () => ({ errors: [new Error('unexpected end of the stream')] }) }
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE], patches: [], yaml })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, { [REMOTE]: '^0.1.1' })
  assert.equal(await exists(join(profile, 'node_modules', REMOTE, 'package.json')), true)
  assert.equal(warn.mock.callCount(), 1)
})

test('a lockfile that cannot be written keeps the declarations it lists, and the next start finishes', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7' }, installed: { [REMOTE]: { version: '0.1.1' } },
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE] } } },
  })
  const lock = `importers:\n  .:\n    dependencies:\n      '${REMOTE}': {specifier: ^0.1.1, version: 0.1.1}\n`
  await writeFile(join(profile, 'pnpm-lock.yaml'), lock)
  let failing = true
  const entries = new Set([REMOTE])
  const yaml = { parseDocument: () => ({
    errors: [], getIn: path => entries.has(path[3]) && path[2] === 'dependencies' ? '0.1.1' : undefined,
    hasIn: path => entries.has(path.at(-1)) && path[2] === 'dependencies', deleteIn: path => entries.delete(path.at(-1)),
    toString() { if (failing) throw new Error('no space left on device'); return entries.size ? lock : 'importers:\n  .: {}\n' },
  }) }
  const options = { profile, home, installation, bundles: [REMOTE], patches: [], yaml }
  await writeNativeProfile(options)
  // The product copy loads, and lockfile and manifest still agree.
  assert.equal(await exists(join(profile, 'node_modules', REMOTE)), false)
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, { [REMOTE]: '^0.1.1' })
  assert.equal(await readFile(join(profile, 'pnpm-lock.yaml'), 'utf8'), lock)
  assert.equal(warn.mock.callCount(), 1)
  failing = false
  entries.add(REMOTE)
  await writeNativeProfile(options)
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, {})
  assert.equal(await readFile(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'importers:\n  .: {}\n')
})

test('a pnpm install retires as its link; pnpm prunes the store entry later', async t => {
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7' }, installed: {},
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1' }, dsh: { profile: { bundles: [REMOTE] } } },
  })
  const store = join(profile, 'node_modules', '.pnpm', '@eduwork+dsh-remote-access@0.1.1', 'node_modules', REMOTE)
  await writePackage(store, { name: REMOTE, version: '0.1.1' })
  await mkdir(dirname(join(profile, 'node_modules', REMOTE)), { recursive: true })
  await symlink(store, join(profile, 'node_modules', REMOTE), 'junction')
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE], patches: [] })
  assert.equal(await exists(join(profile, 'node_modules', REMOTE)), false)
  assert.equal(await exists(join(store, 'package.json')), true, 'the link is removed without following it')
})

test('a retired install removes only its dependency entry from the pnpm lockfile importer', { skip: !process.env.EDUWORK_TEST_RUNTIME }, async t => {
  const yaml = await import(pathToFileURL(createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json')).resolve('yaml')).href)
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7' }, installed: { [REMOTE]: { version: '0.1.1' }, [OTHER]: { version: '1.0.0' } },
    manifest: { private: true, dependencies: { [REMOTE]: '^0.1.1', [OTHER]: '1.0.0' }, dsh: { profile: { bundles: [REMOTE, OTHER] } } },
  })
  const entry = `      '${REMOTE}':\n        specifier: ^0.1.1\n        version: 0.1.1\n`
  const lock = `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    dependencies:\n${entry}      '${OTHER}':\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  '${REMOTE}@0.1.1':\n    resolution: {integrity: sha512-${'a'.repeat(86)}==}\n\n  '${OTHER}@1.0.0':\n    resolution: {integrity: sha512-${'b'.repeat(86)}==}\n    engines: {node: '>=18'}\n\nsnapshots:\n\n  '${REMOTE}@0.1.1': {}\n\n  '${OTHER}@1.0.0': {}\n`
  await writeFile(join(profile, 'pnpm-lock.yaml'), lock)
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE], patches: [], yaml })
  assert.equal(await readFile(join(profile, 'pnpm-lock.yaml'), 'utf8'), lock.replace(entry, ''))
})

test('what pnpm resolved decides the source: a linked override stays, a registry version with peers retires', { skip: !process.env.EDUWORK_TEST_RUNTIME }, async t => {
  const yaml = await import(pathToFileURL(createRequire(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json')).resolve('yaml')).href)
  const ALIAS = '@eduwork/dsh-alias'
  const { home, installation, profile } = await setup(t, {
    shipped: { [REMOTE]: '0.1.7', [EDIT]: '0.1.2', [ALIAS]: '0.2.0' },
    installed: { [REMOTE]: { version: '0.1.1' }, [EDIT]: { version: '0.1.1' }, [ALIAS]: { name: '@someone/dsh-alias', version: '0.1.0' } },
    // `dsh plugin link` keeps the declaration and records the development copy as an override.
    manifest: { private: true, dependencies: { [REMOTE]: '0.1.1', [EDIT]: '^0.1.1', [ALIAS]: '0.1.0' }, dsh: { profile: { bundles: [REMOTE, EDIT, ALIAS] } } },
  })
  const lock = `lockfileVersion: '9.0'\n\noverrides:\n  '${REMOTE}': link:/srv/dev/dsh-remote-access\n\nimporters:\n\n  .:\n    dependencies:\n      '${ALIAS}':\n        specifier: 0.1.0\n        version: '@someone/dsh-alias@0.1.0'\n      '${EDIT}':\n        specifier: ^0.1.1\n        version: 0.1.1(@deepseek-ai/cordis@4.0.5)\n      '${REMOTE}':\n        specifier: link:/srv/dev/dsh-remote-access\n        version: link:/srv/dev/dsh-remote-access\n`
  await writeFile(join(profile, 'pnpm-lock.yaml'), lock)
  await writeNativeProfile({ profile, home, installation, bundles: [REMOTE, EDIT, ALIAS], patches: [], yaml })
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dependencies, { [REMOTE]: '0.1.1', [ALIAS]: '0.1.0' })
  for (const name of [REMOTE, ALIAS]) assert.equal(await exists(join(profile, 'node_modules', name, 'package.json')), true, name)
  assert.equal(await exists(join(profile, 'node_modules', EDIT)), false)
})
