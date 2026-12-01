// Synthetic, institution-free example plugin proving EduWork's public extension
// seams (Issue #122). Uses only public Host services, events and client slots;
// contains zero real-school endpoints, credentials or core modifications.

export const name = 'example-university-extension'
export const inject = ['calendar']

export const EXAMPLE_PROVIDER = 'example-university'
export const EXAMPLE_PROFILE_ID = 'example-university'
export const EXAMPLE_SERVICE_URL = 'https://campus.example.edu/api/v1/timetable'

export const EXAMPLE_UNIVERSITY_CALENDAR = Object.freeze({
  schemaVersion: 2,
  academicYear: '2026-2027',
  revision: 1,
  terms: [
    {
      id: 'autumn',
      name: '秋季学期',
      firstDay: '2026-09-14',
      lastDay: '2027-01-17',
      weekCount: 18,
      phases: [
        { kind: 'teaching', name: '教学周', firstDay: '2026-09-14', lastDay: '2027-01-01', weeks: [1, 16] },
        { kind: 'examination', name: '考试周', firstDay: '2027-01-04', lastDay: '2027-01-15', weeks: [17, 18] },
      ],
    },
  ],
  breaks: [
    { id: 'winter', name: '寒假', firstDay: '2027-01-18', lastDay: '2027-02-20' },
  ],
  events: [
    { uid: 'campus-open-day', title: '示例大学开学典礼', date: '2026-09-14' },
  ],
})

export function exampleUniversityTimetable(account) {
  const isSecond = account === 'student-b'
  return {
    schemaVersion: 1,
    term: '2026-autumn',
    timeZone: 'Asia/Shanghai',
    courses: [
      {
        teachingClassCode: isSecond ? 'EX-PHYS-201.02' : 'EX-MATH-101.01',
        title: isSecond ? '大学物理实验' : '线性代数',
        meetings: [
          {
            id: isSecond ? 'ex-phys-w7' : 'ex-math-w7',
            start: isSecond ? '2026-10-27T14:00' : '2026-10-26T09:00',
            end: isSecond ? '2026-10-27T15:35' : '2026-10-26T10:35',
            teacher: isSecond ? '示例教师乙' : '示例教师甲',
            campus: '示例校区',
            room: isSecond ? '实验楼 204' : '教学楼 101',
          },
        ],
      },
    ],
  }
}

function timetableToSourceEvents(dataset) {
  const events = []
  for (const course of dataset.courses) {
    for (const meeting of course.meetings) {
      events.push({
        uid: meeting.id,
        title: course.title,
        start: meeting.start,
        end: meeting.end,
        location: `${meeting.campus} ${meeting.room}`.trim(),
        description: `${course.teachingClassCode} · ${meeting.teacher}`,
      })
    }
  }
  return events
}

/**
 * Host extension entry. Registers synthetic academic calendar and account-scoped
 * timetable exclusively through public services and cleans up every handle on dispose.
 */
