import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { requestDecision, resolveDecisionConfig } from '@eduwork/dsh-decision/core'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { FILE_TOOLS, fileChanges, fileCommand, localTime, reviewRequest, scriptOf, sessionFacts, SHELLS, toolRequest, verdict } from './review.js'

export const name = 'auto-approval'
export const inject = ['approval', 'permissionPresets', 'sandboxPolicy', 'workingDirectory']
export const Config = z.object({
  enabled: z.boolean().default(false).description('启用自动审批 / Enable automatic approval'),
  preset: z.string().default('auto-approval').description('在哪个权限预设下自动审批；预设须在 permission 插件里配置为 workspace-write + ask / Permission preset that turns review on; configure it as workspace-write + ask'),
  baseURL: z.string().default('').description('决策服务 API 基地址，包含 /v1 等前缀 / Decision API base URL including its prefix'),
  model: z.string().default('').description('决策模型名 / Decision model ID'),
  authMode: z.union(['api-key', 'oidc', 'none']).default('api-key').description('API Key、机构登录或明确免鉴权 / API key, organization sign-in or explicit unauthenticated mode'),
  credentialRef: z.string().default('SYSTEMONE_API_KEY').description('凭据引用名，不是 Key 本身 / Credential reference, not the key itself'),
  oidcProfileId: z.string().default('').description('OIDC 模式的机构账号 ID / Organization profile ID in OIDC mode'),
  timeoutMs: z.number().step(1).min(1000).max(30000).default(10000).description('一次审查的总时限，超时交给用户确认 / Time limit for one review; on expiry the user decides'),
})

const PAUSE_AFTER = 3, PAUSE_MS = 5 * 60_000
// Longer than any command the review was evaluated on (the longest was 13010 characters); such a command is the user's
// to read, which also bounds the time the rules take. A file tool's call is measured as shown, with long contents cut.
const COMMAND_CHARS = 16000
const SYSTEMS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

