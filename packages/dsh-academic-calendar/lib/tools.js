import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-academic-calendar-tools'
export const inject = ['tools', 'academicCalendar', 'permissionPresets']
const output = { schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.result }] }
const reply = value => ({ result: JSON.stringify(value) })

/** What an import replaces, so the user can tell it from what they asked for: [Chinese, English]. */
function importCard({ institution, account, data }) {
  let dataset
  try { dataset = JSON.parse(data) } catch { return [`导入 ${institution} 账号 ${account} 的课表，但课表数据无法解析`, `import the timetable of ${institution} account ${account}, whose data cannot be parsed`] }
  const courses = Array.isArray(dataset?.courses) ? dataset.courses.length : 0
  return courses
    ? [`导入 ${institution} 账号 ${account} ${dataset.term} 学期的课表（${courses} 门课），替换这个学期原有的课程安排；个人笔记和提醒保留`, `import the ${dataset.term} timetable of ${institution} account ${account} (${courses} courses), replacing that term's classes; personal notes and reminders stay`]
    : [`清空 ${institution} 账号 ${account} ${dataset?.term} 学期的课表`, `clear the ${dataset?.term} timetable of ${institution} account ${account}`]
}

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'academic_import_timetable') return next()
    if (!exec.agent) return { kind: 'deny', reason: '课表导入需要关联会话' }
    if (ctx.permissionPresets.current(exec.agent.session) === 'danger-full-access') return next()
    const [zh, en] = importCard(exec.arguments ?? {})
    // A policy after this one, such as the user's hook, that asks or refuses has its say, unmarked.
    const later = await next()
    if (later.kind !== 'allow') return later
    // reviewable: the user's own request may cover this step, so an approval reviewer may answer it from that request.
    return { kind: 'ask', reason: `允许智能体${zh}`, displayReason: { zh: `允许智能体${zh}`, en: `Allow the Agent to ${en}` }, reviewable: true }
  })
  ctx.tools.register(defineTool({ name: 'academic_calendar_query',
    description: 'Query a selected or specified academic calendar for dates, terms, teaching week numbers, odd/even weeks, examinations and breaks. Holidays do not rewrite courses. Maximum 366 days.',
    parameters: { id: { type: 'string', description: 'Calendar ID; omit to use the manually selected calendar.' }, from: { type: 'string', required: true, description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'Inclusive end; defaults to from.' } },
    output, execute: args => reply(ctx.academicCalendar.query(args)),
    presentCall: () => ({ card: 'generic', title: '校历查询', kind: 'read' }),
  }))
  ctx.tools.register(defineTool({ name: 'academic_courses', description: 'Read teaching classes and complete concrete meeting lists retained by the education plugin. Use calendar occurrence tools for personal notes and reminders.',
    parameters: { institution: { type: 'string' }, account: { type: 'string' }, term: { type: 'string' } },
    output, execute: args => reply(ctx.academicCalendar.courses(args)),
    presentCall: () => ({ card: 'generic', title: '课程查询', kind: 'read' }),
  }))
  ctx.tools.register(defineTool({ name: 'academic_import_timetable', description: 'Import a complete structured timetable. Parse the user-provided document into teaching classes with all concrete meetings, show it for confirmation, then import. Do not infer class reschedules from legal holidays or invent meeting IDs. An empty courses list explicitly clears this timetable.',
    parameters: { institution: { type: 'string', required: true }, account: { type: 'string', required: true }, data: { type: 'string', required: true, description: 'JSON: {schemaVersion:1,term,timeZone,courses:[{teachingClassCode,title,meetings:[{id?,start,end,teacher?,campus?,room?}]}]}; local start/end YYYY-MM-DDTHH:mm.' } },
    output, execute: async args => reply(await ctx.academicCalendar.importTimetable({ institution: args.institution, account: args.account, dataset: JSON.parse(args.data) })),
    presentCall: () => ({ card: 'generic', title: '导入课表', kind: 'write' }),
  }))
}
