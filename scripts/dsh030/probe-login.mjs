import assert from 'node:assert/strict'

// Use the entry contributed by the real Web authentication provider. Never
// send the synthetic login to a remote URL or include it in an assertion.
export function localWebEntry(ctx) {
  const origin = 'http://127.0.0.1:' + ctx.webServer.port
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', origin + '/', entries)
  const urls = entries.filter(row => row.open && row.label === 'dsh web')
  assert.equal(urls.length, 1, 'Expected one local Web login')
  const url = URL.parse(urls[0].url)
  assert(url && url.origin === origin && !url.username && !url.password, 'Unexpected login origin')
  return url.href
}
