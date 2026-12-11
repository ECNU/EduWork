// Collect evidence from the supported pinned desktop recipe.
import { join } from 'node:path'
import { ensureDir, copyFileTo, isFile, writeJSON } from './build-util.mjs'

/** Copy the public Web evidence into the release evidence directory. */
export async function copyPublicWebEvidence(workspace, destination) {
  for (const [source, target] of [
    ['source-audit/core.json', 'core-source-audit.json'],
    ['source-report/client-build.json', 'client-build.json'],
  ]) {
    const file = workspace.resolvePath(source)
    if (await isFile(file)) await copyFileTo(file, join(destination, target))
  }
}

export async function writeStageTimingsEvidence(workspace, destination, { nativeCache = [] } = {}) {
  await ensureDir(destination)
  const executed = new Set(workspace.executed)
  const skipped = new Set(workspace.skipped)
  const stages = workspace.stages.map(({ name }) => {
    const status = executed.has(name) ? 'completed' : skipped.has(name) ? 'skipped' : 'not-run'
    return {
      stage: name,
      durationMs: status === 'not-run' ? null : workspace.checkpoint?.stages?.[name]?.durationMs ?? null,
      status,
    }
  })
  await writeJSON(join(destination, 'stage-timings.json'), { schemaVersion: 1, stages, nativeCache })
}
