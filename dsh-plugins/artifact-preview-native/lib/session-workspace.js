// Native history browsing does not attach a live Agent. Observe the official
// persisted Session without creating one or accepting a caller-supplied cwd.
async function readSessionCwd(ctx, sessionId, signal) {
  signal?.throwIfAborted()
  const live = ctx.sessions.get(sessionId)
  if (live) return live.header?.cwd
  const query = ctx.get('sessionQuery')
  if (typeof query?.observeSession !== 'function') return undefined
  let observation
  try {
    observation = await query.observeSession(sessionId, { signal, projectionMode: 'none' })
    if (observation.header.id !== sessionId) throw new Error('preview session identity does not match')
    signal?.throwIfAborted()
    return observation.header.cwd
  } catch (error) {
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
    throw error
  } finally { observation?.[Symbol.dispose]() }
}

export function sessionDirectories(ctx, sessionId) {
  const registry = ctx.get?.('workspaceRegistry')
  if (!registry?.environments) return undefined
  const owner = registry.resolveBySession(sessionId)
  const env = owner && registry.environments.get(owner.defaultEnvironmentId)
  return {
    workspaceId: owner?.id,
    paths: env?.resources.filter(resource => resource.kind === 'dir').map(resource => resource.path) ?? [],
  }
}

export async function sessionCwd(ctx, sessionId, signal) {
  const cwd = await readSessionCwd(ctx, sessionId, signal)
  if (!cwd) return undefined
  // Reordering folders never moves an existing Session. Never reinterpret
  // relative names or imports against a different project's current main.
  const directories = sessionDirectories(ctx, sessionId)
  return !directories || directories.paths.includes(cwd) ? cwd : undefined
}
