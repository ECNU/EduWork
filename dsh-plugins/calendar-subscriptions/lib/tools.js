// Agent tools over the subscription service.
//
// These tools let a session manage remote calendar feeds: subscribe, adjust,
// refresh and unsubscribe. They call the same `calendarSubscriptions` service
// the panel will, so there is one source of truth and one set of failure
// semantics — a failed refresh keeps the previous events and surfaces as a
// reported status, never as a silent empty calendar. Who may change
// subscriptions is decided here, in one place, the way the calendar's own
// tools do it in `lib/tool-permission.js`.
import { defineTool } from '@deepseek-ai/dsh-tools'

/** The feed a call names by id, as the card names it. */
function feedOf(service, id, en) {
  const feed = service.feeds().find(entry => entry.id === id)
  if (!feed) return en ? `the subscription ${id}, which does not exist` : ` ${id}（没有这个订阅）`
  return en ? `“${feed.label}” (${feed.url})` : `“${feed.label}”（${feed.url}）`
}

/** For each tool that changes subscriptions, what its card says: [Chinese, English]. */
const CARDS = {
  calendar_subscribe: (_service, args) => [`订阅日历${args.label ? `“${args.label}”` : ''}：${args.url}`, `subscribe to the calendar ${args.label ? `“${args.label}” ` : ''}at ${args.url}`],
  calendar_update_subscription: (service, args) => {
    const zh = [args.label !== undefined && `名称改为“${args.label}”`, args.intervalHours !== undefined && `每 ${args.intervalHours} 小时刷新`, args.enabled === false && '暂停', args.enabled === true && '恢复'].filter(Boolean)
    const en = [args.label !== undefined && `rename it “${args.label}”`, args.intervalHours !== undefined && `refresh every ${args.intervalHours} hours`, args.enabled === false && 'pause it', args.enabled === true && 'resume it'].filter(Boolean)
    return [`调整日历订阅${feedOf(service, args.id)}：${zh.join('，') || '不改任何内容'}`, `adjust the subscription ${feedOf(service, args.id, true)}: ${en.join(', ') || 'nothing'}`]
  },
  calendar_unsubscribe: (service, args) => [`退订日历${feedOf(service, args.id)}，它的日程会从日历中移除`, `unsubscribe from ${feedOf(service, args.id, true)}, removing its entries from the calendar`],
  calendar_refresh_subscriptions: (service, args) => args.id === undefined
    ? ['刷新所有启用的日历订阅', 'refresh every enabled calendar subscription']
    : [`刷新日历订阅${feedOf(service, args.id)}`, `refresh the subscription ${feedOf(service, args.id, true)}`],
}

/**
 * Decide one subscription tool call: every change asks first unless the
 * session already runs with approvals disabled.
 */
async function decideSubscriptionPermission(ctx, exec, next) {
  if (!Object.hasOwn(CARDS, exec.name)) return next()
  if (!exec.agent) return { kind: 'deny', reason: '日历订阅变更需要关联智能体会话' }
  if (ctx.permissionPresets.current(exec.agent.session) === 'danger-full-access') return next()
  const [zh, en] = CARDS[exec.name](ctx.calendarSubscriptions, exec.arguments ?? {})
  // A policy after this one, such as the user's hook, that asks or refuses has its say, unmarked.
  const later = await next()
  if (later.kind !== 'allow') return later
  // reviewable: the user's own request may cover this step, so an approval reviewer may answer it from that request.
  return { kind: 'ask', reason: `允许智能体${zh}`, displayReason: { zh: `允许智能体${zh}`, en: `Allow the Agent to ${en}` }, reviewable: true }
}

const feedView = feed => ({
  id: feed.id,
  label: feed.label,
  url: feed.url,
  format: feed.format ?? 'ics',
  intervalHours: feed.intervalHours,
  enabled: feed.enabled,
  ...(feed.warnings ? { warnings: feed.warnings } : {}),
  ...(feed.state ? { state: feed.state } : {}),
  ...(feed.lastSuccessAt ? { lastSuccessAt: feed.lastSuccessAt } : {}),
  ...(feed.lastError ? { lastError: feed.lastError } : {}),
})

const feedLine = feed =>
  `${feed.id} 「${feed.label}」${feed.enabled ? '' : '（已停用）'} · 每 ${feed.intervalHours} 小时刷新 · 上次成功 ${feed.lastSuccessAt ?? '从未成功'}${feed.lastError ? ` · 最近错误：${feed.lastError}` : ''}${feed.warnings?.length ? ` · 格式提示：${feed.warnings.join('；')}` : ''}`

const feedSchemaTool = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    label: { type: 'string', required: true },
    url: { type: 'string', required: true },
    format: { type: 'string', required: true },
    intervalHours: { type: 'number', required: true },
    enabled: { type: 'boolean', required: true },
    warnings: { type: 'array', items: { type: 'string' } },
    state: { type: 'string' },
    lastSuccessAt: { type: 'string' },
    lastError: { type: 'string' },
  },
}

export const name = 'dsh-calendar-subscriptions-tools'
export const inject = ['tools', 'calendarSubscriptions', 'permissionPresets']

