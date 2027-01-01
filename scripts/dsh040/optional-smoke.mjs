// Only pass trusted, built source packages. Keep dev dependencies (especially
// older DSH versions) out of the staged Web profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isolatedEnvironment } from '../lib/dsh-web-smoke.mjs'
import { candidate as baseline } from '../dsh030/check.mjs'
import { readPublishedPackageLocks } from '../published-package-inputs.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { bootModule, checkPlugin, json, verifyRuntime } from './check.mjs'

const { values } = parseArgs({ options: { runtime: { type: 'string' }, plugin: { type: 'string', multiple: true } } })
assert.ok(values.runtime && values.plugin?.length, 'Use --runtime <candidate> --plugin <built source directory> [--plugin ...]')
const runtime = resolve(values.runtime)
const { dshVersion } = await verifyRuntime(runtime)
const boot = await bootModule(runtime)
const { PROFILE_TEMPLATES } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh-official-bundles/lib/index.js')))
const distribution = await json(new URL('../../config/distributions/generic.json', import.meta.url))
const root = await mkdtemp(join(tmpdir(), 'eduwork-optional-'))
try {
  const home = join(root, 'dsh')
  const profile = join(home, 'profiles/web')
  const documents = join(root, 'documents')
  await mkdir(documents)
  boot.initProfile(profile, PROFILE_TEMPLATES.web.bundles)
  const manifest = boot.readProfileManifest('optional', profile)
  await symlink(join(runtime, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  const names = []
  for (const path of values.plugin) {
    const source = await realpath(path)
    const pkg = await checkPlugin(runtime, source)
    assert.match(pkg.name, /^@eduwork\/dsh-(?:auto-approval|diagram|external-agents|verymath)$/u)
    assert(!names.includes(pkg.name), 'Duplicate plugin ' + pkg.name)
    const dest = join(profile, 'node_modules', pkg.name)
    await mkdir(dest, { recursive: true })
    const files = ['package.json', 'lib', 'cordis.patch.yml']
    if (pkg.name.endsWith('-verymath')) files.push('skills', 'SKILLS.json')
    if (pkg.name.endsWith('-diagram')) files.push('src', 'vendor', 'skills', 'locale', 'drawio.lock.json', 'icon.svg')
    for (const file of files) await cp(join(source, file), join(dest, file), { recursive: true })
    // Runtime-only dependencies are copied from the package's own npm ci.
    // Never carry a development Host over from an older workspace.
    const lock = await json(join(source, 'package-lock.json'))
    assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies)
    // These four package locks have a flat production graph. Some Host
    // peers are also devDependencies and npm does not flag them as dev.
    const needed = new Set(Object.keys(pkg.dependencies))
    for (const name of needed) {
      assert.match(name, /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u)
      assert(!name.startsWith('@deepseek-ai/'), 'Unexpected bundled Host ' + name)
      const key = 'node_modules/' + name
      const dependency = lock.packages[key]
      assert(dependency && !dependency.link, 'Expected locked package ' + name)
      const from = join(source, key)
      const installed = await json(join(from, 'package.json'))
      assert.equal(installed.name, name)
      assert.equal(installed.version, dependency.version, key)
      for (const child of Object.keys(dependency.dependencies ?? {})) {
        assert(!lock.packages[key + '/node_modules/' + child], 'Unexpected nested dependency ' + child)
        needed.add(child)
      }
      await cp(from, join(dest, key), { recursive: true, filter: file => file !== join(from, 'node_modules') })
    }
    manifest.dependencies[pkg.name] = pkg.version
    names.push(pkg.name)
  }
  const { disabledByDefaultBundles } = productOptionalBundlePolicy(await readPublishedPackageLocks(baseline), distribution.extensionDefaults)
  for (const name of names) assert(disabledByDefaultBundles.includes(name), name + ' is no longer off by default')
  boot.writeProfileManifest(profile, manifest)
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'ui-cua', config: { enabled: false } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
  ]))
  const script = fileURLToPath(new URL('./optional-profile.mjs', import.meta.url))
  const launches = []
  for (const phase of ['off', 'on', 'off-again']) {
    const result = spawnSync(process.execPath, [script, runtime, phase, ...names], {
      cwd: root, env: isolatedEnvironment(root, home), encoding: 'utf8', windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    })
    if (result.error) throw result.error
    assert.equal(result.status, 0, phase + ': ' + result.stderr.replace(/token=\S+/gu, 'token=[redacted]').slice(-3500))
    launches.push(await json(join(home, phase + '.json')))
  }
  console.log(JSON.stringify({ dshVersion, platform: process.platform, names, launches }, null, 2))
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
