import { MemoryPolicyError, citeSources, formatSessionReferenceMention, redactSensitive } from './core.js'

// DSH 0.4 can attach unrelated workspaces to one directory. Neither a path
// nor a target id supplied by the model proves membership.
export function sharedDirectories(ctx) {
  return !!ctx.get('sessionSearch') || typeof ctx.get('workspaceRegistry')?.findByMainDirectory === 'function'
}

export function projectOf(ctx, agent) {
  if (!sharedDirectories(ctx)) return legacyDirectory(agent)
  const workspace = ctx.get('workspaceRegistry')?.resolveBySession?.(agent.session.id)
  return workspace?.id && workspace.sessionIds.includes(agent.session.id) ? 'workspace:' + workspace.id : undefined
}

export function legacyDirectory(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
}

function denied() {
  return new MemoryPolicyError('PRIOR_CHAT_UNAVAILABLE', '只能读取当前工作区中可用的过往对话。')
}

export function historyAccess(ctx, core, agent) {
  const caller = agent.session.id
  const registry = ctx.get('workspaceRegistry')
  const owner = registry?.resolveBySession?.(caller)?.id
  function visible() {
    if (!core.effectivePolicy(caller).search) throw new MemoryPolicyError('PRIOR_CHAT_SEARCH_DISABLED', '当前对话未启用过往对话检索。')
    const current = registry?.resolveBySession?.(caller)
    const archived = new Set(registry?.archivedSessionIds ?? [])
    if (!owner || current?.id !== owner || !current.sessionIds.includes(caller) || archived.has(caller)) throw denied()
    return new Set(current.sessionIds.filter(id => id !== caller && !archived.has(id)))
  }
  function authorize(id) {
    if (!visible().has(id) || registry.resolveBySession(id)?.id !== owner) throw denied()
  }
  return { visible, authorize }
}

export async function searchWorkspace(ctx, core, exec, query, limit) {
  const access = historyAccess(ctx, core, exec.agent)
  const ids = access.visible()
  if (!ids.size) return { query, scope: 'current-project', complete: true, hasMore: false, results: [] }
  const search = ctx.get('sessionSearch')
  if (!search?.capabilities().enabled) throw new MemoryPolicyError('PRIOR_CHAT_INDEX_DISABLED', 'DSH 会话全文检索尚未在当前装配中启用。')
  const page = await search.search({
    query, fields: ['prompt', 'response'], includeSessionIds: [...ids],
    limit: Math.min(limit, search.capabilities().maxLimit),
  }, { signal: exec.signal })
  const now = access.visible()
  const results = []
  for (const hit of page.items) {
    const { sessionId, match } = hit
    if (!ids.has(sessionId) || !now.has(sessionId) || !Number.isSafeInteger(match.seq)) continue
    access.authorize(sessionId)
    const title = hit.title || '过往对话'
    results.push({
      sessionId, title, createdAt: hit.createdAt, sameProject: true,
      match: { seq: match.seq, type: match.field === 'prompt' ? 'user/message' : 'assistant/message',
        time: match.time, snippet: redactSensitive(match.snippet) },
      citation: formatSessionReferenceMention(sessionId, title),
    })
  }
  return { query, scope: 'current-project', complete: page.complete, hasMore: page.hasMore, results }
}

// A user-scoped preference is available globally. References attached to
// that preference do not make their source sessions globally readable.
export function visibleRecord(ctx, core, agent, record) {
  if (!sharedDirectories(ctx)) return record
  const access = historyAccess(ctx, core, agent)
  const sources = record.sources.filter(source => {
    if (/^dsh-session:/i.test(source.uri ?? '')) return false
    if (!source.sessionId) return source.kind !== 'session'
    if (source.sessionId === agent.session.id) return true
    try { access.authorize(source.sessionId); return true } catch { return false }
  })
  return { ...record, sources, ...('citations' in record ? { citations: citeSources(sources) } : {}) }
}

// Optional official tools currently authorize by cwd, including lineage and
// arbitrary event reads. Keep the user-facing sidebar independent.
const directoryTools = new Set(['session_search', 'session_event_search', 'session_event_read', 'session_trace', 'session_event_trace'])
export function historyGuard(ctx, execution) {
  if (directoryTools.has(execution.name) && sharedDirectories(ctx)) return '请使用受工作区和对话设置限制的过往对话检索工具。'
}
