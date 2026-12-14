// Who may change the calendar through an agent tool.
//
// Reading a range is ordinary work. Writing is not: the records live only on this
// machine and a wrong write is the user's own calendar, so every tool that writes
// asks first unless the session already runs with approvals disabled. The same
// decision is made for the whole group of tools in one place, so a new write tool
// cannot forget to opt in.

// The card says which entry a write reaches and what it does to it, so the user,
// or the decision model reviewing for them, can tell it from the request.

const time = value => String(value ?? '').replace(/^(\d{4}-\d\d-\d\d)T/u, '$1 ')
const cut = value => (value.length > 60 ? `${value.slice(0, 60)}…` : value)

/** When an entry happens, its place and whether it repeats. */
function about(event, en) {
  const start = time(event.start), end = time(event.end)
  const when = !end || end === start ? start : end.slice(0, 10) === start.slice(0, 10) && start.length > 10 ? `${start}–${end.slice(11)}` : `${start} – ${end}`
  const repeats = event.recurrence || (event.repeat && event.repeat !== 'none')
  return [when, event.location, repeats && (en ? 'repeating' : '重复日程')].filter(Boolean).join(en ? ', ' : '，')
}

const named = (event, en) => en ? `“${event.title}” (${about(event, true)})` : `“${event.title}”（${about(event)}）`

/** The stored entry a call names by uid and layer. */
function entry(calendar, args, en) {
  const event = calendar.getEvent({ uid: args.uid, source: args.source })
  if (event) return named(event, en)
  return en ? `the entry with uid ${args.uid}, which is not in the calendar` : ` uid 为 ${args.uid}（日历里没有这条）`
}

const FIELDS = { title: ['标题', 'title'], start: ['开始', 'start'], end: ['结束', 'end'], location: ['地点', 'place'], description: ['说明', 'description'] }
const field = (key, value) => ['start', 'end'].includes(key) ? time(value) : cut(String(value))
const REPEATS = { none: ['不再重复', 'stop repeating'], daily: ['改为每天重复', 'repeat daily'], weekly: ['改为每周重复', 'repeat weekly'] }

/**
 * What an update or a move changes, as the patch the tool builds: an update clears a field given as empty and counts
 * weekdays only for a custom repetition; a move leaves empty fields out.
 */
function changes(args, en, move = false) {
  const keys = Object.keys(FIELDS).filter(key => args[key] !== undefined && !(move && (args[key] === '' || key === 'description')))
  const parts = keys.map(key => {
    const [zh, english] = FIELDS[key], value = args[key] === '' ? '' : field(key, args[key])
    return en ? (value ? `${english} to ${value}` : `clear the ${english}`) : (value ? `${zh}改为 ${value}` : `清空${zh}`)
  })
  if (move) return parts.join(en ? ', ' : '，')
  // A new repetition replaces the old one whole, so without until it has no last date.
  const until = args.until ? (en ? ` until ${args.until}` : `，到 ${args.until} 为止`) : en ? ', with no last date' : '，不设截止日期'
  if (args.repeat === 'custom') {
    const days = Array.isArray(args.weekdays) ? args.weekdays.join(' ') : ''
    parts.push(en ? `repeat weekly on ${days}${until}` : `改为每周 ${days} 重复${until}`)
  } else if (args.repeat !== undefined) {
    const [zh, english] = Object.hasOwn(REPEATS, args.repeat) ? REPEATS[args.repeat] : [`重复改为 ${args.repeat}`, `repeat ${args.repeat}`]
    parts.push(en ? `${english}${args.repeat === 'none' ? '' : until}` : `${zh}${args.repeat === 'none' ? '' : until}`)
  } else if (args.until !== undefined) parts.push(args.until ? (en ? `last date to ${args.until}` : `重复截止改为 ${args.until}`) : (en ? 'repeat without a last date' : '取消重复截止日期'))
  return parts.join(en ? ', ' : '，')
}

const once = (args, en) => args.originalStart === undefined ? '' : en ? ` on ${time(args.originalStart).slice(0, 10)}` : `在 ${time(args.originalStart).slice(0, 10)} 那一次`
const OCCURRENCE = { move: ['改期', 'move'], reset: ['恢复为原来的安排', 'reset to the series'], cancel: ['取消', 'cancel'], restore: ['恢复', 'restore'] }

/** Removing a note: one date's own note gives way to the whole entry's again. */
const clearNote = (calendar, args) => args.originalStart === undefined
  ? [`清空日程${entry(calendar, args)}的私人笔记`, `clear the private note on ${entry(calendar, args, true)}`]
  : [`移除日程${entry(calendar, args)}${once(args)}单独的私人笔记，这一次改为沿用整条日程的笔记`, `remove the private note of ${entry(calendar, args, true)}${once(args, true)}, which then shows the whole entry's note`]

