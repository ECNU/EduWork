/**
 * Choose the inclusive fork cut for a Turn: the previous Turn's end plus the
 * standalone events after it, stopping before queued input or the Turn itself.
 * This is the host's own rule for an omitted fork boundary, applied to an
 * earlier Turn, so the branch inherits neither the edited message nor its
 * queue entry.
 */
export function forkBoundary(events, turnStart) {
  const before = events.filter(event => event.seq < turnStart)
  let boundary = before.findLast(event => event.type === 'turn/end')?.seq ?? -1
  for (const event of before) {
    if (event.seq <= boundary) continue
    if (event.type === 'turn/start' || event.type === 'agent/inbox/spliced' || event.type === 'user/message' && event.surfaceOp === 'append') break
    boundary = event.seq
  }
  return boundary
}

/**
 * Durable events of a Session from `seq` on, or `undefined` when the loaded
 * window cannot be made to reach `seq`. `loadThrough` returns early while a
 * plain page load is in flight and fails soft, so wait that load out and
 * confirm the window really reaches `seq`: a failed load can leave a later
 * window that reports no older pages.
 */
export async function historyFrom(session, seq) {
  for (;;) {
    await session.loadThrough(seq)
    const events = session.eventSource.getSnapshot().entries.filter(entry => entry.type === 'event').map(entry => entry.event)
    if (events[0]?.seq <= seq) return events
    if (!session.getSnapshot().loadingOlder) return undefined
    await new Promise(resolve => {
      const stop = session.subscribe(() => {
        if (!session.getSnapshot().loadingOlder) { stop(); resolve() }
      })
    })
  }
}
