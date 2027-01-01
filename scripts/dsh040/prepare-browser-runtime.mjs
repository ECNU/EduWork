// Development only. Assemble optional Playwright providers in a separate Web Runtime.
import assert from 'node:assert/strict'
import { cp, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { candidate, json, readInputs, verifyRuntime } from './check.mjs'

const browser = [
  '@deepseek-ai/dsh-browser-use', '@deepseek-ai/dsh-experimental-browser-use-runtime',
  '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp',
]
const playwright = '1.63.0-alpha-2026-08-31'
const versions = new Map([
  ...browser.map(name => [name, '0.4.0-rc.2']),
  ['@playwright/mcp', '0.0.80'], ['playwright', playwright], ['playwright-core', playwright],
])

export function checkBrowserExtras(rows, packageLock) {
  assert.deepEqual(rows.map(p => p.name), [...versions.keys()])
  for (const { name, version, resolved, integrity } of rows) {
    assert.equal(version, versions.get(name))
    assert.equal(resolved, 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz')
    assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
    assert(!Object.hasOwn(packageLock.packages, 'node_modules/' + name), 'Refusing to replace ' + name)
  }
}

export async function prepareBrowserRuntime(source, output) {
  source = await realpath(source)
  output = resolve(output)
  // Resolve the existing parent first, including junctions. Never create any
  // files below the input, even if the output path uses a different spelling.
  const parent = await realpath(dirname(output))
  const path = relative(source, parent)
  assert(path === '..' || path.startsWith('..' + sep) || isAbsolute(path), 'Output must be outside the Web Runtime')
  output = join(parent, basename(output))
  const receipt = await verifyRuntime(source)
  const { packageLock, lock } = await readInputs()
  assert.equal(process.versions.node, lock.node.version)
  const extras = await json(join(candidate, 'browser-extras.json'))
  checkBrowserExtras(extras, packageLock)
  const modules = join(output, 'node_modules')
  // A copied package scope must never redirect extraction to the Web tree.
  for (const scope of ['node_modules', 'node_modules/@deepseek-ai', 'node_modules/@playwright']) {
    const info = await lstat(join(source, scope)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info) assert(info.isDirectory(), 'Expected an ordinary directory for ' + scope)
  }
  for (const { name } of extras) {
    await assert.rejects(lstat(join(source, 'node_modules', name)), { code: 'ENOENT' })
  }
  const npm = createRequire(join(dirname(process.execPath), process.platform === 'win32' ? '.' : '../lib', 'node_modules/npm/package.json'))
  const pacote = npm('pacote')
  await mkdir(output)
  for (const item of ['node_modules', 'package.json', 'package-lock.json', '.chatecnu-dsh-npm-install-lock.json']) {
    await cp(join(source, item), join(output, item), { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true })
  }
  const manifests = []
  for (const { name, version, resolved, integrity } of extras) {
    const dir = join(modules, name)
    await pacote.extract(resolved, dir, { integrity, preferOffline: true, ignoreScripts: true, cache: process.env.npm_config_cache })
    const pkg = await json(join(dir, 'package.json'))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, version)
    manifests.push(pkg)
  }
  const require = createRequire(join(output, 'package.json'))
  const { satisfies } = require(join(modules, 'semver'))
  for (const pkg of manifests) {
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies })) {
      const dep = await json(join(modules, name, 'package.json'))
      assert.equal(dep.name, name)
      assert(satisfies(dep.version, range), pkg.name + ' requires ' + name + '@' + range)
    }
  }
  const cli = join(modules, '@playwright/mcp/cli.js')
  assert((await lstat(cli)).isFile())
  const [registry, resources, provider] = await Promise.all(browser.map(async name => {
    const entry = require.resolve(name)
    assert.equal(await realpath(entry), await realpath(join(modules, name, 'lib/index.js')))
    return import(pathToFileURL(entry))
  }))
  assert.equal(typeof registry.default, 'function')
  assert.equal(typeof resources.SessionResources, 'function')
  assert.equal(typeof provider.apply, 'function')
  assert.equal(typeof require('playwright-core').chromium.launch, 'function')
  await cp(join(source, '.chatecnu-dsh-runtime.json'), join(output, '.chatecnu-dsh-runtime.json'), { force: false, errorOnExist: true })
  await verifyRuntime(output)
  const result = { dshVersion: receipt.dshVersion, packageLockSHA256: receipt.packageLockSHA256, extras, chromiumDownloaded: false }
  await writeFile(join(output, '.eduwork-browser-extras.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  return result
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, output: { type: 'string' } } })
  assert(values.runtime?.trim() && values.output?.trim(), 'Use --runtime <Web Runtime> --output <new directory>')
  console.log(JSON.stringify(await prepareBrowserRuntime(values.runtime, values.output), null, 2))
}