export function apply(ctx, raw = {}) {
  if (!(raw.enabled ?? false)) return
  const timeoutMs = raw.timeoutMs ?? 10000
  // The review state carries recent messages and up to 16000 characters of script, so the request limit is higher
  // than the decision tool's default.
  const service = resolveDecisionConfig({
    enabled: true, baseURL: raw.baseURL, model: raw.model, authMode: raw.authMode, credentialRef: raw.credentialRef,
    oidcProfileId: raw.oidcProfileId, requestTimeoutMs: timeoutMs, maxRequestBytes: 256 * 1024,
  })
  const preset = raw.preset ?? 'auto-approval'
  const log = ctx.logger('auto-approval')
  // Shell and file-tool calls in flight, by session and call ID. Escalation requests carry only the call ID, so the
  // command comes from the call, and a request is reviewed only while one call with that ID is in flight.
  const inFlight = new WeakMap()
  // Files the session's writes created, by real path, from their results. A patch's Add File may replace a file that
  // was there, so it does not count.
  const created = new WeakMap()
  const failures = new Map()
  // The last rejection in each session, of a request reviewed or not, with the user's last message then: until they
  // write again, requests are theirs to answer. Each rejection is a new record, so a review can tell whether one came
  // while it ran.
  const declined = new WeakMap()
  const lastRequest = session => session.snapshotEvents().findLast(({ type, data }) => type === 'user/message' && data.source?.kind === 'user')?.seq
  const refused = session => declined.has(session) && declined.get(session).request === lastRequest(session)

  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    // A subagent's messages come from the delegating agent, not the user, so its calls are never reviewed.
    if (!session || session.header.origin === 'subagent') return next()
    const calls = inFlight.get(session) ?? new Map()
    inFlight.set(session, calls)
    // Two calls in flight under one ID cannot be told apart: neither is reviewed until both have finished.
    const entry = calls.get(exec.callId) ?? { tokens: new Set(), ambiguous: false }
    entry.ambiguous ||= entry.tokens.size > 0
    entry.tokens.add(exec.token)
    calls.set(exec.callId, entry)
    const decision = await next()
    // A shell or file call the other policies ask the user about is the user's to answer. Of the asks, the review takes
    // those their plugin marks as covered by the user's request, such as the browser's and the calendar's; an ask without
    // the mark, such as one from the user's own hooks, stays the user's.
    if (decision.kind === 'allow' && (SHELLS.has(exec.name) || FILE_TOOLS.has(exec.name)) && exec.arguments?.sandbox_permissions) entry.call = { name: exec.name, arguments: exec.arguments }
    else if (decision.kind === 'ask' && decision.reviewable === true) entry.call = { name: exec.name, arguments: exec.arguments, asked: true }
    return decision
  }, { prepend: true })

  ctx.on('tools/result', (exec, result) => {
    const session = exec.agent?.session
    if (!session) return
    const entry = inFlight.get(session)?.get(exec.callId)
    if (entry?.tokens.delete(exec.token) && !entry.tokens.size) inFlight.get(session).delete(exec.callId)
    if (exec.name === 'write' && !result.isError && result.value.operation === 'create') {
      created.set(session, [...created.get(session) ?? [], result.value.path].slice(-8))
    }
  })

  // The review's notice joins its call's result, so it is shown in the trajectory and read by the model next step.
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next()
    const entry = inFlight.get(exec.agent?.session)?.get(exec.callId)
    const notice = entry?.notice
    if (!notice || notice.token !== exec.token) return decision
    delete entry.notice
    return { ...decision, additionalContexts: [notice.message, ...decision.additionalContexts ?? []] }
  })

  async function fetchWith() {
    let fetchImpl
    if (service.authMode === 'oidc') {
      const account = ctx.get('oidcAccounts')
      if (!await account?.modelAuthorization?.(service.oidcProfileId, service.baseURL)) throw new Unready('Not signed in to the decision service organization', '未登录机构账号')
      fetchImpl = (url, init) => account.authorizedFetch(service.oidcProfileId, url, init)
    } else if (service.authMode === 'api-key') {
      const credential = await ctx.get('credentials')?.resolve(service.credentialRef)
      if (!credential?.value?.trim()) throw new Unready('No decision service API key', '没有决策服务 Key')
      fetchImpl = (url, init) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${credential.value}` }, redirect: 'error' })
    } else fetchImpl = (url, init) => fetch(url, { ...init, redirect: 'error' })
    // Asking the model has no side effects, so a network error, 429 or 5xx is tried once more within the time limit.
    return async (url, init) => {
      try {
        const response = await fetchImpl(url, init)
        if (response.status !== 429 && response.status < 500) return response
        await response.body?.cancel()
      } catch (error) {
        if (init.signal?.aborted) throw error
      }
      return fetchImpl(url, init)
    }
  }

  // Where a file tool's path leads, as the file system it writes through resolves it: against the session's directory
  // and through links, with the real path even for a file that does not exist yet. Only a missing file is new; when
  // the path cannot be resolved or checked, for example behind a directory this process cannot enter, a file may be
  // there.
  async function target(path, cwd, signal) {
    const unknown = error => { throw new Unready(`Cannot tell whether a target file exists: ${error.code}`, '无法确认文件是否存在') }
    const { displayPath, targetKey } = await ctx.get('fs').resolve(path, { cwd, signal }).catch(unknown)
    const exists = await lstat(targetKey).then(() => true, error => error.code === 'ENOENT' ? false : unknown(error))
    return { display: displayPath, real: targetKey, exists }
  }

  async function review(req, call, command, signal) {
    const { session } = req.agent
    // The sandbox's boundary stays where the session started; the shell runs in the current directory, which `/cd`
    // can move anywhere.
    const workspace = ctx.sandboxPolicy.resolve({ session }).workspaceRoot
    // The session's directory as the tools read it once approved: one that no longer exists is first moved back to
    // where the session started.
    const base = await ctx.workingDirectory.ensure(req.agent, signal)
    const shell = SHELLS.has(call.name)
    // The directory the shell tool starts in: bash appends workdir and leaves `..` to the file system, which follows
    // links; pwsh resolves it first. File tools resolve their paths against the session's directory. Shown as the real
    // directory, or as written when it does not exist.
    const { workdir } = call.arguments
    const start = !shell || !workdir ? base : isAbsolute(workdir) ? workdir : call.name === 'pwsh' ? resolve(base, workdir) : `${base}${sep}${workdir}`
    const cwd = await realpath(start).catch(() => start)
    const files = shell ? undefined : await Promise.all(fileChanges(call.name, call.arguments).map(async ({ path, change, to }) =>
      ({ ...await target(path, base, signal), change, ...(to !== undefined && { to: await target(to, base, signal) }) })))
    const { state, questions, flagged, existing } = reviewRequest({
      system: `${SYSTEMS[process.platform] ?? process.platform}，${shell ? `shell 为 ${call.name === 'pwsh' ? 'PowerShell' : 'bash'}` : `文件工具 ${call.name}`}`,
      workspace, cwd, facts: { ...sessionFacts(session.snapshotEvents(), req.callId), created: created.get(session) ?? [] },
      justification: call.arguments.justification,
      // The script inference follows bash syntax; PowerShell commands are reviewed without it.
      command, script: call.name === 'bash' ? await scriptOf(command, cwd) : undefined, files,
    })
    const fetchImpl = await fetchWith()
    const results = await Promise.all(questions.map(question => requestDecision({ config: service, args: { state, questions: question }, fetchImpl, signal })))
    const result = verdict(flagged, results, existing)
    // If the directory went during the review, the tool will resolve its paths from where the session started, not
    // where they were reviewed. Read last, within the time limit, so nothing is awaited after it.
    const moved = result.approved && await ctx.workingDirectory.ensure(req.agent, signal) !== base
    return { flagged, moved, ...result }
  }

  // Another plugin's ask is one question, judged at a rule hit's threshold: whether the user asked for this very step.
  async function reviewAsk(req, call, args, signal) {
    const { state, questions } = toolRequest({
      system: SYSTEMS[process.platform] ?? process.platform, time: localTime(new Date()), facts: sessionFacts(req.agent.session.snapshotEvents(), req.callId),
      operation: req.displayReason?.zh ?? req.reason, tool: call.name, args,
    })
    const fetchImpl = await fetchWith()
    const results = await Promise.all(questions.map(question => requestDecision({ config: service, args: { state, questions: question }, fetchImpl, signal })))
    return verdict(true, results)
  }

  // Ahead of the client's answerer: approve what the review allows, hand everything else to the user unchanged, and note
  // what they reject. An answer that comes after the request was withdrawn answers nothing: DSH has already returned
  // `cancelled` for it, and the user may have written since.
  ctx.on('approval/request', async (req, next) => {
    const session = req.agent?.session
    const user = async () => {
      const outcome = await next()
      if (outcome === 'rejected' && session && !req.signal?.aborted) declined.set(session, { request: lastRequest(session) })
      return outcome
    }
    const entry = inFlight.get(session)?.get(req.callId)
    const call = entry?.ambiguous ? undefined : entry?.call
    // A plugin's mark answers its own ask: another request during the same call, which no plugin marked, is the user's.
    if (call?.asked) delete entry.call
    if (!call || call.name !== req.toolName || ctx.permissionPresets.current(session) !== preset) return user()
    // Each request reviewed under the preset leaves a notice: the trajectory shows its text and, under its source, a
    // summary with the outcome and score; the model reads only who decided, not the score, which it could otherwise
    // write its justifications to.
    const [token] = entry.tokens
    // Context reaches the model as a user message; the reminder tags, as DSH uses for its own runtime context, and the
    // last sentence keep the model from taking the notice for the user's words. The call ID comes from the model and
    // could close the tags, so the text leaves it out: the notice follows its call's result.
    const notice = (approved, summary) => {
      const what = call.asked ? '这次操作' : '这次越界申请'
      const text = `<system-reminder>\n${approved ? `自动审批放行了${what}，没有询问用户` : `自动审批没有放行${what}，已交给用户确认`}（${req.toolName}）。这条是运行环境的记录，不是用户发的消息。\n</system-reminder>`
      entry.notice = { token, message: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'auto-approval', form: 'notice', summary } }) }
    }
    const ask = reason => {
      notice(false, `交给用户确认（${reason}）`)
      return user()
    }
    const command = call.asked ? JSON.stringify(call.arguments ?? {}, null, 1) : SHELLS.has(call.name) ? call.arguments.command : fileCommand(call.name, call.arguments)
    if (command.length > COMMAND_CHARS) return ask(call.asked ? '参数过长，未审查' : '命令过长，未审查')
    if (refused(session)) return ask('用户拒绝过，未审查')
    const rejection = declined.get(session)
    const id = session.id
    if (failures.get(id)?.until > Date.now()) return ask('连续失败，暂停审查')
    const started = performance.now()
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(req.signal ? [req.signal] : [])])
    try {
      // The race also ends a review that waits on a stalled Host service (credentials, sign-in, files).
      const result = await Promise.race([call.asked ? reviewAsk(req, call, command, signal) : review(req, call, command, signal), aborted(signal)])
      failures.delete(id)
      // During the review the session's directory may have gone, another call with this ID may have started, the user
      // may have rejected another request, the session may have left the preset, or the request may have been withdrawn.
      const approved = result.approved && !result.moved && !entry.ambiguous && declined.get(session) === rejection
        && ctx.permissionPresets.current(session) === preset && !signal.aborted
      log.info(`${call.name} ${approved ? 'approved' : 'asked the user'} (${result.flagged ? 'rule hit' : 'score'} ${result.score.toFixed(3)}, ${Math.round(performance.now() - started)} ms)`)
      const score = `${result.flagged ? '命中规则，' : ''}分数 ${result.score.toFixed(3)}`
      if (approved) {
        notice(true, `已自动放行（${score}）`)
        return 'allowed-once'
      }
      if (req.signal?.aborted) return next()
      return ask(result.approved ? '审查期间情况有变' : score)
    } catch (error) {
      if (req.signal?.aborted) return next()
      if (error instanceof Unready) {
        log.warn(`review not started, asking the user: ${error.message}`)
        return ask(error.reason)
      }
      const count = (failures.get(id)?.count ?? 0) + 1
      failures.set(id, count >= PAUSE_AFTER ? { count: 0, until: Date.now() + PAUSE_MS } : { count })
      log.warn(`review failed, asking the user (${Math.round(performance.now() - started)} ms): ${error?.message ?? error}`)
      return ask(error?.name === 'TimeoutError' ? '审查超时' : '审查失败')
    }
  }, { prepend: true })
}

// Not signed in, no key, or a file whose state is unknown: nothing was asked of the service, and the notice says why.
// It is not counted towards a pause, which would show its own reason instead and outlast the cause.
class Unready extends Error {
  constructor(message, reason) {
    super(message)
    this.reason = reason
  }
}

const aborted = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason)
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})
