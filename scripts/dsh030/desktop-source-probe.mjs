// Synthetic profile bundle. Report resolution from inside the running Host
// without giving the renderer a new API or recording configuration values.
import { realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const inject = ['loader', 'pluginPackages', 'profileContext', 'agents', 'agentLoop']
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
    host, reloadedEntries, boot: realpathSync(boot),
    profileBoot: realpathSync(require.resolve('@deepseek-ai/dsh/profile-boot')),
    agentLoop: { limit: ctx.agentLoop.config.maxParallelToolCalls.get(),
      hasLegacyField: Object.hasOwn(ctx.agentLoop.config, 'agents'), runningAgents: ctx.agents.list().length },
    version: getDshRuntimeVersion(), bundles: ctx.profileContext.startedBundles, sources }
  writeFileSync(join(process.env.EDUWORK_PROBE_ROOT, process.env.EDUWORK_PROBE_PHASE + '-sources.json'),
    JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
}
