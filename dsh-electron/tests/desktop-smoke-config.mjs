import assert from 'node:assert/strict'

export function launchWaitOptions(deadline) {
  if (deadline === undefined) return undefined
  const timeout = Number(deadline) - Date.now()
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error('Desktop launch deadline expired or invalid')
  return { timeout }
}

// Use the installed Runtime's patch semantics, including later disables and
// replacement instances. Raw insert records are not the effective composition.
export function selectSidebarBrowser(composition, composeEntries) {
  const active = composeEntries([composition]).filter(entry => entry.name === '@eduwork/dsh-browser-upstream' && !entry.disabled)
  assert.ok(active.length <= 1, `Ambiguous active Sidebar browser instances: ${active.map(entry => entry.id).join(', ')}`)
  return active[0]
}

export function assertSidebarBrowserSettings(browser, namespaces) {
  const entry = namespaces.find(row => row.ns === browser.id)
  const label = `Sidebar browser instance ${browser.id}`
  assert.ok(entry, `${label} is active`)
  assert.ok(['desktop', 'sidebar'].includes(entry.value?.sidebarWidth), `${label} has a valid sidebarWidth`)
  assert.equal(entry.autoGenerate, false, `${label} uses its own settings UI`)
  assert.equal(entry.base?.sidebarWidth, 'sidebar', `${label} follows the Sidebar unless the user chose otherwise`)
  return { id: browser.id, sidebarWidth: entry.value.sidebarWidth, baseSidebarWidth: entry.base.sidebarWidth, autoGenerate: entry.autoGenerate }
}