export function apply(ctx, config = {}) {
  const profileID = config.profileID ?? EXAMPLE_PROFILE_ID
  const calendarId = config.calendarId ?? `${EXAMPLE_PROVIDER}-2026-2027`
  const calendarLabel = config.calendarLabel ?? '示例大学 2026-2027 校历'
  const dataset = config.calendarDataset ?? EXAMPLE_UNIVERSITY_CALENDAR
  const fetchTimetable = config.fetchTimetable ?? (account => exampleUniversityTimetable(account))

  let disposed = false
  let activeAccount = null
  let datasetHandle = null
  let fallbackSourceHandle = null
  let fallbackAnnotationHandle = null
  const timetableHandles = new Map()
  const pendingOperations = new Set()

  const track = promise => {
    pendingOperations.add(promise)
    promise.finally(() => pendingOperations.delete(promise))
    return promise
  }

  const academic = ctx.get?.('academicCalendar') ?? ctx.academicCalendar

  async function mountCalendar() {
    if (disposed) return
    if (academic && typeof academic.registerDataset === 'function') {
      datasetHandle = await academic.registerDataset({
        id: calendarId,
        label: calendarLabel,
        dataset,
        source: { provider: EXAMPLE_PROVIDER, account: 'public', feed: 'academic-calendar' },
      })
      if (disposed) {
        datasetHandle.dispose()
        datasetHandle = null
      }
      return
    }
    fallbackSourceHandle = ctx.calendar.registerSource({
      provider: EXAMPLE_PROVIDER,
      account: 'public',
      feed: 'academic-calendar',
      label: calendarLabel,
    })
    await fallbackSourceHandle.apply({
      complete: true,
      revision: dataset.revision,
      events: dataset.events.map(item => ({ uid: item.uid, title: item.title, start: item.date })),
    })
    if (typeof ctx.calendar.registerAnnotations === 'function') {
      fallbackAnnotationHandle = ctx.calendar.registerAnnotations({
        id: calendarId,
        label: calendarLabel,
        selectionGroup: 'academic-calendar',
        annotationsFor: () => ({
          weeks: [{ firstDay: '2026-09-14', text: '第 1 周' }],
          spans: [{ firstDay: '2027-01-18', lastDay: '2027-02-20', text: '寒假', tone: 'quiet' }],
        }),
      })
    }
  }

  function deactivateAllTimetables() {
    for (const handle of timetableHandles.values()) handle.setActive(false)
    activeAccount = null
  }

  async function syncAccountTimetable(account) {
    if (disposed || typeof account !== 'string' || !account.trim()) return null
    for (const [owner, existing] of timetableHandles) {
      if (owner !== account) existing.setActive(false)
    }
    activeAccount = account
    let handle = timetableHandles.get(account)
    if (!handle) {
      const identity = { provider: EXAMPLE_PROVIDER, account, feed: '2026-autumn' }
      if (academic && typeof academic.openSubscription === 'function') {
        handle = academic.openSubscription({
          kind: 'timetable',
          identity,
          label: `示例大学课表（${account}）`,
        })
      } else {
        handle = ctx.calendar.registerSource({
          ...identity,
          label: `示例大学课表（${account}）`,
          replaceInstances: true,
        })
      }
      timetableHandles.set(account, handle)
    } else {
      handle.setActive(true)
    }
    const update = handle.beginUpdate()
    try {
      const timetable = await fetchTimetable(account)
      if (disposed || activeAccount !== account) return { state: 'superseded', source: handle.source }
      if (academic && typeof academic.openSubscription === 'function') {
        return await update.apply({ complete: true, data: { institution: EXAMPLE_PROVIDER, dataset: timetable } })
      }
      return await update.apply({ complete: true, events: timetableToSourceEvents(timetable) })
    } catch {
      update.fail('sync_failed')
      return null
    }
  }

  const ready = track(mountCalendar())
  if (config.initialAccount) {
    track(ready.then(() => syncAccountTimetable(config.initialAccount)))
  }

  const disposeAccountListener = typeof ctx.on === 'function'
    ? ctx.on('oidc/accounts-changed', change => {
      if (disposed || change?.profileID !== profileID) return
      if (change.state === 'connected') {
        track((async () => {
          const oidc = ctx.get?.('oidcAccounts') ?? ctx.oidcAccounts
          const identity = typeof oidc?.accountIdentity === 'function'
            ? await oidc.accountIdentity(profileID)
            : change.account ? { sub: change.account } : null
          const account = identity?.sub || identity?.account
          if (account) await syncAccountTimetable(account)
        })())
      } else {
        deactivateAllTimetables()
      }
    })
    : undefined

  const dispose = () => {
    if (disposed) return
    disposed = true
    disposeAccountListener?.()
    datasetHandle?.dispose()
    datasetHandle = null
    fallbackAnnotationHandle?.dispose()
    fallbackAnnotationHandle = null
    fallbackSourceHandle?.dispose()
    fallbackSourceHandle = null
    for (const handle of timetableHandles.values()) handle.dispose()
    timetableHandles.clear()
    activeAccount = null
  }

  ctx.effect?.(() => dispose, 'example-university: dispose public seam handles')

  return {
    ready,
    syncAccountTimetable: account => track(syncAccountTimetable(account)),
    deactivateAllTimetables,
    pending: () => Promise.allSettled([...pendingOperations]),
    handles: () => ({ datasetHandle, timetableHandles }),
    dispose,
  }
}

/**
 * Client extension entry. Mounts exclusively into dsh-oidc's documented child
 * slots and restores public fallback content upon disposal.
 */
export function registerExampleAccountSlots(slots, { profileID = EXAMPLE_PROFILE_ID, badge = '示例大学校园服务' } = {}) {
  const disposers = [
    slots.register({ name: 'oidc.account.menu.details', id: 'example-university-menu' }, ({ profile, status, defaultContent }) => {
      if (profile?.id !== profileID) return defaultContent
      return { kind: 'example-institution-menu-card', badge, connected: status?.state === 'connected', fallbackIncluded: Boolean(defaultContent) }
    }),
    slots.register({ name: 'oidc.account.footer.details', id: 'example-university-footer' }, ({ profile, status }) => {
      if (profile?.id !== profileID || status?.state !== 'connected') return null
      return { kind: 'example-institution-footer-badge', badge }
    }),
  ]
  return () => {
    for (const dispose of disposers.reverse()) dispose?.()
  }
}

export default { name, inject, apply }
