import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { workspaceStorage } from '../../dsh-plugins/browser-upstream/lib/sidebar-client.js'
import { adaptBrowserStorage, browserStoragePatch as patch } from './browser-storage.mjs'

const runtime = process.env.EDUWORK_DSH040_RUNTIME

test('rejects an unexpected Sidebar build before adapting it', () => {
  assert.throws(() => adaptBrowserStorage(Buffer.from('different build')), /Unexpected DSH Sidebar client/)
})

test('visible webview and Agent use the same stable workspace key', {
  skip: runtime ? false : 'Set EDUWORK_DSH040_RUNTIME to the pinned installation',
}, async () => {
  const dir = join(runtime, 'node_modules', patch.package)
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version, patch.version)
  const source = adaptBrowserStorage(await readFile(join(dir, patch.file)))
  // Exercise the actual resolver from the verified client without mounting its DOM.
  const start = source.indexOf('async function browserWorkspace(')
  const end = source.indexOf('const BROWSER_KIND=', start)
  assert.ok(start >= 0 && end > start)
  const { browserWorkspace } = await import('data:text/javascript,' + encodeURIComponent('export ' + source.slice(start, end)))
  const a = { workspaceId: 'A', defaultEnvironmentId: 'ea', path: '/shared', sessionIds: ['a', 'child'] }
  const b = { workspaceId: 'B', defaultEnvironmentId: 'eb', path: '/shared', sessionIds: ['b'] }
  const list = { getSnapshot: () => ({ phase: 'ready', items: [a, b] }) }
  const controller = new AbortController()
  async function check(id, key) {
    for (const resolve of [workspaceStorage, browserWorkspace]) assert.equal(await resolve(list, id, controller.signal), key)
  }
  await check('a', 'workspace:A')
  await check('b', 'workspace:B')
  await check('child', 'workspace:A')
  a.path = '/moved'
  a.defaultEnvironmentId = 'replacement'
  await check('a', 'workspace:A')
  await check('orphan', 'session:orphan')
  b.sessionIds.push('a')
  await check('a', 'session:a')
  b.workspaceId = ''
  await check('b', 'session:b')
  controller.abort()
  for (const resolve of [workspaceStorage, browserWorkspace]) {
    await assert.rejects(resolve(list, 'b', controller.signal), { name: 'AbortError' })
  }
})
