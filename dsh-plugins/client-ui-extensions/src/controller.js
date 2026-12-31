import { extensions } from '../lib/catalog.js'

// UI projection, not another plugin manager. The native Host owns persistence,
// compatibility checks, authorization, HMR and restart decisions.
export class ExtensionsController {
  constructor(manager, catalog = extensions) {
    this.manager = manager; this.catalog = catalog
    this.listeners = new Set(); this.sequence = 0; this.disposed = false
    this.state = { rows: [], loading: false, busy: false, error: '', notice: '', notices: {} }
  }
  getSnapshot = () => this.state
  subscribe = fn => { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  patch(update) {
    if (this.disposed) return
    this.state = { ...this.state, ...update }
    for (const fn of this.listeners) fn()
  }
  async refresh() {
    const sequence = ++this.sequence
    this.patch({ loading: true })
    try {
      // RC5 Remote checks positional arity even for optional parameters.
      const result = await this.manager.listBundles({})
      if (!result.ok) throw Error('list failed')
      if (sequence !== this.sequence || this.disposed) return
      const rows = this.catalog.flatMap(entry => {
        const bundle = result.value.find(row => row.name === entry.name)
        // Do not offer an unpublished, absent or edition-excluded package.
        return bundle && bundle.availability !== 'missing' ? [{ ...bundle, ...entry }] : []
      })
      this.patch({ rows, loading: false, error: '' })
    } catch {
      if (sequence === this.sequence) this.patch({ loading: false, error: 'loadFailed' })
    }
  }
  async setEnabled(name, enabled) {
    const row = this.state.rows.find(row => row.name === name)
    if (this.disposed || this.state.busy || this.state.loading || this.state.error === 'loadFailed') return
    if (!row || row.readOnlyReason || (enabled && row.error)) return
    this.patch({ busy: true, error: '', notice: '', changedName: name })
    let error = '', notice = ''
    try {
      const result = await this.manager.setBundleEnabled(name, enabled)
      if (!result.ok || result.value.application === 'failed' || result.value.application === 'cancelled') error = 'changeFailed'
      else if (result.value.application === 'restart-required') notice = 'restartRequired'
      else if (result.value.application !== 'applied') notice = 'notApplied'
    } catch { error = 'changeFailed' }
    // Never infer success from the switch click or erase a persisted choice
    // after a transport reset. Read the native selection back in either case.
    await this.refresh()
    // A change to a different bundle cannot satisfy a pending restart.
    const notices = { ...this.state.notices }
    if (notice) notices[name] = notice
    else if (!error) delete notices[name]
    // A failed read invalidates every switch, even if this write also failed.
    this.patch({ busy: false, notice, notices, error: this.state.error || error })
  }
  dispose() { this.disposed = true; ++this.sequence; this.listeners.clear() }
}
