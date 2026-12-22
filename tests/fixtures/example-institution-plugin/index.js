// Synthetic, institution-free example plugin proving EduWork's public extension
// seams (Issue #122). Uses only public Host services, events and client slots;
// contains zero real-school endpoints, credentials or core modifications.

export const name = 'example-university-extension'
// Required service only; optional `academicCalendar` is bound reactively via
// `ctx.inject(['academicCalendar'], ...)` inside apply() so late activation works.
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
  let accountEpoch = 0
  let datasetHandle = null
  let fallbackSourceHandle = null
  let fallbackAnnotationHandle = null
  const timetableHandles = new Map()
  const pendingOperations = new Set()

  const track = promise => {
    const tracked = Promise.resolve(promise)
    const cleanup = () => { pendingOperations.delete(tracked) }
    pendingOperations.add(tracked)
    tracked.then(cleanup, cleanup)
    return tracked
  }

  let academic = null
  let calendarService = typeof ctx.get === 'function' ? ctx.get('calendar') : ctx.calendar
  let academicGeneration = 0

  function disposeFallbackCalendar() {
    fallbackAnnotationHandle?.dispose()
    fallbackAnnotationHandle = null
    fallbackSourceHandle?.dispose()
    fallbackSourceHandle = null
  }

  function disposeDatasetHandle() {
    datasetHandle?.dispose()
    datasetHandle = null
  }

  function disposeAllTimetables() {
    for (const handle of timetableHandles.values()) handle.dispose()
    timetableHandles.clear()
  }

  async function mountFallbackCalendar() {
    if (disposed || academic || fallbackSourceHandle || !calendarService) return false
    let handle
    try {
      handle = calendarService.registerSource({
        provider: EXAMPLE_PROVIDER,
        account: 'public',
        feed: 'academic-calendar',
        label: calendarLabel,
      })
      fallbackSourceHandle = handle
      await handle.apply({
        complete: true,
        revision: dataset.revision,
        events: (dataset.events ?? []).map(item => ({ uid: item.uid, title: item.title, start: item.date })),
      })
    } catch {
      handle?.dispose()
      if (fallbackSourceHandle === handle) fallbackSourceHandle = null
      return false
    }
    if (disposed || academic || fallbackSourceHandle !== handle) {
      handle.dispose()
      if (fallbackSourceHandle === handle) fallbackSourceHandle = null
      return false
    }
    if (typeof calendarService.registerAnnotations === 'function') {
      try {
        fallbackAnnotationHandle = calendarService.registerAnnotations({
          id: calendarId,
          label: calendarLabel,
          selectionGroup: 'academic-calendar',
          annotationsFor: () => ({
            weeks: [{ firstDay: '2026-09-14', text: '第 1 周' }],
            spans: [{ firstDay: '2027-01-18', lastDay: '2027-02-20', text: '寒假', tone: 'quiet' }],
          }),
        })
      } catch {
        disposeFallbackCalendar()
        return false
      }
    }
    return true
  }

  async function mountAcademicDataset(service, generation) {
    if (disposed || academic !== service || academicGeneration !== generation) return false
    let handle
    try {
      handle = await service.registerDataset({
        id: calendarId,
        label: calendarLabel,
        dataset,
        source: { provider: EXAMPLE_PROVIDER, account: 'public', feed: 'academic-calendar' },
      })
    } catch {
      return false
    }
    if (disposed || academic !== service || academicGeneration !== generation) {
      handle.dispose()
      return false
    }
    datasetHandle = handle
    return true
  }

  function deactivateAllTimetables() {
    ++accountEpoch
    for (const handle of timetableHandles.values()) handle.setActive(false)
    activeAccount = null
  }

  async function syncAccountTimetable(account, expectedEpoch) {
    if (disposed || typeof account !== 'string' || !account.trim()) return null
    const syncEpoch = expectedEpoch ?? ++accountEpoch
    if (syncEpoch !== accountEpoch) return null
    for (const [owner, existing] of timetableHandles) {
      if (owner !== account) existing.setActive(false)
    }
    activeAccount = account
    const service = academic
    const syncGeneration = academicGeneration
    let handle = timetableHandles.get(account)
    if (!handle) {
      const identity = { provider: EXAMPLE_PROVIDER, account, feed: '2026-autumn' }
      if (service && typeof service.openSubscription === 'function') {
        handle = service.openSubscription({
          kind: 'timetable',
          identity,
          label: `示例大学课表（${account}）`,
        })
      } else if (calendarService) {
        handle = calendarService.registerSource({
          ...identity,
          label: `示例大学课表（${account}）`,
          replaceInstances: true,
        })
      } else {
        return null
      }
      timetableHandles.set(account, handle)
    } else {
      handle.setActive(true)
    }
    let update
    try {
      update = handle.beginUpdate()
      const timetable = await fetchTimetable(account)
      if (
        disposed
        || syncEpoch !== accountEpoch
        || activeAccount !== account
        || academic !== service
        || academicGeneration !== syncGeneration
      ) {
        return { state: 'superseded', source: handle.source }
      }
      if (service && typeof service.openSubscription === 'function') {
        return await update.apply({ complete: true, data: { institution: EXAMPLE_PROVIDER, dataset: timetable } })
      }
      return await update.apply({ complete: true, events: timetableToSourceEvents(timetable) })
    } catch {
      update?.fail('sync_failed')
      return null
    }
  }

  function probeConnectedAccount(oidc, fallbackAccount, { deactivateWhenMissing = true } = {}) {
    const eventEpoch = ++accountEpoch
    return track((async () => {
      try {
        const identity = typeof oidc?.accountIdentity === 'function'
          ? await oidc.accountIdentity(profileID)
          : fallbackAccount ? { accountID: fallbackAccount } : null
        if (disposed || eventEpoch !== accountEpoch) return
        const account = identity?.accountID || identity?.sub || identity?.account
        if (account) await syncAccountTimetable(account, eventEpoch)
        else if (deactivateWhenMissing) deactivateAllTimetables()
      } catch {
        if (!disposed && eventEpoch === accountEpoch && deactivateWhenMissing) deactivateAllTimetables()
      }
    })())
  }

  let initialMount = null
  if (typeof ctx.inject === 'function') {
    ctx.inject(['academicCalendar'], inner => {
      if (disposed) return
      const service = inner.academicCalendar
      if (!service || typeof service.registerDataset !== 'function') return
      const generation = ++academicGeneration
      const restoreEpoch = accountEpoch
      const accountToRestore = activeAccount ?? (accountEpoch === 0 && timetableHandles.size === 0 ? config.initialAccount : null)
      disposeFallbackCalendar()
      disposeAllTimetables()
      academic = service
      const mountPromise = track(mountAcademicDataset(service, generation))
      if (!initialMount) initialMount = mountPromise
      if (accountToRestore) {
        track(mountPromise.then(() => {
          if (!disposed && academic === service && academicGeneration === generation && restoreEpoch === accountEpoch) {
            return syncAccountTimetable(accountToRestore, restoreEpoch)
          }
          return null
        }))
      }
      inner.effect?.(() => () => {
        if (academic === service && academicGeneration === generation) {
          ++academicGeneration
          academic = null
          disposeDatasetHandle()
          disposeAllTimetables()
        }
      }, 'example-university: release academicCalendar handles')
    })
    ctx.inject(['calendar'], calCtx => {
      if (disposed) return
      calendarService = calCtx.calendar
      if (!academic) {
        const restoreEpoch = accountEpoch
        const mountPromise = track(mountFallbackCalendar())
        if (!initialMount) initialMount = mountPromise
        if (config.initialAccount && !activeAccount && accountEpoch === 0) {
          track(mountPromise.then(() => {
            if (!disposed && !academic && restoreEpoch === accountEpoch) {
              return syncAccountTimetable(config.initialAccount, restoreEpoch)
            }
            return null
          }))
        }
      }
    })
    ctx.inject(['oidcAccounts'], oidcCtx => {
      if (disposed) return
      const oidc = oidcCtx.oidcAccounts
      if (!oidc || typeof oidc.accountIdentity !== 'function') return
      if (!config.initialAccount && !activeAccount) {
        probeConnectedAccount(oidc, undefined, { deactivateWhenMissing: false })
      }
      oidcCtx.effect?.(() => () => {
        if (!disposed) deactivateAllTimetables()
      }, 'example-university: deactivate timetables on oidcAccounts unload')
    })
  } else {
    const restoreEpoch = accountEpoch
    initialMount = track(mountFallbackCalendar())
    if (config.initialAccount && accountEpoch === 0) {
      track(initialMount.then(() => {
        if (!disposed && !academic && restoreEpoch === accountEpoch) {
          return syncAccountTimetable(config.initialAccount, restoreEpoch)
        }
        return null
      }))
    }
  }

  const ready = initialMount ?? Promise.resolve()

  const disposeAccountListener = typeof ctx.on === 'function'
    ? ctx.on('oidc/accounts-changed', change => {
      if (disposed || change?.profileID !== profileID) return
      if (change.state === 'connected') {
        if (change.authorizationChanged) deactivateAllTimetables()
        const oidc = typeof ctx.get === 'function' ? ctx.get('oidcAccounts') : ctx.oidcAccounts
        probeConnectedAccount(oidc, change.account)
      } else {
        deactivateAllTimetables()
      }
    })
    : undefined

  const dispose = () => {
    if (disposed) return
    disposed = true
    ++accountEpoch
    ++academicGeneration
    academic = null
    disposeAccountListener?.()
    disposeDatasetHandle()
    disposeFallbackCalendar()
    disposeAllTimetables()
    activeAccount = null
  }

  ctx.effect?.(() => dispose, 'example-university: dispose public seam handles')

  return {
    ready,
    syncAccountTimetable: account => track(syncAccountTimetable(account)),
    deactivateAllTimetables,
    pending: async () => {
      while (pendingOperations.size > 0) {
        await Promise.allSettled([...pendingOperations])
      }
    },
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
