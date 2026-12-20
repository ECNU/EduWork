// Windows development inputs only. Published plugins and their release locks stay independent.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { inspectArchive } from '../packages/archive.mjs'
import { groups, packages, selectPackage } from '../packages/catalog.mjs'
import { npm } from '../packages/npm.mjs'
import { verifyMediaTemplate } from '../verify-media-template.mjs'
import { candidate, verifyRuntime } from './check.mjs'
import { checkDevelopmentPlugins, digest, json } from './product-inputs.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const lockDir = join(candidate, 'desktop-plugins')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const outside = (root, dir) => {
  const path = relative(root, dir)
  return isAbsolute(path) || path === '..' || path.startsWith('..' + sep)
}

// Until consumers move to the new npm versions, install their exact older
// internal pins under the consumer, just as npm would.
export async function pluginPlan() {
  const dependencies = {}, nested = [], builds = []
  const manifests = new Map()
  for (const pkg of packages) {
    const manifest = await json(join(repository, pkg.directory, 'package.json'))
    assert.equal(manifest.name, pkg.name)
    manifests.set(pkg.name, manifest)
  }
  for (const group of groups) {
    const root = selectPackage(group).directory
    const path = join(repository, root, 'package-lock.json')
    const lock = await json(path)
    builds.push({ group, root, lockSHA256: await digest(path) })
    for (const pkg of packages.filter(p => p.group === group)) {
      const manifest = manifests.get(pkg.name)
      assert(!manifest.optionalDependencies, 'Review optional plugin dependencies')
      for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
        if (manifests.get(name)?.version === range) continue
        const row = lock.packages['node_modules/' + name]
        assert(row?.version && !row.link && !row.dev, 'Expected a production pin for ' + name)
        if (name.startsWith('@eduwork/')) {
          assert(manifests.has(name), 'Unknown internal plugin ' + name)
          assert.equal(row.version, range)
          assert(!row.optionalDependencies, 'Review nested optional dependencies')
          for (const [child, pin] of Object.entries(row.dependencies ?? {})) {
            assert.equal(manifest.dependencies[child], pin, 'Nested dependency needs its own reviewed pin')
          }
          nested.push({ parent: pkg.name, name, version: range, integrity: row.integrity })
        } else {
          assert.equal(dependencies[name] ?? row.version, row.version, 'Conflicting pins for ' + name)
          dependencies[name] = row.version
        }
      }
    }
  }
  return { builds, dependencies, nested }
}

export function checkLock(manifest, lock, dependencies) {
  assert.deepEqual(manifest, { name: 'eduwork-dsh030-desktop-plugin-dependencies', private: true, dependencies },
    'Refresh desktop-plugins from the package locks')
  assert.equal(lock.lockfileVersion, 3)
  assert.deepEqual(lock.packages[''], { name: manifest.name, dependencies })
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue
    assert(!entry.link && !entry.dev && !/node_modules\/@(eduwork|deepseek-ai)\//.test(key), 'Unexpected production package ' + key)
    const name = key.split('node_modules/').at(-1)
    assert.equal(entry.resolved, 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + entry.version + '.tgz')
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
  }
  for (const [name, pin] of Object.entries(dependencies)) assert.equal(lock.packages['node_modules/' + name].version, pin)
}

// Use the public snapshot to exclude old build outputs, user files and local installs.
async function copySource(files, root, build) {
  for (const { path, sha256 } of files) {
    if (!path.startsWith(root + '/')) continue
    assert(!outside(join(build, root), join(build, path)), 'Invalid source path')
    const bytes = await readFile(join(repository, path))
    assert.equal(sha(bytes), sha256, 'Stale source receipt for ' + path)
    await mkdir(dirname(join(build, path)), { recursive: true })
    await writeFile(join(build, path), bytes)
  }
}

async function prepare(runtime, output) {
  const info = await verifyRuntime(runtime, { desktop: true })
  assert.equal(process.versions.node, (await json(join(candidate, 'LOCK.json'))).node.version)
  const { builds, dependencies, nested } = await pluginPlan()
  const lock = join(lockDir, 'package-lock.json')
  checkLock(await json(join(lockDir, 'package.json')), await json(lock), dependencies)
  const snapshot = await json(join(repository, 'source-receipt.json'))
  assert.equal(sha(JSON.stringify(snapshot.files)), snapshot.fileSetSHA256)
  const parent = await realpath(dirname(output))
  for (const dir of [repository, runtime]) assert(outside(await realpath(dir), parent), 'Use a new external output directory')
  await mkdir(output)
  const modules = join(output, 'node_modules')
  const ci = ['ci', '--ignore-scripts', '--no-audit', '--no-fund']
  for (const file of ['package.json', 'package-lock.json']) await cp(join(lockDir, file), join(output, file))
  npm([...ci, '--omit=dev'], { cwd: output, stdio: 'inherit' })
  const pacote = createRequire(join(dirname(process.execPath), 'node_modules/npm/package.json'))('pacote')
  const archives = []
  for (const { root, group } of builds) {
    console.log('Building', group)
    const build = await mkdtemp(join(parent, 'plugin-'))
    try {
      await copySource(snapshot.files, root, build)
      const cwd = join(build, root)
      npm([...ci, '--include=dev'], { cwd, stdio: 'inherit' })
      npm(['run', 'build', '--if-present'], { cwd, stdio: 'inherit',
        env: { ...process.env, EDUWORK_MESSAGE_EDIT_RUNTIME: runtime } })
      for (const pkg of packages.filter(p => p.group === group)) {
        const dir = join(build, pkg.directory)
        const [pack] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', build], { cwd: dir }))
        const archive = join(build, pack.filename)
        const bytes = await readFile(archive)
        const { manifest } = inspectArchive(bytes, pkg, (await json(join(dir, 'package.json'))).version)
        const destination = join(modules, pkg.name)
        await pacote.extract(archive, destination, { ignoreScripts: true, integrity: pack.integrity, cache: process.env.npm_config_cache })
        archives.push({ name: pkg.name, version: manifest.version, sha256: sha(bytes) })
        for (const child of nested.filter(row => row.parent === pkg.name)) {
          const from = join(cwd, 'node_modules', child.name)
          const installed = await json(join(from, 'package.json'))
          assert.equal(installed.name, child.name)
          assert.equal(installed.version, child.version)
          await cp(from, join(destination, 'node_modules', child.name), { recursive: true })
        }
      }
    } finally {
      await rm(build, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  await checkDevelopmentPlugins(runtime, output)
  await verifyMediaTemplate(join(modules, '@eduwork/dsh-artifact-services'))
  const receipt = { developmentOnly: true, dshVersion: info.dshVersion, sourceFileSetSHA256: snapshot.fileSetSHA256,
    productionLockSHA256: await digest(lock), builds, archives, nested }
  await writeFile(join(output, 'development-plugins.json'), JSON.stringify(receipt, null, 2) + '\n')
  console.log('Prepared', archives.length, 'source plugins from', builds.length, 'build roots')
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, output: { type: 'string' } } })
  assert(values.runtime?.trim() && values.output?.trim(), 'Use --runtime <desktop Runtime> --output <new directory>')
  await prepare(resolve(values.runtime), resolve(values.output))
}