const PERSONAL = { note: ['笔记', 'note'], remark: ['备注', 'remark'], hidden: ['隐藏', 'hiding'], reminder: ['提醒', 'reminder'] }
/** One personal setting as a patch sets it. */
function setting(key, value, en) {
  const [zh, english] = PERSONAL[key]
  if (value?.off === true) return en ? `turn the ${english} off` : `关闭${zh}`
  if (key === 'hidden') return value ? (en ? 'hide it' : '隐藏') : (en ? 'show it' : '取消隐藏')
  if (key === 'reminder') return value?.kind === 'fixed' ? (en ? `remind at ${time(value.at)}` : `在 ${time(value.at)} 提醒`) : (en ? `remind ${value?.minutes} minutes before` : `提前 ${value?.minutes} 分钟提醒`)
  return en ? `${english} to ${cut(String(value?.text ?? ''))}` : `${zh}改为 ${cut(String(value?.text ?? ''))}`
}
function settings(args, en) {
  const patch = args.patch && typeof args.patch === 'object' ? args.patch : {}
  const set = Object.keys(PERSONAL).filter(key => patch[key] !== undefined).map(key => setting(key, patch[key], en))
  const cleared = (Array.isArray(args.clear) ? args.clear : []).filter(key => Object.hasOwn(PERSONAL, key)).map(key => PERSONAL[key][en ? 1 : 0])
  if (cleared.length) set.push(args.originalStart === undefined ? (en ? `clear the ${cleared.join(', ')}` : `清除${cleared.join('、')}`) : (en ? `use the whole entry's ${cleared.join(', ')}` : `${cleared.join('、')}改为沿用整条日程的`))
  return set.join(en ? ', ' : '，') || (en ? 'nothing' : '不改任何内容')
}

/** For each tool that changes stored records, what its card says: [Chinese, English]. */
const CARDS = {
  calendar_create_event: (calendar, args) => [`在日历中新建日程${named(args)}`, `add ${named(args, true)} to the calendar`],
  calendar_update_event: (calendar, args) => [`修改日程${entry(calendar, args)}：${changes(args) || '不改任何内容'}`, `change ${entry(calendar, args, true)}: ${changes(args, true) || 'nothing'}`],
  calendar_delete_event: (calendar, args) => [`删除日程${entry(calendar, args)}`, `delete ${entry(calendar, args, true)}`],
  calendar_occurrence: (calendar, args) => {
    const [zh, en] = Object.hasOwn(OCCURRENCE, args.action) ? OCCURRENCE[args.action] : [`做 ${args.action}`, `apply ${args.action} to`]
    const moved = args.action === 'move' && changes(args, false, true)
    return [`把重复日程${entry(calendar, args)}在 ${args.date} 的那一次${zh}${moved ? `：${moved}` : ''}`, `${en} the ${args.date} date of ${entry(calendar, args, true)}${moved ? `: ${changes(args, true, true)}` : ''}`]
  },
  calendar_put_note: (calendar, args) => args.text === ''
    ? clearNote(calendar, args)
    : [`给日程${entry(calendar, args)}${once(args)}写私人笔记：${cut(String(args.text))}`, `write a private note on ${entry(calendar, args, true)}${once(args, true)}: ${cut(String(args.text))}`],
  calendar_remove_note: clearNote,
  calendar_personal_settings: (calendar, args) => [`修改日程${entry(calendar, args)}${once(args)}的个人设置：${settings(args)}`, `change the personal settings of ${entry(calendar, args, true)}${once(args, true)}: ${settings(args, true)}`],
  calendar_import_source: (calendar, args) => {
    const count = Array.isArray(args.events) ? args.events.length : 0
    return args.mode === 'replace'
      ? [`把日历来源 ${args.source} 完整替换为 ${count} 条日程，这个来源里不在其中的日程会被删除`, `replace the calendar source ${args.source} with ${count} entries, deleting the ones not among them`]
      : [`向日历来源 ${args.source} 写入 ${count} 条日程，不删除其他日程`, `write ${count} entries into the calendar source ${args.source}, deleting none`]
  },
}

/** Tools that change stored records. */
export const WRITE_TOOLS = new Set(Object.keys(CARDS))

/**
 * Decide one calendar tool call.
 * @param ctx - Plugin context, for the current permission preset and the calendar.
 * @param exec - The pending tool call.
 * @param next - Continues to the next decider.
 * @returns Nothing when the call proceeds, otherwise a decision.
 */
export async function decideCalendarPermission(ctx, exec, next) {
  if (!WRITE_TOOLS.has(exec.name)) return next()
  if (!exec.agent) return { kind: 'deny', reason: '日历写入需要关联智能体会话' }
  if (ctx.permissionPresets.current(exec.agent.session) === 'danger-full-access') return next()
  const [zh, en] = CARDS[exec.name](ctx.calendar, exec.arguments ?? {})
  // A policy after this one, such as the user's hook, that asks or refuses has its say, unmarked.
  const later = await next()
  if (later.kind !== 'allow') return later
  // reviewable: the user's own request may cover this step, so an approval reviewer may answer it from that request.
  return { kind: 'ask', reason: `允许智能体${zh}`, displayReason: { zh: `允许智能体${zh}`, en: `Allow the Agent to ${en}` }, reviewable: true }
}
