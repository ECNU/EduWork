// Shutdown waits for preparation to settle before taking ownership snapshots.
// Every resource must be registered before the following cancellation check.
export class DesktopLifecycle {
  closing = false
  preparations = new Set()
  hosts = new Set()
  bridges = new Set()
  failures = []
  shutdown = undefined
  hostStop = undefined
  hostStopRequiresGraceful = false
  check() { if (this.closing) throw new Error('Desktop is shutting down') }
  prepare(callback) {
    this.check()
    const task = Promise.resolve().then(callback)
    this.preparations.add(task)
    void task.finally(() => this.preparations.delete(task)).catch(() => {})
    return task
  }
  trackHost(host) { this.check(); this.hosts.add(host) }
  trackBridge(bridge) { this.bridges.add(bridge); this.check() }
  async updateTasks(action) {
    if (this.hosts.size !== 1) throw Object.assign(new Error('Desktop Host task state is unavailable'), { preparationFailure: 'tasks-unavailable' })
    const [host] = this.hosts
    if (typeof host.updateTasks !== 'function') throw Object.assign(new Error('Desktop Host task state is unavailable'), { preparationFailure: 'tasks-unavailable' })
    return host.updateTasks(action)
  }
  async prepareUpdateStop(activeBeforeConfirmation, beforeStop) {
    let lockRequested = false, stoppingHost = false
    try {
      lockRequested = true
      const active = await this.updateTasks('lock')
      if (active && !activeBeforeConfirmation) {
        throw Object.assign(new Error('New tasks started after update confirmation'), { preparationFailure: 'tasks-changed' })
      }
      await beforeStop?.()
      stoppingHost = true
      await this.stopHosts({ requireGraceful: true })
      lockRequested = false
    } catch (error) {
      if (lockRequested) await this.updateTasks('unlock').catch(() => {})
      if (error instanceof Error && !error.preparationFailure && !error.redownload) {
        error.preparationFailure = stoppingHost ? 'stop-failed' : 'tasks-unavailable'
      }
      throw error
    }
  }
  stopHosts({ requireGraceful = false } = {}) {
    if (this.hostStop) {
      if (requireGraceful && !this.hostStopRequiresGraceful) return Promise.reject(Error('Desktop Host is already stopping without the graceful shutdown requirement'))
      return this.hostStop
    }
    this.hostStopRequiresGraceful = requireGraceful
    this.hostStop = this.stopHostsOnce(requireGraceful)
    return this.hostStop
  }
  async stopHostsOnce(requireGraceful) {
    while (this.preparations.size) await Promise.allSettled([...this.preparations])
    const results = await Promise.allSettled([...this.hosts].map(async host => host.stop(requireGraceful)))
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
    this.failures.push(...failures)
    if (failures.length) throw new AggregateError(failures, 'Desktop Host could not be stopped')
  }
  close() {
    if (this.shutdown) return this.shutdown
    this.closing = true
    this.shutdown = (async () => {
      const collect = results => {
        for (const result of results) if (result.status === 'rejected') this.failures.push(result.reason)
      }
      try { await this.stopHosts() } catch {}
      collect(await Promise.allSettled([...this.bridges].map(bridge => bridge.close())))
    })()
    return this.shutdown
  }
}
