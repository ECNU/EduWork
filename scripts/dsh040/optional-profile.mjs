// Child launched by optional-smoke.mjs with a fresh home and a loopback Web profile.
import assert from 'node:assert/strict'
import { realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bootModule } from './check.mjs'

const [runtime, phase, ...names] = process.argv.slice(2)
const home = process.env.DSH_HOME
assert.equal(home, join(process.cwd(), 'dsh'))
assert.ok(['off', 'on', 'off-again'].includes(phase))
const active = phase === 'on'
const progress = step => writeFile(join(home, 'progress.txt'), phase + ' ' + step)
await progress('starting')
const entries = {
  '@eduwork/dsh-diagram': [['dsh-diagram', '']],
  '@eduwork/dsh-auto-approval': [['auto-approval', '']],
  '@eduwork/dsh-external-agents': [['eduwork-external-agents', '']],
  '@eduwork/dsh-verymath': [['verymath', '/core'], ['tool-verymath', '/tool'], ['verymath-client', '']],
}
const expected = names.flatMap(name => entries[name].map(([id, subpath]) => [id, name + subpath]))
const boot = await bootModule(runtime)
const { runProfile } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')))
const { ctx, shutdown } = await runProfile({
  profile: 'web', environment: boot.loadLayeredEnv('dsh'), patchFiles: [],
  args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
})

async function listing() {
  const rows = await ctx.pluginManager.listBundles({ names })
  return rows.map(({ name, version, enabled, error }) => ({ name, version, enabled, error: error?.code }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'))
}
async function inspect() {
  await progress('listing')
  const first = await listing()
  assert.deepEqual(first.map(b => b.name).sort(), [...names].sort())
  assert.deepEqual(await listing(), first)
  for (const bundle of first) {
    assert.equal(bundle.error, undefined, bundle.name + ' ' + bundle.error)
    assert.equal(bundle.enabled, active, bundle.name)
  }
  const loaded = [...ctx.loader.entries()].filter(e => e.options.name.startsWith('@eduwork/') && !e.disabled && e.fiber?.state === 2)
  assert.deepEqual(loaded.map(e => [e.options.id, e.options.name]).sort(), active ? expected.sort() : [])
  for (const entry of loaded) {
    const name = entry.options.name
    const resolved = ctx.pluginPackages.packageOf(name, entry.parent.tree.ctx.baseUrl)
    const local = join(ctx.profileContext.dir, 'node_modules', name.split('/').slice(0, 2).join('/'), 'package.json')
    assert.equal(await realpath(resolved.manifestPath), await realpath(local), name)
  }
  if (names.includes('@eduwork/dsh-external-agents')) {
    const service = ctx.get('eduworkAgentConnections')
    assert.equal(!!service, active, 'External agent service state')
    if (active) await service.ready
  }
  for (const [name, tool] of [['@eduwork/dsh-diagram', 'diagram_export'], ['@eduwork/dsh-verymath', 'verymath_glossary_query']]) {
    if (names.includes(name)) assert.equal(!!ctx.tools.get(tool), active, tool)
  }
  return { phase, bundles: first, entries: loaded.map(e => e.options.id) }
}
let code = 1
try {
  const receipt = await inspect()
  if (phase !== 'off-again') {
    for (const name of names) {
      await progress(name)
      await ctx.pluginManager.setBundleEnabled(name, !active)
    }
    const updated = await listing()
    assert.equal(updated.length, names.length)
    for (const item of updated) assert.equal(item.enabled, !active, item.name)
  }
  await writeFile(join(home, phase + '.json'), JSON.stringify(receipt))
  await progress('stopping')
  code = 0
} catch (error) {
  console.error(error)
} finally {
  await shutdown.shutdown(code)
}
process.exitCode = code
