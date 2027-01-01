// Native navigation order is independent of the initial activation policy.
const artwork = new Map(Object.entries({
  'message-edit': 'M4 20l5-1L21 7l-4-4L5 15z M14 6l4 4',
  annotation: 'M4 4h16v13H9l-5 4z M8 9h8M8 13h4',
  'side-chat': 'M8 15H6l-3 3V4h14v3 M10 10h11v11l-3-3h-8z',
  literature: 'M15 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0M14 15l6 6M7 9h4M7 12h2',
  mail: 'M2 5h20v14H2z M3 6l9 7 9-7',
  diagram: 'M9 3h6v5H9z M12 8v4M5 16v-4h14v4M2 16h6v5H2zM16 16h6v5h-6z',
  verymath: 'M3 9q1-3 4-3h14M9 6l-2 14M16 6v11q0 4 5 2',
  'auto-approval': 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8 12l3 3 5-6',
  'external-agents': 'M14 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0M22 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0M11 7l-6 9M13 7l6 9M6 18h12',
  'remote-access': 'M3 4h18v13H3zM12 17v4M8 21h8',
}).map(([id, path]) => ['@eduwork/dsh-' + id, 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path stroke="#8095fa" stroke-linejoin="round" stroke-linecap="round" stroke-width="2" fill="none" d="' + path + '"/></svg>',
)]))

export const icon = row => row.meta?.icon || artwork.get(row.name)

// A profile selection can take effect on the next launch. Join the declared
// rows to live Host entries exactly as the 0.4 plugin manager does.
export function sectionManager(manager) {
  return {
    async listBundles(options) {
      const [bundles, plugins] = await Promise.all([manager.listBundles(options), manager.listPlugins()])
      if (!bundles.ok || !plugins.ok) return { ok: false }
      const live = new Map(plugins.value.map(item => [item.entryId, item]))
      return { ok: true, value: bundles.value.filter(bundle => artwork.has(bundle.name)).map(bundle => ({
        ...bundle,
        rows: bundle.rows.map(row => ({
          ...row, live: row.entryId == null ? undefined : live.get(row.entryId),
        })),
      })) }
    },
    setBundleEnabled: (name, value) => manager.setBundleEnabled(name, value),
  }
}

export function sectionSnapshot(rows, resolveText) {
  // Leave profile installs, missing files and unrelated packages in DSH's
  // inventory. A disabled shipped bundle must still have a way back in.
  const shipped = new Map(rows.filter(row => row.availability === 'installation').map(row => [row.name, row]))
  const entries = []
  for (const name of artwork.keys()) {
    const row = shipped.get(name)
    if (row) entries.push({ id: name, packageName: name, label: resolveText(row.title),
      enabled: row.enabled, iconSrc: icon(row) })
  }
  return { label: 'EduWork', entries, ownedPackages: entries.map(row => row.packageName) }
}

// DSH subscribes when Plugins mounts. Reuse one snapshot until the Host
// inventory or locale changes, including when the first inventory was empty.
export function sectionSource(controller, locale, retryLabel) {
  const listeners = new Set()
  let cached, off
  const notify = () => {
    cached = undefined
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot() {
      if (!cached) {
        const { rows, error } = controller.getSnapshot()
        cached = sectionSnapshot(rows, text => locale.resolveText(text))
        // Empty groups disappear. Keep a way to retry even on the first read.
        if (error === 'loadFailed') {
          cached.entries.push({ id: 'retry', label: retryLabel() })
        }
      }
      return cached
    },
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        const unsubscribe = [controller.subscribe(notify), locale.subscribe(notify)]
        off = () => unsubscribe.forEach(dispose => dispose())
        void controller.refresh()
      }
      return () => {
        if (listeners.delete(listener) && !listeners.size) {
          off()
          cached = undefined
        }
      }
    },
  }
}
