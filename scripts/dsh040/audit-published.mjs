// Inspect the fixed npm baseline without modifying packages or granting exemptions.
// Profile composition and entry preflight both happen before any plugin code runs.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { candidate as baseline } from '../dsh030/check.mjs'
import { verifyInstalledPlugins } from '../dsh030/product-inputs.mjs'
import { readPublishedPackageLocks, verifyPublishedPackageInputs } from '../published-package-inputs.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { bootModule, inspectPlugin, json, verifyRuntime } from './check.mjs'

export async function auditPublished(runtime, dependencies) {
  const { dshVersion, packageLockSHA256, platform, arch } = await verifyRuntime(runtime)
  const locks = await readPublishedPackageLocks(baseline)
  for (const file of ['package.json', 'package-lock.json']) {
    assert((await readFile(join(dependencies, file))).equals(await readFile(join(baseline, 'source-probe', file))),
      'Expected the original plugin inputs: ' + file)
  }
  await verifyPublishedPackageInputs({ locks, dependencies, runtime })
  const modules = join(dependencies, 'node_modules')
  const files = await verifyInstalledPlugins(locks, modules)
  const distribution = await json(new URL('../../config/distributions/generic.json', import.meta.url))
  const { optionalBundles, disabledByDefaultBundles } = productOptionalBundlePolicy(locks, distribution.extensionDefaults)
  const boot = await bootModule(runtime)
  const { Context } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/cordis/lib/index.js')))
  const packages = [], bundles = [], entries = []
  for (const lock of locks) {
    const { name, version, commit, installedFilesSHA256 } = lock
    const dir = join(modules, name)
    const manifest = await json(join(dir, 'package.json'))
    const bundle = manifest.dsh?.bundle
    if (bundle) {
      bundles.push(name)
      const patches = boot.bundlePatchPaths(dir, bundle).flatMap(path => boot.loadOverlayPatches('dsh', path))
      for (const patch of patches) {
        for (const row of patch.insert ?? []) {
          if (row.name?.startsWith('@eduwork/')) entries.push({ id: row.id, name: row.name })
        }
      }
    }
    const client = []
    for (const id of manifest.dsh?.client?.inject ?? []) {
      const pkg = await json(join(runtime, 'node_modules', id, 'package.json'))
      assert.equal(pkg.name, id)
      client.push({ name: id, version: pkg.version })
    }
    const result = await inspectPlugin(runtime, manifest)
    assert.equal(result.version, version)
    packages.push({
      ...result, source: 'npm', commit, installedFilesSHA256, files: Object.keys(files[name]).length,
      optionalDefault: optionalBundles.includes(name) ? !disabledByDefaultBundles.includes(name) : null,
      client, bundle: !!bundle,
    })
  }

  // Ask for every bundle explicitly, including the four normally switched off.
  // Separately pass the individual rows from their patches to the official preflight.
  const dir = await mkdtemp(join(tmpdir(), 'eduwork-040-profile-'))
  const ctx = new Context()
  try {
    const anchor = join(dependencies, 'package.json')
    boot.initProfile(dir, bundles)
    assert.deepEqual(boot.readProfileVersionExemptions(dir), {})
    for (const name of bundles) {
      assert.equal(await realpath(boot.resolveBundleDir('dsh', name, anchor, dir)), await realpath(join(modules, name)))
    }
    const profile = boot.loadProfileDirectory('dsh', dir, anchor)
    ctx.provide('profileContext', { dir })
    const rows = boot.prepareProfileEntries(ctx, entries, pathToFileURL(anchor).href)
    for (const pkg of packages) {
      const skip = profile.skippedBundles.find(item => item.packageName === pkg.name)
      if (skip) {
        assert(skip.reason.includes('Plugin ' + pkg.name + '@' + pkg.version + ' is incompatible with dsh ' + dshVersion), skip.reason)
      }
      if (pkg.bundle) {
        pkg.layer = skip ? 'incompatible' : 'composed'
        assert.equal(profile.layers.some(layer => layer.packageName === pkg.name), !skip)
        assert.equal(!!skip, pkg.admission === 'incompatible')
      }
      pkg.preflight = rows.filter(row => row.name === pkg.name || row.name.startsWith(pkg.name + '/'))
        .map(({ id, name, disabled }) => ({ id, name, disabled: disabled === true }))
      assert(pkg.preflight.length, 'No bundle row found for ' + pkg.name)
      for (const row of pkg.preflight) assert.equal(row.disabled, pkg.admission === 'incompatible', row.name)
    }
    return {
      dshVersion, packageLockSHA256, platform, arch, scope: 'published npm inputs, profile layers and preflight only',
      totals: {
        packages: packages.length, files: packages.reduce((count, p) => count + p.files, 0),
        incompatible: packages.filter(p => p.admission === 'incompatible').length,
        bundles: bundles.length, skipped: profile.skippedBundles.length,
        rows: rows.length, disabled: rows.filter(row => row.disabled).length,
      },
      packages,
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, plugins: { type: 'string' } } })
  assert(values.runtime?.trim() && values.plugins?.trim(), 'Use --runtime <prepared Runtime> --plugins <installed npm inputs>')
  const result = await auditPublished(resolve(values.runtime), resolve(values.plugins))
  console.log(JSON.stringify(result, null, 2))
}
