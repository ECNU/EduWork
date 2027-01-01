import { randomUUID } from 'node:crypto'
import { buildForkSeed, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { SIDE_BOUNDARY, disallowedSideTool } from './boundary.js'
import { buildTitleInput, normalizeTitle, questionAndAnswerOf, titleSystem } from './title.js'

export const SIDE_CHAT_PATH = '/api/eduwork/side-chat'

export class SideChatError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

function validateOwner(owner) {
  if (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{24,128}$/.test(owner)) throw new SideChatError('Invalid temporary-chat owner')
}

/** One plugin-authored user message for the title model. */
function pluginUserMessage(text) {
  return {
    id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'eduwork-side-chat' },
  }
}

/** One owning handle per temporary chat. Ownership never expires with inactivity. */
export class SideChatService {
  constructor(ctx) {
    this.ctx = ctx
    this.entries = new Map()
    this.disposed = false
  }

  async open({ owner, sourceSessionId, atSeq, title }) {
    validateOwner(owner)
    if (typeof this.ctx.get('workspaceRegistry')?.archiveSession !== 'function') throw new SideChatError('Session archiving is unavailable', 503)
    if (this.disposed) throw new SideChatError('Side-chat service is closing', 503)
    if (typeof sourceSessionId !== 'string' || sourceSessionId.length === 0 || sourceSessionId.length > 256
      || !Number.isSafeInteger(atSeq) || atSeq < 0) throw new SideChatError('Choose an existing message boundary')
    const placeholder = typeof title === 'string' && title.trim() !== '' ? title.trim().slice(0, 200) : undefined
    const existing = this.entries.get(owner)
    if (existing) {
      if (existing.sourceSessionId !== sourceSessionId || existing.atSeq !== atSeq || existing.closing) {
        throw new SideChatError('Close the existing side chat first', 409)
      }
      await existing.creation
      if (existing.closing) throw new SideChatError('Side chat was closed while opening', 409)
      return this.describe(existing)
    }
    const entry = {
      owner, sourceSessionId, atSeq, sessionId: SessionId(`side-${randomUUID()}`), placeholder,
      controller: new AbortController(),
      closing: false, handle: undefined, creation: undefined, cleanup: undefined,
    }
    this.entries.set(owner, entry)
    entry.creation = this.create(entry)
    try {
      await entry.creation
      if (entry.closing) throw new SideChatError('Side chat was closed while opening', 409)
      return this.describe(entry)
    } catch (error) {
      await this.close({ owner }).catch(() => {})
      throw error
    }
  }

