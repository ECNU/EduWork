// Synthetic profile bundle. Report resolution from inside the running Host
// without giving the renderer a new API or recording configuration values.
import assert from 'node:assert/strict'
import { realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const inject = ['loader', 'pluginPackages', 'profileContext', 'agents', 'agentLoop', 'storageDomain']

// Only the storage specification is shared with Memory. This probe does not
// load the product plugin or write anything outside the disposable profile.
async function checkMemoryStorage(ctx) {
  const spec = join(process.env.EDUWORK_PRODUCT_ROOT, 'd', 'memory-spec.mjs')
  const { memoryDomain } = await import(pathToFileURL(spec))
  const domain = await ctx.storageDomain.open(memoryDomain)
  try {
    const policies = domain.table('session_policies')
    const key = 'synthetic-desktop'
    const value = { sessionId: key, use_memories: false, generate_memories: null, updatedAt: null }
    if (process.env.EDUWORK_PROBE_PHASE === 'cold') {
      assert.equal(policies.get(key), undefined)
      await policies.put(key, value)
      return 'written'
    }
    assert.deepEqual(policies.get(key), value)
    return 'restored'
  } finally {
    await domain.close()
  }
}

export async function apply(ctx, { patchVersion }) {
  const host = realpathSync(process.argv[1])
  const require = createRequire(host)
  const boot = require.resolve('@deepseek-ai/dsh-app-boot')
  const { getDshRuntimeVersion, readBundlePatches } = await import(pathToFileURL(boot))
  // The settings editor and plugin manager reconstruct the bundle layers.
  // Read them without the initial profile, as those consumers do.
  const reloadedEntries = readBundlePatches('dsh', ctx.profileContext)
    .flatMap(patch => patch.insert ?? []).filter(row => row.name === 'eduwork-desktop-source-probe').map(row => row.id)
  const sources = []
  for (const entry of ctx.loader.entries()) {
    if (entry.options.group || !entry.options.name) continue
    const pkg = ctx.pluginPackages.packageOf(entry.options.name, entry.parent.tree.ctx.baseUrl)
    if (pkg) sources.push({ entryId: entry.id, name: pkg.name, version: pkg.version, manifest: realpathSync(pkg.manifestPath) })
  }
  const receipt = { pid: process.pid, node: process.version, probe: realpathSync(import.meta.filename), patchVersion,
    memoryPolicy: await checkMemoryStorage(ctx),
    host, reloadedEntries, boot: realpathSync(boot),
    profileBoot: realpathSync(require.resolve('@deepseek-ai/dsh/profile-boot')),
    agentLoop: { limit: ctx.agentLoop.config.maxParallelToolCalls.get(),
      hasLegacyField: Object.hasOwn(ctx.agentLoop.config, 'agents'), runningAgents: ctx.agents.list().length },
    version: getDshRuntimeVersion(), bundles: ctx.profileContext.startedBundles, sources }
  writeFileSync(join(process.env.EDUWORK_PROBE_ROOT, process.env.EDUWORK_PROBE_PHASE + '-sources.json'),
    JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
}
