// DSH's public host decoder uses Buffer. Match its canonical JSON /
// base64url wire format in the browser without importing host services.
function sessionIdFromUri(href) {
  const payload = /^dsh-session:([A-Za-z0-9_-]+)$/.exec(href)?.[1]
  if (!payload) return
  try {
    const bytes = atob(payload.replaceAll('-', '+').replaceAll('_', '/'))
    if (btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== payload) return
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Uint8Array.from(bytes, char => char.charCodeAt(0)))
    const id = JSON.parse(text)
    if (typeof id === 'string' && id && JSON.stringify(id) === text) return id
  } catch {
    // A malformed link in generated text is not a session target.
  }
}

// rc.3 handles HTTP(S) and file links in Markdown, but leaves session
// mentions as plain anchors. Delegate only clicks inside a chat message.
export function bindMemoryCitations(root, { sessions, workspaces, uiWorkspace }) {
  function follow(event) {
    if (event.defaultPrevented) return
    const link = event.target?.closest?.('[data-chat-flow] [data-chat-node-key] a[href^="dsh-session:"]')
    if (!link) return
    event.preventDefault()
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const id = sessionIdFromUri(link.getAttribute('href'))
    if (!id) return
    const { byId } = sessions.list.getSnapshot()
    if (!Object.hasOwn(byId, id) || !byId[id] || byId[id].blank) return
    const catalog = workspaces.list.getSnapshot()
    if (catalog.archivedSessionIds.includes(id)) return
    if (workspaces.environments || catalog.items?.some(item => Object.hasOwn(item, 'defaultEnvironmentId'))) {
      // A chat link is model-generated. Only open it inside the current
      // workspace. Explicit navigation through global search stays available.
      if (catalog.phase !== 'ready' || !catalog.items?.length) return
      const main = Object.keys(byId).filter(key => byId[key]?.retainedBy?.mainView > 0)
      if (main.length !== 1 || catalog.archivedSessionIds.includes(main[0])) return
      const owners = catalog.items.filter(item => item.sessionIds.includes(main[0]) || item.sessionIds.includes(id))
      if (owners.length !== 1 || !owners[0].sessionIds.includes(main[0]) || !owners[0].sessionIds.includes(id)) return
    }
    uiWorkspace.openSession(id)
  }
  root.addEventListener('click', follow)
  return () => root.removeEventListener('click', follow)
}