  async create(entry) {
    const signal = entry.controller.signal
    const observed = await this.ctx.sessionQuery.observeSession(SessionId(entry.sourceSessionId), { signal, projectionMode: 'none' })
    try {
      if (observed.header.id !== entry.sourceSessionId || observed.header.id.startsWith('side-')) throw new SideChatError('Choose a source conversation')
      const registry = this.ctx.workspaceRegistry
      const native = typeof registry.resolveBySession === 'function' && typeof this.ctx.agents.createFromData === 'function'
      // Cold reads may include in-memory repairs for an interrupted turn. Only
      // a stored event may be selected. Never fall forward to the last turn.
      if (native && entry.atSeq >= (observed.persistedEventCount ?? observed.cursor + 1)) {
        throw new SideChatError('The selected message has not been stored')
      }
      const end = SessionLogOffset(entry.atSeq + 1)
      const events = native ? await observed.data.readEvents(SessionLogOffset(0), end) : observed.events.slice(0, end)
      const boundary = events[entry.atSeq]
      if (boundary?.seq !== entry.atSeq || !['user/message', 'assistant/message', 'turn/end'].includes(boundary.type)) {
        throw new SideChatError('The selected message is no longer available')
      }
      const model = events.findLast(event => event.type === 'request/header')?.data.header.config
        ?? this.ctx.get('agentDefaultModel')?.currentSelection() ?? {}
      entry.model = model
      const presets = this.ctx.get('agentPresets')
      const presetId = presets ? (await presets.resolve(observed.header.agentPreset)).id : undefined
      const meta = { parentSession: observed.header.id, ...(presetId ? { agentPreset: presetId } : {}) }
      signal.throwIfAborted()
      const options = {
        agentOptions: { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort },
        signal: entry.controller.signal,
        setup: async (agentCtx, _agent) => {
          if (presets) await presets.mount(agentCtx, presetId)
          agentCtx.systemPrompt.context({ name: 'eduwork-side-boundary', order: 999_000, text: SIDE_BOUNDARY, required: true, interpolate: false })
          agentCtx.on('tools/pre-execute', (exec, next) => disallowedSideTool(exec.name)
            ? Promise.resolve({ kind: 'deny', reason: 'Temporary side chats cannot own subagents or long-lived background work' })
            : next())
        },
      }
      if (native) {
        // 0.4 creates a durable fork with the official inherited prefix and
        // closers. createFromData takes ownership even if Agent setup fails.
        const sourceWorkspace = registry.resolveBySession(observed.header.id)
        const child = await observed.data.fork(entry.sessionId, { at: boundary.seq, meta, signal })
        entry.forked = true
        entry.seedLength = child.seq
        entry.handle = await this.ctx.agents.createFromData(child, options)
        if (sourceWorkspace?.id !== registry.resolveBySession(observed.header.id)?.id) {
          throw new SideChatError('Source workspace changed while opening', 409)
        }
        await sourceWorkspace?.attachSession(entry.sessionId)
      } else {
        const seed = buildForkSeed(events, boundary.seq)
        entry.seedLength = seed.length
        entry.handle = await this.ctx.agents.create({
          sessionId: entry.sessionId, seed, inheritedEventCount: end,
          meta: { ...meta, cwd: observed.header.cwd, isSeeded: true },
          ...options,
        })
        await this.attachWorkspace(entry.sessionId, observed.header.cwd)
      }
      if (entry.placeholder !== undefined) this.renameSession(entry, entry.placeholder)
    } finally {
      observed[Symbol.dispose]()
    }
  }

  /** Rename the live side session through the host's own title service. */
  renameSession(entry, title) {
    const titles = this.ctx.get('sessionTitle')
    const session = entry.handle?.agent?.session
    if (titles === undefined || session === undefined) return false
    try {
      titles.rename(session, title)
      return true
    } catch {
      // A rejected title only costs the display name.
      return false
    }
  }

