// Prepare a separate desktop tree. Never patch a shared
// Web Runtime, an npm cache entry or a previously prepared installation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { patchSessionSearchRuntime } from '../patch-session-search-runtime.mjs'
import { patchEntryCustomizationRuntime } from '../patch-entry-customization-runtime.mjs'
import { patchClientModuleMetadataRuntime } from '../patch-client-module-metadata-runtime.mjs'
import { candidate, verifyRuntime } from './check.mjs'
import { adaptBundleSource, bootEntry, bundlePatch } from './bundle-source.mjs'

const { values } = parseArgs({ options: { lock: { type: 'string' }, output: { type: 'string' } } })
assert.ok(values.output?.trim(), 'Use --output <new desktop runtime directory>')
if (values.lock) assert.equal(resolve(values.lock), join(candidate, 'LOCK.json'), 'Unexpected desktop Runtime lock')
const runtime = resolve(values.output)
const prepare = fileURLToPath(new URL('../../dsh-desktop/scripts/prepare-dsh-runtime.mjs', import.meta.url))
execFileSync(process.execPath, [prepare, '--source', 'npm', '--lock', join(candidate, 'LOCK.json'), '--output', runtime],
  { stdio: 'inherit' })

const receipt = await verifyRuntime(runtime)
assert.equal(receipt.dshVersion, bundlePatch.version)
const entry = join(runtime, bootEntry)
await writeFile(entry, adaptBundleSource(await readFile(entry)))
const modules = join(runtime, 'node_modules')
receipt.compatibilityPatches.push(
  bundlePatch,
  await patchSessionSearchRuntime(modules),
  await patchClientModuleMetadataRuntime(modules),
  await patchEntryCustomizationRuntime(modules),
)
await writeFile(join(runtime, '.chatecnu-dsh-runtime.json'), JSON.stringify(receipt, null, 2) + '\n')
await verifyRuntime(runtime, { desktop: true })
console.log('Prepared isolated desktop Runtime with ' + receipt.compatibilityPatches.map(patch => patch.id).join(', '))
