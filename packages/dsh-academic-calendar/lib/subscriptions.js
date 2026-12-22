import { z } from 'zod'
import { validateDataset, annotationsForDataset, eventsForDataset } from './model.js'
import { timetableSchema, timetableEvents } from './timetable.js'

const timetableFeed = z.object({ institution: z.string().trim().min(1), dataset: timetableSchema }).strict()

/** Parse before submitting anything; account identity always comes from the Host. */
export function parseFeed(kind, input) {
  if (kind === 'calendar') { validateDataset(input); return structuredClone(input) }
  if (kind === 'timetable') return timetableFeed.parse(input)
  throw new Error('unknown education feed kind')
}

/** A source-compatible writer whose extra data belongs entirely to education. */
export function openSubscription(education, { kind, identity, label, active = true }) {
  if (!['calendar', 'timetable'].includes(kind)) throw new Error('unknown education feed kind')
  const calendar = education.ctx.calendar
  const source = calendar.registerSource({ ...identity, label, active, replaceInstances: kind === 'timetable' })
  const id = `subscription:${source.source}`
  let data, record, annotation, enabled = active, closed = false, epoch = 0
  const stagedAnnotations = new Set()
  const clearStaged = () => {
    for (const staged of [...stagedAnnotations]) {
      stagedAnnotations.delete(staged)
      staged?.dispose?.()
    }
  }
  const current = generation => !closed && !education.closed && enabled && generation === epoch
  const hide = () => {
    if (record && education.datasets.get(id) === record) education.datasets.delete(id)
    record = undefined
    education.subscriptionCourses.delete(id)
    const currentAnnotation = annotation
    annotation = undefined
    currentAnnotation?.dispose?.()
    clearStaged()
    if (kind === 'calendar' && !closed && !education.closed) {
      try { source.setVisible(false) } catch { /* Calendar sources may already be closed during teardown. */ }
    }
  }
  const show = () => {
    if (!data || closed || !enabled || education.closed) return
    if (kind === 'timetable') {
      education.subscriptionCourses.set(id, { institution: data.institution, account: identity.account, dataset: data.dataset })
      return
    }
    if (record && annotation && education.datasets.get(id) === record) {
      const previousDataset = record.dataset
      record.dataset = data
      try {
        annotation.invalidate()
      } catch (error) {
        record.dataset = previousDataset
        throw error
      }
      return
    }
    if (education.datasets.has(id)) throw new Error(`duplicate academic calendar: ${id}`)
    const nextRecord = { id, label, dataset: data, source, active: false }
    const nextAnnotation = calendar.registerAnnotations({
      id,
      label,
      selectionGroup: 'academic-calendar',
      annotationsFor: range => annotationsForDataset(nextRecord.dataset, range),
    })
    if (closed || !enabled || education.closed) {
      nextAnnotation?.dispose?.()
      return
    }
    record = nextRecord
    annotation = nextAnnotation
    education.datasets.set(id, nextRecord)
    try {
      education.syncSelection()
    } catch (error) {
      hide()
      throw error
    }
  }
  if (kind === 'calendar') source.setVisible(false)
  const ready = education.ready.then(() => {
    if (closed || education.closed) return
    const cached = education.storage.table('feeds').get(source.source)
    if (cached?.kind !== kind || closed || education.closed) return
    let parsed
    try {
      parsed = parseFeed(kind, cached.data)
    } catch {
      // Ignore corrupt or schema-incompatible cached payloads so ready stays
      // resolved and a later snapshot can overwrite the broken entry.
      return
    }
    if (closed || education.closed) return
    data = parsed
    show()
  })
  const handle = {
    source: source.source, ready,
    status: () => source.status(),
    setActive(active) {
      if (closed) return
      ++epoch
      enabled = active
      if (!active) hide()
      else clearStaged()
      if (closed) return
      source.setActive(active)
      if (active) show()
    },
    beginUpdate() {
      const generation = epoch
      const receipt = source.beginUpdate()
      return {
        fail: code => receipt.fail(code),
        async apply(snapshot) {
          await ready.catch(() => {})
          try {
            await education.ready
          } catch (error) {
            receipt.fail('sync_failed')
            throw error
          }
          const run = async () => {
            if (!current(generation)) return { state: 'superseded', source: source.source }
            if (snapshot.complete !== true) {
              receipt.fail('incomplete_snapshot')
              throw new Error('incomplete_snapshot')
            }
            let stagedAnnotation, stagedRecord, previousDataset
            const rollback = () => {
              if (stagedAnnotation && stagedAnnotations.has(stagedAnnotation)) {
                stagedAnnotations.delete(stagedAnnotation)
                stagedAnnotation.dispose?.()
              }
              stagedAnnotation = undefined
              if (previousDataset !== undefined && stagedRecord && record === stagedRecord && education.datasets.get(id) === stagedRecord) {
                stagedRecord.dataset = previousDataset
                try { annotation?.invalidate?.() } catch { /* Best-effort rollback notification. */ }
              }
              stagedRecord = undefined
              previousDataset = undefined
            }
            try {
              const next = parseFeed(kind, snapshot.data)
              const version = kind === 'calendar' ? education.checkRevision(source.source, next) : undefined
              const events = kind === 'calendar' ? eventsForDataset(next) : timetableEvents(next.dataset, next.institution)
              let nextRecord
              if (kind === 'calendar') {
                if (record && annotation && education.datasets.get(id) === record) {
                  stagedRecord = record
                  previousDataset = record.dataset
                  record.dataset = next
                  annotation.invalidate()
                } else {
                  if (education.datasets.has(id)) throw new Error(`duplicate academic calendar: ${id}`)
                  nextRecord = { id, label, dataset: next, source, active: false }
                  stagedAnnotation = calendar.registerAnnotations({
                    id,
                    label,
                    selectionGroup: 'academic-calendar',
                    annotationsFor: range => annotationsForDataset(nextRecord.dataset, range),
                  })
                  stagedAnnotations.add(stagedAnnotation)
                }
                if (!current(generation)) {
                  rollback()
                  return { state: 'superseded', source: source.source }
                }
              }
              const outcome = await receipt.apply({ complete: true, events, ...(next.revision ? { revision: next.revision } : {}) })
              if (outcome.state !== 'ready' || !current(generation)) {
                rollback()
                return { ...outcome, state: 'superseded' }
              }
              if (version) await education.storage.table('versions').put(source.source, version)
              await education.storage.table('feeds').put(source.source, { kind, data: next })
              if (!current(generation)) {
                rollback()
                return { state: 'superseded', source: source.source }
              }
              data = next
              if (kind === 'calendar') {
                if (stagedAnnotation) {
                  const committedAnnotation = stagedAnnotation
                  stagedAnnotations.delete(committedAnnotation)
                  stagedAnnotation = undefined
                  record = nextRecord
                  annotation = committedAnnotation
                  education.datasets.set(id, nextRecord)
                  try {
                    education.syncSelection()
                  } catch (error) {
                    hide()
                    throw error
                  }
                }
              } else {
                show()
              }
              return current(generation) ? outcome : { state: 'superseded', source: source.source }
            } catch (error) {
              rollback()
              receipt.fail(error?.message === 'incomplete_snapshot' ? 'incomplete_snapshot' : 'sync_failed')
              throw error
            }
          }
          const pending = (education.chains.get(id) ?? Promise.resolve()).catch(() => {}).then(run)
          education.chains.set(id, pending)
          try { return await pending } finally { if (education.chains.get(id) === pending) education.chains.delete(id) }
        },
      }
    },
    apply(snapshot) { return handle.beginUpdate().apply(snapshot) },
    async clear() {
      ++epoch
      await ready.catch(() => {})
      await education.ready
      await education.chains.get(id)?.catch(() => {})
      await source.clear()
      await education.storage.table('feeds').delete(source.source)
      data = undefined
      hide()
    },
    dispose() {
      if (closed) return
      closed = true
      ++epoch
      hide()
      source.dispose()
      education.handles.delete(id)
    },
  }
  education.handles.set(id, handle)
  return handle
}

/** Optional dependency: core education works even without the subscription plugin. */
export function bindSubscriptions(ctx) {
  ctx.inject(['calendarSubscriptions'], inner => {
    for (const [format, kind] of [['academic-calendar', 'calendar'], ['academic-timetable', 'timetable']]) {
      inner.effect(() => inner.calendarSubscriptions.registerFormat(format, {
        openSource: ({ identity, label, active }) => inner.academicCalendar.openSubscription({ kind, identity, label, active }),
        async read(response) { return { data: parseFeed(kind, await response.json()), skipped: [], degraded: [] } },
      }).dispose)
    }
  })
}