  async attachWorkspace(sessionId, cwd) {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof cwd !== 'string' || cwd === '') return undefined
    try {
      const workspace = await registry.resolveByPath(cwd)
      await workspace?.attachSession(sessionId)
      return workspace
    } catch {
      // A missing or unregistered Workspace only costs presentation, never the chat.
      return undefined
    }
  }

  describe(entry) {
    return { sessionId: entry.sessionId, sourceSessionId: entry.sourceSessionId, atSeq: entry.atSeq, seedLength: entry.seedLength ?? 0 }
  }

  /**
   * Generate the final title for one open side chat from its own first turn.
   * The seeded source history is skipped: only what the user asked in the side
   * chat, and the answer produced there, may name it.
   */
  async title({ owner, sessionId, locale, prefix }) {
    validateOwner(owner)
    const entry = this.entries.get(owner)
    if (!entry || entry.sessionId !== sessionId || entry.closing) throw new SideChatError('Temporary chat has ended', 410)
    if (entry.title !== undefined) return { title: entry.title }
    const llm = this.ctx.get('llm')
    const model = entry.model ?? this.ctx.get('agentDefaultModel')?.currentSelection() ?? {}
    if (llm === undefined || typeof model.provider !== 'string' || typeof model.model !== 'string') return { title: null }
    const observed = await this.ctx.sessionQuery.observeSession(SessionId(sessionId))
    try {
      const own = observed.events.slice(entry.seedLength ?? 0)
      const { question, answer } = questionAndAnswerOf(own)
      const input = buildTitleInput(question, answer, locale)
      if (input.trim() === '') return { title: null }
      let text = ''
      const signal = AbortSignal.any([entry.controller.signal, AbortSignal.timeout(8000)])
      signal.throwIfAborted()
      // The LLM service dispatches through a prepared call: routing, defaults
      // and validation happen in prepareCall, and stream() only accepts that
      // exact resolved config.
      const call = await llm.prepareCall({
        provider: model.provider, model: model.model, maxTokens: 64,
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
      }, signal)
      for await (const chunk of call.stream({
        ...call.config, messages: [pluginUserMessage(input)], system: titleSystem(locale),
        sessionId, purpose: 'eduwork-side-chat-title', signal,
      })) {
        if (chunk?.type === 'text-delta') text += chunk.text
        else if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) return { title: null }
      }
      const title = normalizeTitle(text)
      if (title === '') return { title: null }
      const label = typeof prefix === 'string' && prefix.trim() !== '' ? prefix.trim().slice(0, 40) : ''
      const display = label === '' ? title : `${label} · ${title}`
      if (!this.renameSession(entry, display)) return { title: null }
      entry.title = display
      return { title: display }
    } catch {
      // A failed title pass only costs the display name; the chat keeps working.
      return { title: null }
    } finally {
      observed[Symbol.dispose]()
    }
  }

  heartbeat({ owner, sessionId }) {
    // Compatibility status check for older clients; it never extends a timer.
    validateOwner(owner)
    const entry = this.entries.get(owner)
    if (!entry || entry.closing || entry.sessionId !== sessionId) throw new SideChatError('Temporary chat has ended', 410)
    return this.describe(entry)
  }

  async close({ owner, sessionId }) {
    validateOwner(owner)
    const entry = this.entries.get(owner)
    if (!entry) return { closed: true }
    if (sessionId !== undefined && entry.sessionId !== sessionId) throw new SideChatError('Temporary-chat owner does not match', 409)
    entry.closing = true
    entry.controller.abort(new Error('Temporary side chat closed'))
    entry.cleanup ??= (async () => {
      await entry.creation?.catch(() => {})
      await entry.handle?.dispose()
      // Archive through the public registry contract. Keep both the durable
      // transcript and its Workspace membership so it can be restored later.
      // Failure retains ownership and lets retryCleanup try again.
      if (entry.handle || entry.forked) await this.ctx.workspaceRegistry.archiveSession(entry.sessionId, { stopActivity: true })
      if (this.entries.get(owner) === entry) this.entries.delete(owner)
      return { closed: true }
    })().catch(error => { entry.cleanup = undefined; throw error })
    return entry.cleanup
  }

  async retryCleanup() {
    await Promise.allSettled([...this.entries.values()]
      .filter(entry => entry.closing)
      .map(entry => this.close({ owner: entry.owner })))
  }

  async dispose() {
    this.disposed = true
    const results = await Promise.allSettled([...this.entries.keys()].map(owner => this.close({ owner })))
    const failed = results.filter(result => result.status === 'rejected')
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'Failed to stop temporary chats')
  }

  async fetch(request) {
    try {
      const body = await request.text()
      if (body.length > 16_384) throw new SideChatError('Temporary-chat request is too large', 413)
      let input
      try { input = JSON.parse(body) } catch { throw new SideChatError('Invalid temporary-chat request') }
      if (!input || typeof input !== 'object') throw new SideChatError('Invalid temporary-chat request')
      let result
      switch (input.action) {
        case 'open': result = await this.open(input); break
        case 'heartbeat': result = this.heartbeat(input); break
        case 'title': result = await this.title(input); break
        case 'close': result = await this.close(input); break
        default: throw new SideChatError('Unknown temporary-chat action')
      }
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof SideChatError ? error.message : 'Temporary chat failed' }, {
        status: error instanceof SideChatError ? error.status : 500, headers: { 'Cache-Control': 'no-store' },
      })
    }
  }
}
