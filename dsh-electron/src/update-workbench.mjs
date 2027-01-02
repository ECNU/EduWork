import { desktopUpdateErrorState } from './update-presentation.mjs'

// Summarize software update failures only at the UI boundary. Diagnostics keeps the original
// snapshot and applies its existing redaction before export.
export function createWorkbenchUpdateHandler({ getCoordinator, observer, runWorkbench, summarizeError, portable = false }) {
  return async action => {
    const coordinator = getCoordinator()
    if (!coordinator) return runWorkbench(action)
    if (action === 'diagnostics') {
      return runWorkbench(action, await coordinator.action('status').catch(error => ({ error: error.message })))
    }
    let result
    if (action === 'status') result = await observer.status()
    else {
      try { result = await coordinator.action(action) }
      catch (error) { observer.invalidate?.(); throw error }
      observer.record(result)
    }
    const update = result?.update
    if (summarizeError && update?.state === 'error') {
      const state = desktopUpdateErrorState(update)
      if (portable && (!state || update.migrationMode)) return result
      const message = summarizeError(state)
      const { installedFailure, failedOperation, ...visible } = update
      if (state) visible.failedOperation = state.failedOperation
      return { ...result, message, update: { ...visible, error: message } }
    }
    return result
  }
}