export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) => decideSubscriptionPermission(ctx, exec, next))

  ctx.tools.register(defineTool({
    name: 'calendar_subscriptions',
    description: "List this machine's calendar subscriptions: remote ICS feeds that refresh into the local calendar on a schedule. Reports each feed's label, refresh interval, enable state, last success time and last error.",
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { feeds: { type: 'array', required: true, items: feedSchemaTool } } },
      render: (_args, value) => [{ type: 'text', text: value.feeds.length ? value.feeds.map(feedLine).join('\n') : '当前没有任何日历订阅。' }],
    },
    execute() {
      return { feeds: ctx.calendarSubscriptions.feeds().map(feedView) }
    },
    presentCall: () => ({ card: 'generic', title: '日历 · 订阅列表', kind: 'read' }),
  }))

  ctx.tools.register(defineTool({
    name: 'calendar_subscribe',
    description: 'Subscribe to a remote calendar and fetch it once. ICS is built in; academic-calendar and academic-timetable are available when the education plugin is enabled. Existing feeds are updated without duplicates.',
    parameters: {
      url: { type: 'string', required: true, description: 'The feed address, `http(s)`.' },
      label: { type: 'string', description: 'Name shown in the calendar. Defaults to the feed host.' },
      intervalHours: { type: 'number', description: 'Refresh interval in hours, minimum 1. Defaults to 24.' },
      profileID: { type: 'string', description: 'Optional OIDC profile for a host-approved service URL. Credentials are never stored in subscriptions.' },
      format: { type: 'string', description: 'Registered format: ics (default), academic-calendar, or academic-timetable.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          feed: feedSchemaTool,
          applied: { type: 'number' },
          removed: { type: 'number' },
          skipped: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { uid: { type: 'string' }, reason: { type: 'string' } } } },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.error
          ? `已保存订阅「${value.feed.label}」，但首次拉取失败：${value.error}。旧数据（如有）保留，稍后会自动重试。`
          : `已订阅「${value.feed.label}」，本次写入 ${value.applied ?? 0} 条、移除 ${value.removed ?? 0} 条${value.skipped?.length ? `，${value.skipped.length} 条无法完整读取已跳过` : ''}。`,
      }],
    },
    async execute(args) {
      const { feed, refresh } = await ctx.calendarSubscriptions.addFeed(args)
      return {
        feed: feedView(feed),
        ...(refresh.error !== undefined ? { error: refresh.error }
          : { applied: refresh.applied ?? 0, ...(refresh.removed !== undefined ? { removed: refresh.removed } : {}), ...(refresh.skipped?.length ? { skipped: refresh.skipped } : {}) }),
      }
    },
    presentCall: args => ({ card: 'generic', title: '日历 · 添加订阅', kind: 'write', rawInput: args.url ?? '' }),
  }))

  ctx.tools.register(defineTool({
    name: 'calendar_update_subscription',
    description: "Adjust one subscription: rename it, change its refresh interval, or pause and resume it. A paused feed stops refreshing and its events are hidden until resumed; nothing is deleted.",
    parameters: {
      id: { type: 'string', required: true, description: 'Subscription id from `calendar_subscriptions`.' },
      label: { type: 'string' },
      intervalHours: { type: 'number', description: 'Refresh interval in hours, minimum 1.' },
      enabled: { type: 'boolean', description: '`false` pauses the feed, `true` resumes it.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { feed: { ...feedSchemaTool, required: true } } },
      render: (_args, value) => [{ type: 'text', text: `订阅「${value.feed.label}」已更新${value.feed.enabled ? '' : '（已停用，事件隐藏）'}。` }],
    },
    async execute(args) {
      const patch = {}
      for (const key of ['label', 'intervalHours', 'enabled']) if (args[key] !== undefined) patch[key] = args[key]
      return { feed: feedView(await ctx.calendarSubscriptions.updateFeed(args.id, patch)) }
    },
    presentCall: args => ({ card: 'generic', title: '日历 · 调整订阅', kind: 'write', rawInput: args.id ?? '' }),
  }))

  ctx.tools.register(defineTool({
    name: 'calendar_unsubscribe',
    description: 'Remove one subscription and clear the events it brought. Personal events, notes and reminders are untouched. Subscribing the same URL again restores the feed under the same id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Subscription id from `calendar_subscriptions`.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { removed: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: `已退订 ${value.removed}，其事件已从日历清除。` }],
    },
    async execute(args) {
      return await ctx.calendarSubscriptions.removeFeed(args.id)
    },
    presentCall: args => ({ card: 'generic', title: '日历 · 退订', kind: 'write', rawInput: args.id ?? '' }),
  }))

  ctx.tools.register(defineTool({
    name: 'calendar_refresh_subscriptions',
    description: 'Fetch subscribed feeds now instead of waiting for their schedule: one feed by id, or every enabled feed when no id is given. A feed that fails keeps its previous events and reports its error.',
    parameters: {
      id: { type: 'string', description: 'Refresh only this subscription; omit to refresh all enabled feeds.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          results: {
            type: 'array', required: true,
            items: {
              type: 'object', additionalProperties: false,
              properties: { id: { type: 'string', required: true }, applied: { type: 'number' }, error: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.results.map(result => result.error ? `${result.id} 刷新失败：${result.error}` : `${result.id} 已刷新（写入 ${result.applied ?? 0} 条）`).join('\n'),
      }],
    },
    async execute(args) {
      if (args.id !== undefined) {
        try {
          const report = await ctx.calendarSubscriptions.refresh(args.id)
          return { results: [{ id: args.id, applied: report.applied ?? 0 }] }
        } catch (error) {
          return { results: [{ id: args.id, error: String(error?.message ?? error) }] }
        }
      }
      const outcomes = await ctx.calendarSubscriptions.refreshAll()
      return { results: Object.entries(outcomes).map(([id, outcome]) => outcome.error !== undefined
        ? { id, error: outcome.error }
        : { id, applied: outcome.applied ?? 0 }) }
    },
    presentCall: args => ({ card: 'generic', title: '日历 · 刷新订阅', kind: 'write', rawInput: args.id ?? '全部' }),
  }))
}
