import { channel } from 'node:diagnostics_channel'

// First-run plugin metadata reads can block the Host event loop for ~15 s
// on Windows. A reused socket may already have its next request queued when
// Node processes the idle timer. Keep the advertised lifetime unchanged and
// give the Host time to drain queued requests without replaying any RPC.
const startupBuffer = 30_000
const startupWindow = 60_000

export function bufferDesktopStartup(port) {
  // DSH exposes its bound port, but keeps the HTTP server private. Observe
  // only the first request on that loopback listener via Node's server hook.
  const requests = channel('http.server.request.start')
  let listener, previous
  function onRequest({ server }) {
    const address = server.address()
    if (address?.address !== '127.0.0.1' || address.port !== port) return
    requests.unsubscribe(onRequest)
    if (!Number.isFinite(server.keepAliveTimeoutBuffer) || server.keepAliveTimeoutBuffer >= startupBuffer) return
    listener = server
    previous = server.keepAliveTimeoutBuffer
    server.keepAliveTimeoutBuffer = startupBuffer
  }
  function dispose() {
    clearTimeout(timer)
    requests.unsubscribe(onRequest)
    if (listener?.keepAliveTimeoutBuffer === startupBuffer) listener.keepAliveTimeoutBuffer = previous
    listener = undefined
  }
  requests.subscribe(onRequest)
  const timer = setTimeout(dispose, startupWindow)
  timer.unref()
  return dispose
}
