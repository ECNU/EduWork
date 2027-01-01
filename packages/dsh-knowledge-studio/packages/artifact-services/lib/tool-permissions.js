import { isAbsolute, join, resolve } from 'node:path'
import { assertWithinWorkspace } from './media-paths.js'

// DSH passes the same execution object through pre-execute and dispatch.
// Keep approvals scoped to the directory shown, not to the whole session.
const approvedRoots = new WeakMap()

export async function artifactRoot(ctx, exec) {
  const session = exec.agent?.session
  const service = ctx.get?.('workingDirectory')
  if (!session?.header?.cwd || exec.host || service?.host?.(session)) throw new Error('Artifacts require a local session workspace')
  const cwd = service ? service.get(session) : session.header.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Artifact workspace is unavailable')
  const options = { cwd, signal: exec.signal }
  const root = await ctx.fs.resolve('.', options)
  const path = ctx.fs.processPath(root)
  let prefix = ''
  if (cwd !== session.header.cwd) {
    const project = await ctx.fs.resolve(session.header.cwd, options)
    prefix = assertWithinWorkspace(ctx.fs.processPath(project), path)
  }
  if (approvedRoots.has(exec) && approvedRoots.get(exec) !== path) throw new Error('Workspace changed after approval; retry the operation')
  return { root, options, path, prefix }
}

// Tool calls are relative to the checkout. Persisted cards are resolved from
// the session's original directory, including when reopened without an Agent.
export function artifactPaths(checkout, relativePath) {
  if (!checkout.prefix || !relativePath) return { relativePath }
  const file = assertWithinWorkspace(checkout.path, resolve(checkout.path, relativePath))
  return { relativePath, previewPath: join(checkout.prefix, file).replaceAll('\\', '/') }
}

/**
 * File effects use the effective sandbox policy, not the UI preset name.
 * Custom presets can select workspace-write too. Older hosts without the
 * policy service retain their canonical preset behavior; unknown modes ask.
 */
export function artifactPolicy(ctx, exec) {
  if (!exec.agent) return undefined
  const resolver = ctx.get?.('sandboxPolicy')
  if (resolver) return resolver.resolve({ session: exec.agent.session })
  return { mode: ctx.permissionPresets.current(exec.agent.session) }
}

/** Fixed workspace operations reuse write access; arbitrary code needs separate approval. */
export async function decideWorkspaceWrite(ctx, exec, next, reason, { executesCode = false, displayReason } = {}) {
  if (!exec.agent) return { kind: 'deny', reason: 'Artifact writes require an Agent-backed session' }
  const checkout = await artifactRoot(ctx, exec).catch(() => undefined)
  if (!checkout) return { kind: 'deny', reason: 'Artifact writes require a local session workspace' }
  const { root, options, path } = checkout
  approvedRoots.set(exec, path)
  const policy = artifactPolicy(ctx, exec)
  if (policy?.mode === 'danger-full-access') return next()
  if (!executesCode && policy?.mode === 'workspace-write') {
    // The process-backed renderers keep their own canonical path fences.
    // A custom policy may narrow the root, so do not silently widen it to cwd.
    if (policy.workspaceRoot !== undefined) {
      const allowed = await ctx.fs.resolve(policy.workspaceRoot, options)
      if (!ctx.fs.contains(allowed, root)) {
        return { kind: 'deny', reason: 'Artifact workspace is outside the allowed write root' }
      }
    }
    return next()
  }
  if (options.cwd !== exec.agent.session.header.cwd) {
    reason += ` (${path})`
    if (displayReason) displayReason = { en: `${displayReason.en} (${path})`, zh: `${displayReason.zh}（${path}）` }
  }
  // Keep the audit reason stable. DSH resolves the optional display copy using
  // the viewer's current language, including after a pending prompt is shown.
  return { kind: 'ask', reason, ...(displayReason === undefined ? {} : { displayReason }) }
}
