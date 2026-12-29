// Summarize check failures only at the UI boundary. Diagnostics keeps the original
// snapshot and applies its existing redaction before export.
export function createWorkbenchUpdateHandler({ getCoordinator, observer, runWorkbench, summarizeCheckError }) {
  return async action => {
    const coordinator = getCoordinator()
    if (!coordinator) return runWorkbench(action)
    if (action === 'diagnostics') {
      return runWorkbench(action, await coordinator.action('status').catch(error => ({ error: error.message })))
    }
    const result = action === 'status' ? await observer.status() : await coordinator.action(action)
    if (action !== 'status') observer.record(result)
    const update = result?.update
    if (summarizeCheckError && update?.state === 'error' && update.failedOperation === 'check') {
      const message = summarizeCheckError({ failedOperation: update.failedOperation, message: update.error })
      return { ...result, message, update: { ...update, error: message } }
    }
    return result
  }
}
