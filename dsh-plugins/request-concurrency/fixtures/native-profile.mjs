// Run one isolated Web process per phase so a restart cannot reuse in-memory settings.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { writeNativeProfile } from '../../../dsh-host/native-profile.mjs'
import { importLegacySettings, stageLegacySettings } from '../../../dsh-host/settings-migration.mjs'

const [runtime, phase, series] = process.argv.slice(2)
const home = resolve('dsh'), profile = join(home, 'profiles/web')
assert.equal(process.env.DSH_HOME, home)
assert.ok(['initial', 'reopen', 'upgrade', 'delegation'].includes(phase))
const installAnchor = join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')
const manifest = JSON.parse(await readFile(installAnchor, 'utf8'))
assert.ok(manifest.version.startsWith(series + '.'), 'Unexpected DSH runtime: ' + manifest.version)

const localFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input?.url ?? input)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Non-local request in profile test')
  return localFetch(input, { ...init, redirect: 'error' })
}

const anchor = join(runtime, 'package.json')
const req = createRequire(anchor)
const load = name => import(pathToFileURL(req.resolve(name)))
const { runProfile } = await load('@deepseek-ai/dsh/profile-boot')
const { loadProfileDirectory } = await load('@deepseek-ai/dsh-app-boot')
const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
const { LlmAdapter } = await load('@deepseek-ai/dsh-llm')
const { parse } = req('yaml')

// Only resolve the local native entry and its runtime peer. The Host must select the entry itself.
const namespace = 'eduwork-concurrency'
const entry = '@eduwork/dsh-request-concurrency/lib/native.js'
const native = new URL('../lib/native.js', import.meta.url).href
registerHooks({
  resolve(name, context, next) {
    if (name === entry) return next(native, context)
    if (name === '@deepseek-ai/schemastery' && context.parentURL === native) {
      return next(name, { ...context, parentURL: pathToFileURL(anchor).href })
    }
    return next(name, context)
  },
})

const documents = resolve('documents')
await mkdir(documents, { recursive: true })
await mkdir(profile, { recursive: true })
const initial = phase === 'initial' || phase === 'delegation'
if (initial) {
  const legacy = { [namespace]: { maxParallelSubagents: 1 } }
  await writeFile(join(home, 'settings.yaml'), JSON.stringify(legacy), { flag: 'wx' })
}
await writeNativeProfile({
  profile, bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], parse,
  patches: [
    { id: 'ui-cua', config: { enabled: false } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
    ...phase === 'delegation' ? [{
      id: 'auxiliary-model-session-title', config: { model: { provider: 'local', model: 'title' } },
    }] : [],
    { insert: [{
      id: 'eduwork-request-concurrency', name: '@eduwork/dsh-request-concurrency',
      config: { maxConcurrentRequests: initial ? 3 : 9 },
    }] },
  ],
})
const pending = await stageLegacySettings(home)
const document = loadProfileDirectory('web', profile, installAnchor)
const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: { ...process.env } }])
const { ctx, shutdown } = await runProfile({
  profile: 'web', environment, resolvedProfile: { profile: document, installAnchor },
  patchFiles: [], args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
})

async function exerciseQueue(setLimit) {
  const seen = [], release = []
  let active = 0, peak = 0
  class LocalAdapter extends LlmAdapter {
    async *stream(options) {
      peak = Math.max(++active, peak)
      try {
        await new Promise(resolve => {
          seen.push(options.marker)
          release.push(resolve)
        })
        yield { type: 'text', text: 'ok' }
      } finally {
        active--
      }
    }
  }
  ctx.llm.registerAdapter(['fixture'], new LocalAdapter())
  async function run(marker, signal) {
    const stream = ctx.llm.stream({ provider: 'fixture', model: 'local', messages: [], marker, signal })
    for await (const _ of stream) { /* drain to release the slot */ }
  }
  async function waitFor(count) {
    for (let i = 0; i < 100 && seen.length < count; i++) await delay(10)
    assert.equal(seen.length, count)
  }

  // The four markers are local streams. A queued cancellation must leave the next waiter intact.
  const title = new AbortController()
  const runs = [
    run('parent'), run('child'),
    assert.rejects(run('title', title.signal), error => error === title.signal.reason),
    run('compact'),
  ]
  await waitFor(1)
  await tick()
  assert.deepEqual(seen, ['parent'])
  title.abort()
  await setLimit(2)
  await waitFor(2)
  assert.deepEqual(seen, ['parent', 'child'])
  await setLimit(1)
  release.shift()()
  await tick()
  assert.equal(active, 1)
  assert.equal(seen.length, 2)
  release.shift()()
  await waitFor(3)
  release.shift()()
  await Promise.all(runs)
  assert.deepEqual(seen, ['parent', 'child', 'compact'])
  assert.equal(peak, 2)
  assert.equal(active, 0)
}

let code = 1
try {
  await ctx.loader.await()
  const plugin = [...ctx.loader.entries()].find(row => row.options.id === namespace)
  assert.equal(plugin?.options.name, entry)
  assert.equal(plugin.fiber?.state, 2)
  const descriptor = () => ctx.settings.describe().find(row => row.ns === namespace)
  const limit = () => descriptor().value.maxConcurrentRequests
  assert.equal(limit(), initial ? 3 : 1)
  const migration = await importLegacySettings(ctx, pending, parse)
  assert.deepEqual(migration.imported, initial ? [namespace] : [])
  assert.equal(limit(), initial ? 2 : 1)

  const form = () => ctx.settingsController.describe().namespaces.find(row => row.ns === namespace)
  const setLimit = (value, revision = form().revision) => ctx.settingsController.mutate(
    namespace, [{ op: 'set', path: ['maxConcurrentRequests'], value }], revision,
  )
  assert.equal(form().value.maxConcurrentRequests, limit())
  if (initial) {
    const before = form().revision
    const saved = await setLimit(1)
    assert.equal(saved.value.maxConcurrentRequests, 1)
    await assert.rejects(setLimit(4, before), error => error.code === 'settings/conflict')
  }
  assert.equal(limit(), 1)
  await assert.rejects(setLimit(0))
  await assert.rejects(setLimit(65))
  assert.equal(limit(), 1)
  if (phase === 'delegation') {
    const { verifyDelegation } = await import('./delegation.mjs')
    const { defineTool } = await load('@deepseek-ai/dsh-tools')
    await verifyDelegation(ctx, LlmAdapter, defineTool, documents)
  } else {
    await exerciseQueue(setLimit)
  }
  assert.equal(descriptor().user.maxConcurrentRequests, 1)
  assert.equal(descriptor().user.maxParallelSubagents, undefined)
  console.log('verified ' + phase)
  code = 0
} catch (error) {
  console.error(error.stack)
} finally {
  await shutdown.shutdown(code)
}
process.exitCode = code
