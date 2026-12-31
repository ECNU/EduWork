import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { json, readInputs } from './check.mjs'
import { desktopAdapterManifest040, isolateTrialCredentials040 } from './desktop-adapters.mjs'

const plugin = path => new URL('../../dsh-plugins/' + path, import.meta.url)
const { lock, packageLock } = await readInputs()
const receipt = { source: 'npm-lock', dshCommit: lock.commit, dshVersion: lock.packageVersion,
  packageLockSHA256: lock.runtime.npm.packageLockSHA256 }

test('trial adapters use exact locked peers without modifying the source', async () => {
  for (const name of ['credentials-native', 'desktop-boundary', 'desktop-services', 'desktop-directory-flow']) {
    const source = await json(plugin(name + '/package.json'))
    const pristine = structuredClone(source)
    const manifest = await desktopAdapterManifest040(source, receipt)
    assert.equal(manifest.private, true)
    for (const [peer, version] of Object.entries(manifest.peerDependencies ?? {})) {
      assert.equal(version, packageLock.packages['node_modules/' + peer].version)
    }
    assert.deepEqual(source, pristine)
  }
})

test('trial adapters reject unrelated plugins, peer drift and non-candidate receipts', async () => {
  const source = await json(plugin('credentials-native/package.json'))
  await assert.rejects(desktopAdapterManifest040({ ...source, name: '@eduwork/dsh-mail' }, receipt))
  await assert.rejects(desktopAdapterManifest040({ ...source, peerDependencies: {} }, receipt))
  for (const key of Object.keys(receipt)) {
    await assert.rejects(desktopAdapterManifest040(source, { ...receipt, [key]: 'other' }))
  }
})

test('trial credentials disable ambient resolution and reject changed adapter code', async () => {
  const source = await readFile(plugin('credentials-native/lib/index.js'), 'utf8')
  const result = isolateTrialCredentials040(source)
  assert.match(result, /ambient\(\) \{ return undefined \}/)
  assert.match(result, /await callNativeBridge/)
  assert.doesNotMatch(result, /launchEnvironment|process\.env/)
  assert.throws(() => isolateTrialCredentials040(source + ' '), /Review the credential adapter/)
})
