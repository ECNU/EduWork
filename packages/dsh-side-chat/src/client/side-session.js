// rc.3's retainAgentScope is for gateway calls. It doesn't open the
// transcript or keep the conversation projection subscribed.
export async function* sideSession(sessions, uiConversation, sessionId, signal) {
  if (signal.aborted) return
  const reference = typeof sessions.retain === 'function'
    ? sessions.retain(sessionId, { source: 'sidechat', facets: { conversation: true }, signal })
    : sessions.retainAgentScope(sessionId)
  let unfold
  try {
    const binding = reference.binding && uiConversation?.binding?.(reference.binding)
    if (binding?.setInheritedHistoryFolded) {
      // Restore the shared binding synchronously on abort. A new tab may
      // already hold the same session by the time the generator resumes.
      unfold = () => {
        unfold = undefined
        binding.setInheritedHistoryFolded(false)
      }
      signal.addEventListener('abort', unfold, { once: true })
      binding.setInheritedHistoryFolded(true)
    }
    yield { ok: true, value: { reference } }
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } finally {
    try {
      if (unfold) {
        signal.removeEventListener('abort', unfold)
        unfold()
      }
    } finally { reference.release() }
  }
}
