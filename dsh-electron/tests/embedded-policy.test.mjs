import test from 'node:test'
import assert from 'node:assert/strict'
import { embeddedDescriptor, officialPage, allowedNavigation, allowedDownload, surfaceBounds } from '../src/embedded-policy.mjs'
const input = { entryURL: 'https://example.test/apps/#/translate', consumePath: '/api/consume', bridgeName: 'HostBridge', controllerName: 'Application', protocol: 'synthetic.v1', target: 'translate', accountID: 'a', subject: 'user', downloadOrigins: ['https://downloads.example.test'] }
test('exact official document and route only; exchange path is navigation-only', () => {
  const d = embeddedDescriptor(input)
  assert.equal(officialPage(d, input.entryURL), true)
  for (const url of ['https://evil.test/apps/#/translate', 'https://example.test/apps/#/music', 'https://example.test/apps/?ticket=secret#/translate', 'https://example.test/api/consume']) assert.equal(officialPage(d, url), false)
  assert.equal(allowedNavigation(d, 'https://example.test/api/consume'), true)
  assert.equal(allowedNavigation(d, 'https://example.test/api/consume?ticket=secret'), false)
})
test('development permits only explicit HTTP and never credentials or arbitrary globals', () => {
  assert.throws(() => embeddedDescriptor({ ...input, entryURL: 'http://example.test/apps/#/translate' }))
  assert.ok(embeddedDescriptor({ ...input, entryURL: 'http://example.test/apps/#/translate', allowInsecureDevelopment: true }))
  for (const entryURL of ['ftp://example.test/apps/#/translate', 'https://user:password@example.test/apps/#/translate']) assert.throws(() => embeddedDescriptor({ ...input, entryURL, allowInsecureDevelopment: true }))
  assert.throws(() => embeddedDescriptor({ ...input, controllerName: 'a);dangerous()' }))
})
test('downloads allow same-origin blob and explicit HTTPS sources; geometry stays inside window', () => {
  const d = embeddedDescriptor(input)
  assert.equal(allowedDownload(d, 'blob:https://example.test/abc'), true)
  assert.equal(allowedDownload(d, 'https://downloads.example.test/file?signature=x'), true)
  for (const url of ['blob:https://evil.test/abc', 'file:///C:/secret', 'http://downloads.example.test/file', 'https://evil.test/file']) assert.equal(allowedDownload(d, url), false)
  assert.deepEqual(surfaceBounds({ x: -2, y: 20, width: 5000, height: 5000 }, [1000, 800]), { x: 0, y: 20, width: 1000, height: 780 })
  assert.throws(() => surfaceBounds({ x: NaN, y: 0, width: 100, height: 100 }, [800, 600]))
})
