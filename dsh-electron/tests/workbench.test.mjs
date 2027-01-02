import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { startNativeBridge } from '../src/native-vault.mjs'
import { adaptNativeDesktopSource } from '../scripts/native-desktop-source.mjs'

test('native bridge serves migration-notice only and no longer exposes /v1/extensions/workbench', async () => {
  const calls = []
  const bridge = await startNativeBridge({
    vault: { flush: async () => {} },
    migrationNotice: async (action, target) => { calls.push([action, target]); return { available: true, dismissed: false } },
  })
  const { baseURL, token } = bridge.bootstrap.nativeBridge
  const request = (endpoint, body, headers = {}) => fetch(baseURL + '/v1/extensions/' + endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  try {
    assert.equal((await request('workbench', { action: 'status' })).status, 404)
    assert.equal((await request('migration-notice', { action: 'migration-notice-status' }, { authorization: 'Bearer wrong' })).status, 403)
    assert.equal((await request('migration-notice', { action: 'migration-notice-status' })).status, 200)
    assert.equal((await request('migration-notice', { action: 'dismiss-migration-notice' })).status, 200)
    for (const target of ['program', 'data', 'legacy']) assert.equal((await request('migration-notice', { action: 'open-migration-directory', target })).status, 200)
    assert.equal((await request('migration-notice', { action: 'open-migration-directory', target: 'C:/arbitrary' })).status, 400)
    assert.equal((await request('migration-notice', { action: 'open-migration-directory', target: 'legacy', path: 'arbitrary' })).status, 400)
    assert.deepEqual(calls, [
      ['migration-notice-status', undefined], ['dismiss-migration-notice', undefined],
      ...['program', 'data', 'legacy'].map(target => ['open-migration-directory', target]),
    ])
  } finally { await bridge.close() }
})

test('upstream preload-app keeps dshDesktop.updates intact while workbench-preload exposes eduworkDesktop', async () => {
  const upstreamRoot = process.env.EDUWORK_TEST_UPSTREAM ?? 'D:/Workspace/EduWork/upstream/dsh'
  const upstream = await readFile(upstreamRoot + '/apps/desktop/src/preload-app.ts', 'utf8')
  const adapted = adaptNativeDesktopSource('apps/desktop/src/preload-app.ts', upstream)
  assert.doesNotMatch(adapted, /onHostStopping|eduwork:host-stopping/)
  const preload = await readFile(new URL('../src/workbench-preload.cjs', import.meta.url), 'utf8')
  assert.match(preload, /exposeInMainWorld\('eduworkDesktop'/)
  assert.match(preload, /ipcRenderer\.invoke\('eduwork:workbench', action\)/)
  assert.match(preload, /ipcRenderer\.on\('eduwork:host-stopping'/)
})

test('desktop-services and workbench-native no longer proxy desktop workbench actions over Host HTTP', async () => {
  const services = await readFile(new URL('../../dsh-plugins/desktop-services/lib/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(services, /\/v1\/extensions\/workbench/)
  const hostWorkbench = await readFile(new URL('../../dsh-plugins/workbench-native/lib/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(hostWorkbench, /async desktop\(/)
  const schemas = await readFile(new URL('../../dsh-plugins/workbench-native/lib/typert-schemas.js', import.meta.url), 'utf8')
  assert.doesNotMatch(schemas, /\['desktop',/)
})

test('portable migration reuses the localized DSH task-preparation error helper', async () => {
  const product = await readFile(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const start = product.indexOf('migration = createPortableMigration(')
  const end = product.indexOf('portableUpdates = updateCoordinator(', start)
  assert.ok(start > 0 && end > start)
  const block = product.slice(start, end)
  assert.doesNotMatch(block, /inspectTasks:\s*\(\)\s*=>\s*lifecycle\.updateTasks\('inspect'\)/)
  assert.match(block, /toPreparationError/)
})

test('about-browser exercises window.eduworkDesktop instead of the removed remote.workbench.desktop RPC', async () => {
  const source = await readFile(new URL('../../dsh-plugins/workbench-native/test/about-browser.mjs', import.meta.url), 'utf8')
  assert.match(source, /window\.eduworkDesktop\s*=/)
  assert.doesNotMatch(source, /\bdesktop:\s*async\s+action\s*=>/)
})
