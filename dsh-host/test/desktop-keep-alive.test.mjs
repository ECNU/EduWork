import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, get } from 'node:http'
import test from 'node:test'
import { bufferDesktopStartup } from '../desktop-keep-alive.mjs'

async function listen(t) {
  const server = createServer((_, response) => response.end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return server
}

async function request(server) {
  const [response] = await once(get({ host: '127.0.0.1', port: server.address().port }), 'response')
  const end = once(response, 'end')
  response.resume()
  await end
  return response.headers
}

test('only the desktop listener gets extra idle grace, without advertising a longer lifetime', async t => {
  const desktop = await listen(t)
  const other = await listen(t)
  const previous = desktop.keepAliveTimeoutBuffer
  const { keepAliveTimeout, requestTimeout, headersTimeout } = desktop
  const dispose = bufferDesktopStartup(desktop.address().port)
  t.after(dispose)
  await request(other)
  assert.equal(other.keepAliveTimeoutBuffer, previous)
  const headers = await request(desktop)
  assert.equal(desktop.keepAliveTimeoutBuffer, 30_000)
  assert.equal(headers['keep-alive'], 'timeout=' + Math.floor(keepAliveTimeout / 1000))
  assert.equal(desktop.keepAliveTimeout, keepAliveTimeout)
  assert.equal(desktop.requestTimeout, requestTimeout)
  assert.equal(desktop.headersTimeout, headersTimeout)
  dispose()
  assert.equal(desktop.keepAliveTimeoutBuffer, previous)
})

test('startup grace expires and does not rearm on a later request', async t => {
  const desktop = await listen(t)
  const previous = desktop.keepAliveTimeoutBuffer
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(bufferDesktopStartup(desktop.address().port))
  await request(desktop)
  assert.equal(desktop.keepAliveTimeoutBuffer, 30_000)
  t.mock.timers.tick(60_000)
  assert.equal(desktop.keepAliveTimeoutBuffer, previous)
  await request(desktop)
  assert.equal(desktop.keepAliveTimeoutBuffer, previous)
})

test('existing longer grace and later server policy are preserved', async t => {
  const server = await listen(t)
  server.keepAliveTimeoutBuffer = 45_000
  const first = bufferDesktopStartup(server.address().port)
  t.after(first)
  await request(server)
  assert.equal(server.keepAliveTimeoutBuffer, 45_000)
  first()
  server.keepAliveTimeoutBuffer = 1000
  const second = bufferDesktopStartup(server.address().port)
  t.after(second)
  await request(server)
  server.keepAliveTimeoutBuffer = 5000
  second()
  assert.equal(server.keepAliveTimeoutBuffer, 5000)
})

test('disposing before the first request leaves the server alone', async t => {
  const server = await listen(t)
  const previous = server.keepAliveTimeoutBuffer
  const dispose = bufferDesktopStartup(server.address().port)
  dispose()
  await request(server)
  assert.equal(server.keepAliveTimeoutBuffer, previous)
})
