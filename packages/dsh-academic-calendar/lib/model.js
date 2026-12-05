// Academic calendar data and date semantics. No host or institution dependencies.
const DAY_MS = 24 * 60 * 60 * 1000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidDate(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value + 'T00:00:00Z'))
    && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value
}

function dayIndex(date) {
  return Math.floor(Date.parse(date + 'T00:00:00Z') / DAY_MS)
}

function shiftDay(date, days) {
  return new Date(dayIndex(date) * DAY_MS + days * DAY_MS).toISOString().slice(0, 10)
}

function weekdayUtc(date) {
  return new Date(Date.parse(date + 'T00:00:00Z')).getUTCDay()
}

function requireDate(value, what) {
  if (!isValidDate(value)) {
    throw new Error(`校历数据 ${what} 不是合法日期：${value}`)
  }
}

/** Week `n` of a term: seven days from `firstDay`, the last week cut at `lastDay`. */
export function weekOf(term, date) {
  if (!term.weekCount) return undefined
  const offset = dayIndex(date) - dayIndex(term.firstDay)
  if (offset < 0) return undefined
  const week = Math.floor(offset / 7) + 1
  if (week > term.weekCount || dayIndex(date) > dayIndex(term.lastDay)) return undefined
  return week
}

/**
 * Inspect an academic calendar dataset and collect all schema errors and
 * maintainer warnings without throwing. Keeps zero external dependencies so
 * desktop shell builds can copy this module standalone.
 */
