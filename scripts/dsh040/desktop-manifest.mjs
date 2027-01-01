// The desktop Host reads the product manifest, not the CLI's package.json.
// Expose the CLI's shipped options there without selecting any profile bundles.
import assert from 'node:assert/strict'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const cliName = '@deepseek-ai/dsh'
const catalogName = '@deepseek-ai/dsh-official-bundles'

export async function desktopManifest040(runtime) {
  const root = await realpath(runtime)
  const file = async (...parts) => {
    const path = join(root, ...parts)
    assert.equal(await realpath(path), path, 'Unexpected linked desktop file: ' + path)
    assert((await lstat(path)).isFile(), 'Expected desktop file: ' + path)
    return path
  }
  const json = async (...parts) => JSON.parse(await readFile(await file(...parts), 'utf8'))
  const manifest = await json('package.json')
  const version = manifest.dependencies?.[cliName]
  assert.equal(version, '0.4.0-rc.2', 'Unexpected desktop CLI version')
  const installed = async name => {
    const pkg = await json('node_modules', name, 'package.json')
    assert.equal(pkg.name, name, 'Unexpected desktop package: ' + name)
    assert.equal(pkg.version, version, 'Unexpected desktop package version: ' + name)
    return pkg
  }
  const cli = await installed(cliName)
  assert.equal(cli.dependencies?.[catalogName], version, 'Unexpected official catalog dependency')
  await installed(catalogName)
  const entry = await file('node_modules', catalogName, 'lib/index.js')
  const { OPTIONAL_BUNDLES, ON_DEMAND_BUNDLES } = await import(pathToFileURL(entry))
  assert(Array.isArray(OPTIONAL_BUNDLES) && OPTIONAL_BUNDLES.length, 'Missing official DSH options')
  assert.equal(new Set(OPTIONAL_BUNDLES).size, OPTIONAL_BUNDLES.length, 'Duplicate official DSH option')
  for (const name of OPTIONAL_BUNDLES) {
    assert.match(name, /^@deepseek-ai\/dsh-[a-z0-9-]+$/)
    assert(!ON_DEMAND_BUNDLES.includes(name), 'On-demand package listed as a shipped option: ' + name)
    assert.equal(cli.dependencies[name], version, 'Unpinned official DSH option: ' + name)
    const pkg = await installed(name)
    const patch = pkg.dsh?.bundle?.patch
    assert.equal(patch, './cordis.patch.yml', 'Unexpected official DSH patch: ' + name)
    await file('node_modules', name, patch)
    if (Object.hasOwn(manifest.dependencies, name)) {
      assert.equal(manifest.dependencies[name], version, 'Conflicting desktop package version: ' + name)
    }
    manifest.dependencies[name] = version
  }
  return manifest
}
