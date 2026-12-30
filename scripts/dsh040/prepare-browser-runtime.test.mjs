import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { candidate, inspectPlugin, json, readInputs } from './check.mjs'
import { checkBrowserExtras, prepareBrowserRuntime } from './prepare-browser-runtime.mjs'

test('browser extras pin original npm tarballs without replacing the Web lock', async () => {
  const rows = await json(join(candidate, 'browser-extras.json'))
  const { packageLock } = await readInputs()
  checkBrowserExtras(rows, packageLock)
  for (const changes of [{ name: '../other' }, { version: '0.4.1' }, { integrity: '' }, { resolved: 'file:local.tgz' }]) {
    const invalid = structuredClone(rows)
    Object.assign(invalid[0], changes)
    assert.throws(() => checkBrowserExtras(invalid, packageLock))
  }
  packageLock.packages['node_modules/' + rows[1].name] = {}
  assert.throws(() => checkBrowserExtras(rows, packageLock), /Refusing to replace/)
})

test('a browser assembly cannot write under the Web Runtime, including through a directory link', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-browser-scope-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const source = await mkdtemp(join(root, 'web-'))
  await symlink(source, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const parent of [source, join(root, 'alias')]) {
    await assert.rejects(prepareBrowserRuntime(source, join(parent, 'out')), /outside the Web Runtime/)
  }
})

const runtime = process.env.EDUWORK_DSH040_RUNTIME
test('browser candidates distinguish a missing optional provider from an incompatible Web peer', { skip: !runtime }, async () => {
  const { satisfies } = createRequire(import.meta.url)(resolve(runtime, 'node_modules/semver'))
  for (const [name, missing] of [
    ['tool-browser', ['playwright-core']],
    ['browser-upstream', ['@chatecnu-work/dsh-tool-browser', '@deepseek-ai/dsh-browser-use',
      '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp', '@deepseek-ai/dsh-experimental-browser-use-runtime']],
  ]) {
    const manifest = await json(new URL('../../dsh-plugins/' + name + '/package.json', import.meta.url))
    const result = await inspectPlugin(runtime, manifest)
    assert.equal(result.admission, 'satisfied')
    assert.deepEqual(result.peers.filter(p => p.status === 'missing').map(p => p.name).sort(), missing)
    for (const peer of result.peers) {
      assert.equal(peer.status, missing.includes(peer.name) ? 'missing' : 'satisfied', peer.name)
      if (!peer.name.startsWith('@deepseek-ai/dsh-')) continue
      for (const version of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.3', '0.4.0']) {
        assert.equal(satisfies(version, peer.range, { includePrerelease: true }), version === '0.4.0-rc.2', peer.name)
      }
    }
  }
})

test('the browser assembly refuses to overwrite an existing target', { skip: !runtime }, async t => {
  const existing = await mkdtemp(join(tmpdir(), 'eduwork-browser-existing-'))
  t.after(() => rm(existing, { recursive: true, force: true, maxRetries: 5 }))
  const marker = join(existing, 'keep')
  await writeFile(marker, 'keep')
  await assert.rejects(prepareBrowserRuntime(resolve(runtime), existing), { code: 'EEXIST' })
  assert.equal(await readFile(marker, 'utf8'), 'keep')
})