export function inspectDataset(dataset) {
  const errors = []
  const warnings = []
  const fail = (path, code, message, hint) => {
    errors.push({ path, code, message, ...(hint ? { hint } : {}) })
  }
  const warn = (path, code, message) => {
    warnings.push({ path, code, message })
  }

  if (!isPlainObject(dataset)) {
    fail('$', 'invalid_root', '校历数据必须是 JSON 对象')
    return { ok: false, errors, warnings }
  }
  if (dataset.schemaVersion !== 2) {
    fail('schemaVersion', 'invalid_schema_version', '校历数据 schemaVersion 必须为 2', '请使用 schemaVersion: 2。')
  }
  if (typeof dataset.academicYear !== 'string' || !dataset.academicYear.trim()) {
    fail('academicYear', 'missing_academic_year', '校历数据缺少学年标识', '例如 "2026-2027"。')
  }
  if (dataset.institution !== undefined && (typeof dataset.institution !== 'string' || !dataset.institution.trim())) {
    fail('institution', 'invalid_institution', '校历 institution 必须是非空文本')
  }
  if (dataset.revision !== undefined && (!Number.isSafeInteger(dataset.revision) || dataset.revision < 1)) {
    fail('revision', 'invalid_revision', '校历 revision 必须是正整数', '发布或修订校历时使用递增的正整数（如 1、2、3）。')
  }
  if (dataset.revision === undefined) {
    warn('revision', 'missing_revision', '建议设置正整数 revision，便于在线订阅识别更新并阻止旧版本回退。')
  }

  const termIds = new Set()
  const breakIds = new Set()
  const eventIds = new Set()
  // Terms and breaks tile the year and must not overlap each other; phases sit
  // inside their own term and are checked against their siblings only.
  const topLevel = []
  const checkTopLevel = (span, path, what) => {
    const firstValid = isValidDate(span.firstDay)
    const lastValid = isValidDate(span.lastDay)
    if (!firstValid) fail(`${path}.firstDay`, 'invalid_date', `校历数据 ${what}.firstDay 不是合法日期：${span.firstDay}`, '日期必须为 YYYY-MM-DD 格式的真实日历日期。')
    if (!lastValid) fail(`${path}.lastDay`, 'invalid_date', `校历数据 ${what}.lastDay 不是合法日期：${span.lastDay}`, '日期必须为 YYYY-MM-DD 格式的真实日历日期。')
    if (!firstValid || !lastValid) return false
    const first = dayIndex(span.firstDay)
    const last = dayIndex(span.lastDay)
    if (last < first) {
      fail(`${path}.lastDay`, 'inverted_range', `校历数据 ${what} 结束日期早于开始日期`)
      return false
    }
    for (const [owner, kind] of topLevel) {
      if (first <= owner.last && last >= owner.first) {
        fail(path, 'overlapping_top_level', `校历数据 ${what} 与 ${kind} 日期重叠`)
      }
    }
    topLevel.push([{ first, last }, what])
    return true
  }

  const termSummaries = []
  if (!Array.isArray(dataset.terms) || dataset.terms.length === 0) {
    fail('terms', 'missing_terms', '校历数据缺少学期', 'terms 必须至少包含一个学期对象。')
  } else {
    for (let i = 0; i < dataset.terms.length; i++) {
      const term = dataset.terms[i]
      const termPath = `terms[${i}]`
      if (!isPlainObject(term)) {
        fail(termPath, 'invalid_term', `校历学期 ${termPath} 必须是对象`)
        continue
      }
      const termLabel = typeof term.id === 'string' && term.id ? term.id : `#${i}`
      if (typeof term.id !== 'string' || !term.id) {
        fail(`${termPath}.id`, 'missing_term_id', '校历学期缺少 id')
      } else if (termIds.has(term.id)) {
        fail(`${termPath}.id`, 'duplicate_term_id', '校历学期 id 重复')
      } else {
        termIds.add(term.id)
      }
      if (typeof term.name !== 'string' || !term.name.trim()) {
        fail(`${termPath}.name`, 'missing_term_name', `校历学期 ${termLabel} 缺少名称`)
      }
      // The marker keeps the short summer term on its quiet band now that the
      // official grid numbers its weeks and weekCount no longer distinguishes it.
      if (term.shortTerm !== undefined && typeof term.shortTerm !== 'boolean') {
        fail(`${termPath}.shortTerm`, 'invalid_short_term', `校历学期 ${termLabel} 的 shortTerm 必须是布尔值`)
      }
      const rangeOk = checkTopLevel(term, termPath, `学期 ${termLabel}`)
      // Weeks derive from firstDay in seven-day steps, and the panel matches a
      // week label to the Monday its row starts on; firstDay is the Monday
      // anchor of Teaching Week 1, not a requirement to rewrite real opening dates.
      let firstDayIsMonday = false
      if (rangeOk) {
        const dow = weekdayUtc(term.firstDay)
        if (dow !== 1) {
          const offsetToMonday = dow === 0 ? -6 : 1 - dow
          const mondayBefore = shiftDay(term.firstDay, offsetToMonday)
          const mondayAfter = shiftDay(mondayBefore, 7)
          fail(
            `${termPath}.firstDay`,
            'first_day_not_monday',
            `校历学期 ${termLabel} 的 firstDay 必须是周一（当前为 ${term.firstDay}）`,
            `firstDay 表示第 1 教学周周一锚点，可设为 ${mondayBefore} 或 ${mondayAfter}；实际报到或正式开课日如非周一，请填在 actualFirstDay、对应阶段 firstDay 或 events 中，不要改写学校原始日期。`,
          )
        } else {
          firstDayIsMonday = true
        }
      }
      if (term.actualFirstDay !== undefined) {
        if (!isValidDate(term.actualFirstDay)) {
          fail(`${termPath}.actualFirstDay`, 'invalid_date', `校历数据 学期 ${termLabel}.actualFirstDay 不是合法日期：${term.actualFirstDay}`)
        } else if (rangeOk) {
          if (dayIndex(term.actualFirstDay) > dayIndex(term.lastDay)) {
            fail(`${termPath}.actualFirstDay`, 'actual_start_after_term_end', `校历学期 ${termLabel} 的 actualFirstDay (${term.actualFirstDay}) 晚于学期结束日期 (${term.lastDay})`)
          } else if (Math.abs(dayIndex(term.actualFirstDay) - dayIndex(term.firstDay)) > 14) {
            warn(`${termPath}.actualFirstDay`, 'actual_start_far_from_first_day', `学期 ${termLabel} 的 actualFirstDay (${term.actualFirstDay}) 与第 1 教学周周一 (${term.firstDay}) 相差超过 14 天，请核对日期。`)
          }
        }
      }
      let weekCountOk = false
      if (term.weekCount !== undefined) {
        if (!Number.isSafeInteger(term.weekCount) || term.weekCount < 1) {
          fail(`${termPath}.weekCount`, 'invalid_week_count', `校历学期 ${termLabel} 的 weekCount 必须是正整数`)
        } else if (rangeOk) {
          // A term's last week may be cut short by lastDay, so the count is the
          // covered span rounded up, never more and never less.
          const covered = (dayIndex(term.lastDay) - dayIndex(term.firstDay) + 1) / 7
          const expected = Math.ceil(covered - 1e-9)
          if (term.weekCount !== expected) {
            fail(
              `${termPath}.weekCount`,
              'week_count_mismatch',
              `校历学期 ${termLabel} 的 weekCount 与日期范围不符`,
              `按 ${term.firstDay} 至 ${term.lastDay} 计算应为 ${expected} 周（当前为 ${term.weekCount}）。`,
            )
          } else {
            weekCountOk = true
          }
        }
      }
      if (!Array.isArray(term.phases) || term.phases.length === 0) {
        fail(`${termPath}.phases`, 'missing_phases', `校历学期 ${termLabel} 缺少阶段`)
      } else {
        const phaseSpans = []
        const phaseWeekSpans = []
        const effectivePhaseSpans = []
        for (let j = 0; j < term.phases.length; j++) {
          const phase = term.phases[j]
          const phasePath = `${termPath}.phases[${j}]`
          if (!isPlainObject(phase)) {
            fail(phasePath, 'invalid_phase', `校历学期 ${termLabel} 的阶段 ${phasePath} 必须是对象`)
            continue
          }
          if (!['teaching', 'examination'].includes(phase.kind)) {
            fail(
              `${phasePath}.kind`,
              'invalid_phase_kind',
              `校历学期 ${termLabel} 含未知阶段类型 ${phase.kind}`,
              '阶段类型仅支持 teaching（教学/实践/小学期等）或 examination（考试）；假期请放在 breaks，报到/典礼/节假日等事项请放在 events。',
            )
          }
          if (typeof phase.name !== 'string' || !phase.name.trim()) {
            fail(`${phasePath}.name`, 'missing_phase_name', `校历学期 ${termLabel} 阶段 ${phase.kind ?? j} 缺少名称`)
          }
          const phaseFirstValid = isValidDate(phase.firstDay)
          const phaseLastValid = isValidDate(phase.lastDay)
          if (!phaseFirstValid) fail(`${phasePath}.firstDay`, 'invalid_date', `校历数据 学期 ${termLabel} 阶段 ${phase.kind}.firstDay 不是合法日期：${phase.firstDay}`)
          if (!phaseLastValid) fail(`${phasePath}.lastDay`, 'invalid_date', `校历数据 学期 ${termLabel} 阶段 ${phase.kind}.lastDay 不是合法日期：${phase.lastDay}`)
          if (phaseFirstValid && phaseLastValid) {
            if (phase.lastDay < phase.firstDay) {
              fail(`${phasePath}.lastDay`, 'inverted_phase_range', '校历阶段结束日期早于开始日期')
            } else {
              const pFirst = dayIndex(phase.firstDay)
              const pLast = dayIndex(phase.lastDay)
              let rawOverlap = false
              let weekOverlap = false
              let weeksValid = phase.weeks === undefined
              if (rangeOk && (pFirst < dayIndex(term.firstDay) || pLast > dayIndex(term.lastDay))) {
                fail(phasePath, 'phase_out_of_term', `校历学期 ${termLabel} 阶段 ${phase.kind} 超出学期范围`)
              }
              for (const [owner] of phaseSpans) {
                if (pFirst <= owner.last && pLast >= owner.first) {
                  rawOverlap = true
                  fail(phasePath, 'overlapping_phase', `校历学期 ${termLabel} 的阶段 ${phase.kind} 与其他阶段重叠`)
                }
              }
              phaseSpans.push([{ first: pFirst, last: pLast }])
              if (phase.weeks !== undefined) {
                if (!Array.isArray(phase.weeks) || phase.weeks.length !== 2 || phase.weeks.some(value => !Number.isSafeInteger(value) || value < 1)) {
                  fail(`${phasePath}.weeks`, 'invalid_phase_weeks', `校历学期 ${termLabel} 阶段 ${phase.kind} 的 weeks 必须是 [起, 止] 周号`)
                } else if (!term.weekCount || phase.weeks[1] > term.weekCount) {
                  fail(`${phasePath}.weeks`, 'phase_weeks_exceed_term', `校历学期 ${termLabel} 阶段 ${phase.kind} 的周号超出 weekCount`)
                } else if (phase.weeks[1] < phase.weeks[0]) {
                  fail(`${phasePath}.weeks`, 'inverted_phase_weeks', `校历学期 ${termLabel} 阶段 ${phase.kind} 的周号区间颠倒`)
                } else if (rangeOk && firstDayIsMonday && weekCountOk) {
                  weeksValid = true
                  for (const [startW, endW] of phaseWeekSpans) {
                    if (phase.weeks[0] <= endW && phase.weeks[1] >= startW) {
                      weekOverlap = true
                      fail(
                        `${phasePath}.weeks`,
                        'overlapping_phase_weeks',
                        `校历学期 ${termLabel} 的阶段 ${phase.kind} 与其他阶段周号重叠`,
                        '若同一教学周内存在前后两个阶段，请省略对应阶段的 weeks 字段，直接以 firstDay/lastDay 表达。',
                      )
                    }
                  }
                  phaseWeekSpans.push([phase.weeks[0], phase.weeks[1]])
                  // A numbered phase may begin on any day inside its opening
                  // week (e.g. Wednesday classes after Mon-Tue registration)
                  // and end on any day inside its closing week (e.g. Friday
                  // exams), preserving official dates without falsification.
                  const naturalStart = dayIndex(term.firstDay) + (phase.weeks[0] - 1) * 7
                  if (pFirst < naturalStart || pFirst > naturalStart + 6) {
                    const expectedMonday = shiftDay(term.firstDay, (phase.weeks[0] - 1) * 7)
                    const expectedSunday = shiftDay(expectedMonday, 6)
                    fail(
                      `${phasePath}.firstDay`,
                      'phase_start_week_mismatch',
                      `校历学期 ${termLabel} 阶段 ${phase.kind} 的起始日期与周号不符`,
                      `第 ${phase.weeks[0]} 周日期范围为 ${expectedMonday} 至 ${expectedSunday}，阶段 firstDay (${phase.firstDay}) 须落在该周内。`,
                    )
                  }
                  const naturalEnd = dayIndex(term.firstDay) + phase.weeks[1] * 7 - 1
                  if (pLast < naturalEnd - 6) {
                    fail(`${phasePath}.lastDay`, 'phase_end_before_last_week', '校历阶段结束日期未到最后一周')
                  } else if (pLast > naturalEnd) {
                    fail(`${phasePath}.lastDay`, 'phase_end_exceeds_weeks', `校历学期 ${termLabel} 阶段 ${phase.kind} 的结束日期超出周号范围`)
                  }
                }
              }
              if (rangeOk && firstDayIsMonday && (!phase.weeks || (weekCountOk && weeksValid))) {
                const effective = phaseRange(term, phase)
                const effFirst = dayIndex(effective.firstDay)
                const effLast = dayIndex(effective.lastDay)
                if (!rawOverlap && !weekOverlap) {
                  for (const owner of effectivePhaseSpans) {
                    if (effFirst <= owner.last && effLast >= owner.first) {
                      fail(
                        phasePath,
                        'overlapping_phase_effective_range',
                        `校历学期 ${termLabel} 的阶段 ${phase.kind} 有效区间（${effective.firstDay} 至 ${effective.lastDay}）与其他阶段重叠`,
                        '带 weeks 的阶段在按周查询时会覆盖末周周末；若需在同一教学周内拆分前后阶段，请省略前阶段的 weeks 字段或调整日期使其不重叠。',
                      )
                    }
                  }
                }
                effectivePhaseSpans.push({ first: effFirst, last: effLast })
              }
            }
          }
          if (typeof dataset.academicYear === 'string' && typeof term.name === 'string' && typeof phase.name === 'string') {
            const label = phase.kind === 'examination' ? `${term.name} · ${phase.name}` : term.name
            const rendered = `${dataset.academicYear} ${label}`
            if (rendered.length > 32) {
              warn(phasePath, 'span_label_truncated', `阶段展示文案「${rendered}」超过 32 字符，在日历区间条中会被截断。`)
            }
          }
        }
      }
      termSummaries.push({
        id: term.id,
        name: term.name,
        firstDay: term.firstDay,
        lastDay: term.lastDay,
        ...(term.actualFirstDay ? { actualFirstDay: term.actualFirstDay } : {}),
        ...(term.weekCount !== undefined ? { weekCount: term.weekCount } : {}),
        shortTerm: term.shortTerm === true,
        phaseCount: Array.isArray(term.phases) ? term.phases.length : 0,
      })
    }
  }

  if (dataset.breaks !== undefined && !Array.isArray(dataset.breaks)) {
    fail('breaks', 'invalid_breaks', '校历 breaks 必须是数组')
  } else {
    for (let i = 0; i < (dataset.breaks ?? []).length; i++) {
      const rest = dataset.breaks[i]
      const breakPath = `breaks[${i}]`
      if (!isPlainObject(rest)) {
        fail(breakPath, 'invalid_break', `校历假期 ${breakPath} 必须是对象`)
        continue
      }
      if (typeof rest.id !== 'string' || !rest.id || typeof rest.name !== 'string' || !rest.name) {
        fail(breakPath, 'missing_break_identity', '校历假期缺少 id 或名称')
      } else if (breakIds.has(rest.id)) {
        fail(`${breakPath}.id`, 'duplicate_break_id', `校历假期 id 重复：${rest.id}`)
      } else {
        breakIds.add(rest.id)
      }
      checkTopLevel(rest, breakPath, `假期 ${rest.id ?? `#${i}`}`)
    }
  }

  if (dataset.events !== undefined && !Array.isArray(dataset.events)) {
    fail('events', 'invalid_events', '校历 events 必须是数组')
  } else {
    for (let i = 0; i < (dataset.events ?? []).length; i++) {
      const event = dataset.events[i]
      const eventPath = `events[${i}]`
      if (!isPlainObject(event)) {
        fail(eventPath, 'invalid_event', `校历事项 ${eventPath} 必须是对象`)
        continue
      }
      const eventLabel = typeof event.uid === 'string' && event.uid ? event.uid : `#${i}`
      if (typeof event.uid !== 'string' || !event.uid || typeof event.title !== 'string' || !event.title) {
        fail(eventPath, 'missing_event_identity', '校历事项缺少 uid 或标题')
      } else if (eventIds.has(event.uid)) {
        fail(`${eventPath}.uid`, 'duplicate_event_uid', '校历事项 uid 重复')
      } else {
        eventIds.add(event.uid)
      }
      const dateValid = isValidDate(event.date)
      if (!dateValid) {
        fail(`${eventPath}.date`, 'invalid_date', `校历数据 事项 ${eventLabel}.date 不是合法日期：${event.date}`)
      }
      // `lastDay` widens a matter to a range, `note` carries the official wording
      // (停课、放假以学校通知为准) onto the calendar entry.
      if (event.lastDay !== undefined) {
        if (!isValidDate(event.lastDay)) {
          fail(`${eventPath}.lastDay`, 'invalid_date', `校历数据 事项 ${eventLabel}.lastDay 不是合法日期：${event.lastDay}`)
        } else if (dateValid && dayIndex(event.lastDay) < dayIndex(event.date)) {
          fail(`${eventPath}.lastDay`, 'inverted_event_range', `校历事项 ${eventLabel} 的 lastDay 早于 date`)
        }
      }
      if (event.note !== undefined && typeof event.note !== 'string') {
        fail(`${eventPath}.note`, 'invalid_event_note', `校历事项 ${eventLabel} 的 note 必须是文本`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      academicYear: dataset.academicYear,
      ...(dataset.institution ? { institution: dataset.institution } : {}),
      revision: dataset.revision ?? null,
      terms: termSummaries,
      breaks: Array.isArray(dataset.breaks) ? dataset.breaks.length : 0,
      events: Array.isArray(dataset.events) ? dataset.events.length : 0,
    },
  }
}

export function validateDataset(dataset) {
  const report = inspectDataset(dataset)
  if (!report.ok) throw new Error(report.errors[0].message)
  return dataset
}

/** What the official calendar says about one local date; unstated days are `unspecified`. */
export function describeDate(dataset, date) {
  requireDate(date, '查询日期')
  const answer = { date, academicYear: dataset.academicYear, status: 'unspecified' }
  for (const rest of dataset.breaks ?? []) {
    if (dayIndex(date) >= dayIndex(rest.firstDay) && dayIndex(date) <= dayIndex(rest.lastDay)) {
      return { ...answer, status: 'break', break: { id: rest.id, name: rest.name } }
    }
  }
  for (const term of dataset.terms) {
    if (dayIndex(date) < dayIndex(term.firstDay) || dayIndex(date) > dayIndex(term.lastDay)) continue
    const week = weekOf(term, date)
    const phase = term.phases.find(candidate => {
      const span = phaseRange(term, candidate)
      return date >= span.firstDay && date <= span.lastDay
    })
    return {
      ...answer,
      status: 'term',
      term: {
        id: term.id,
        name: term.name,
        ...(term.actualFirstDay ? { actualFirstDay: term.actualFirstDay } : {}),
      },
      ...(week === undefined ? {} : { week, weekParity: week % 2 === 1 ? '单周' : '双周' }),
      ...(phase ? { phase: { kind: phase.kind, name: phase.name } } : {}),
    }
  }
  return answer
}

// A numbered phase starts no earlier than its explicit firstDay (so mid-week
// openings such as Wednesday classes do not mislabel Mon-Tue registration days)
// and extends through the closing week's weekend capped by term.lastDay.
// Keep source dates intact for `includeOriginalSpan`; date queries and views share this rule.
export function phaseRange(term, phase) {
  if (!phase.weeks) return { firstDay: phase.firstDay, lastDay: phase.lastDay }
  const weekStart = shiftDay(term.firstDay, (phase.weeks[0] - 1) * 7)
  const weekEnd = [shiftDay(term.firstDay, phase.weeks[1] * 7 - 1), term.lastDay].sort()[0]
  return {
    firstDay: phase.firstDay && phase.firstDay > weekStart ? phase.firstDay : weekStart,
    lastDay: weekEnd,
  }
}

/**
 * The dataset as the public calendar's annotation contract reads it: week
 * labels for every numbered week overlapping the range, and one band per
 * phase or break. Ordinary teaching weeks carry no tone — the semester is the
 * background — while examinations highlight and breaks and the short summer
 * term sit quiet, so the coloured stretches are the ones a reader plans around.
 * Weeks the official calendar never numbered are not invented here; the short
 * summer term, which the grid numbers 1 to 4, gets its numbers like any term.
 */
export function annotationsForDataset(dataset, range = {}) {
  const from = typeof range.from === 'string' ? range.from : '0000-01-01'
  const to = typeof range.to === 'string' ? range.to : '9999-12-31'
  const overlaps = (firstDay, lastDay) => firstDay <= to && lastDay >= from
  const weeks = []
  const spans = []
  for (const term of dataset.terms) {
    for (const phase of term.phases) {
      // 日历界面显示公示日期；教学周查询保留按整周归类的语义。
      const span = range.includeOriginalSpan ? phase : phaseRange(term, phase)
      if (!overlaps(span.firstDay, span.lastDay)) continue
      const shortTerm = term.shortTerm === true
      const tone = phase.kind === 'examination' ? 'highlight' : shortTerm ? 'quiet' : 'neutral'
      // A teaching phase names the term it belongs to — that is the context a
      // reader cannot see otherwise. An examination band carries the term too:
      // the weeks it covers label themselves 考试周, so without the term in the
      // band an exam week loses the semester it belongs to. Breaks and the
      // short term speak for themselves and keep their own short names.
      const text = phase.kind === 'teaching' && !shortTerm
        ? term.name
        : phase.kind === 'examination'
          ? `${term.name} · ${phase.name}`
          : term.name
      spans.push({
        firstDay: span.firstDay < from ? from : span.firstDay,
        lastDay: span.lastDay > to ? to : span.lastDay,
        ...(range.includeOriginalSpan && span.firstDay < from ? { originalFirstDay: span.firstDay } : {}),
        ...(range.includeOriginalSpan && span.lastDay > to ? { originalLastDay: span.lastDay } : {}),
        text: `${dataset.academicYear} ${text}`.slice(0, 32),
        ...(tone === 'neutral' ? {} : { tone }),
      })
    }
    if (!term.weekCount) continue
    for (let week = 1; week <= term.weekCount; week++) {
      const firstDay = shiftDay(term.firstDay, (week - 1) * 7)
      const lastDay = week === term.weekCount ? term.lastDay : shiftDay(firstDay, 6)
      if (!overlaps(firstDay, lastDay)) continue
      const examination = term.phases.find(phase => phase.kind === 'examination' && phase.weeks && week >= phase.weeks[0] && week <= phase.weeks[1])
      weeks.push(examination
        ? { firstDay, text: `第 ${week} 周 · 考试周`, tone: 'highlight' }
        : { firstDay, text: `第 ${week} 周 · ${week % 2 === 1 ? '单周' : '双周'}` })
    }
  }
  for (const rest of dataset.breaks ?? []) {
    if (!overlaps(rest.firstDay, rest.lastDay)) continue
    spans.push({
      firstDay: rest.firstDay < from ? from : rest.firstDay,
      lastDay: rest.lastDay > to ? to : rest.lastDay,
      ...(range.includeOriginalSpan && rest.firstDay < from ? { originalFirstDay: rest.firstDay } : {}),
      ...(range.includeOriginalSpan && rest.lastDay > to ? { originalLastDay: rest.lastDay } : {}),
      text: rest.name,
      tone: 'quiet',
    })
  }
  return { weeks, spans }
}

/**
 * The dataset's whole-school matters as public-calendar events: date-only
 * starts make them all-day, a `lastDay` widens one to a range, and `note`
 * becomes the entry's description. Terms, weeks and phases stay annotations —
 * those are the background every day already knows — while a sports meet or a
 * registration day is a happening someone plans around, exactly what an entry
 * is for. Festival entries mark the day the calendar names, never an inferred
 * holiday span: 放假安排以学校通知为准.
 */
export function eventsForDataset(dataset) {
  return (dataset.events ?? []).map(event => ({
    uid: event.uid,
    title: event.title,
    start: event.date,
    ...(event.lastDay === undefined ? {} : { end: event.lastDay }),
    ...(event.note === undefined ? {} : { description: event.note }),
  }))
}
