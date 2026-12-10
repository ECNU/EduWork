import assert from 'node:assert/strict'
import test from 'node:test'
import fs, { mkdtemp, mkdir, readFile, realpath, writeFile, symlink, rm, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrationIntentStore, readPortableMigrationReceipt } from '../src/first-run-migration-intent.mjs'

test('strict receipt reads distinguish missing, valid foreign and damaged receipts', async t => {
  const target = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-receipt-'))
  t.after(() => rm(target, { recursive: true, force: true }))
  const path = join(target, '.eduwork-migration.json')
  const options = { strict: true, distribution: 'eduwork', sourceRoot: join(target, 'old'), intentId: randomUUID() }
  assert.equal(readPortableMigrationReceipt(target, options), undefined)
  const receipt = { schemaVersion: 2, state: 'imported', distribution: options.distribution, sourceRoot: options.sourceRoot, intentId: options.intentId }
  await writeFile(path, JSON.stringify(receipt))
  assert.deepEqual(readPortableMigrationReceipt(target, options), receipt)
  assert.equal(readPortableMigrationReceipt(target, { ...options, intentId: randomUUID() }), undefined)
  assert.equal(readPortableMigrationReceipt(target, { ...options, distribution: 'other' }), undefined)
  await writeFile(path, '{')
  assert.throws(() => readPortableMigrationReceipt(target, options), /迁移回执无法读取/)
  assert.equal(readPortableMigrationReceipt(target, { ...options, strict: false }), undefined)
})

test('a distribution has one atomic intent and another id cannot remove it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-intent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = migrationIntentStore({ localAppData: root, distribution: 'eduwork', platform: 'win32' })
  assert.equal(store.read(), null)
  const values = { sourceRoot: join(root, 'source'), sourceVersion: '0.4.14', installerVersion: '0.4.15' }
  const results = await Promise.allSettled([store.write(values), store.write(values)])
  const [success] = results.filter(row => row.status === 'fulfilled')
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.deepEqual(store.read(), success.value)
  assert.equal(store.remove(randomUUID()), false)
  assert.deepEqual(store.read(), success.value)
  assert.equal(store.remove(success.value.id), true)
  assert.equal(store.read(), null)
})

test('test roots are isolated; malformed or linked intents cannot auto-import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-intent-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = migrationIntentStore({ localAppData: root, testRoot: join(root, 'fixture'), distribution: 'eduwork', platform: 'win32' })
  assert.equal(migrationIntentStore({ localAppData: '', platform: 'darwin' }), null)
  assert.throws(() => migrationIntentStore({ localAppData: root, distribution: '../other', platform: 'win32' }))
  await mkdir(join(root, 'fixture'), { recursive: true })
  await writeFile(store.path, '{}')
  assert.throws(() => store.read(), /意图/)
  assert.throws(() => store.remove(randomUUID()), /意图/)
  assert.equal(await readFile(store.path, 'utf8'), '{}')
  await rm(store.path)
  await symlink(root, store.path, 'junction')
  assert.throws(() => store.read(), /意图/)
  assert.equal(migrationIntentStore({ localAppData: root, distribution: 'eduwork', platform: 'win32' }).read(), null)
})

test('an active claim excludes other consumers and an exited owner does not block retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-intent-claim-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = migrationIntentStore({ localAppData: root, distribution: 'eduwork', platform: 'win32' })
  const { id } = await store.write({ sourceRoot: join(root, 'source'), sourceVersion: '0.4.14', installerVersion: '0.4.15' })
  const stale = join(store.directory, `eduwork.migration-${id}-2147483647-${randomUUID()}`)
  await writeFile(stale, '')
  const release = await store.claim(id)
  await assert.rejects(readFile(stale), { code: 'ENOENT' })
  await assert.rejects(store.claim(id), /另一个客户端/)
  await release()
  const retry = await store.claim(id)
  assert.equal(store.remove(id), true)
  await retry()
})

for (const [order, claimWins] of [
  ['J1 J2 N1 N2', true],
  ['J1 N1 J2 N2', false],
  ['J1 N1 N2 J2', true],
  ['N1 J1 J2 N2', false],
  ['N1 J1 N2 J2', true],
  ['N1 N2 J1 J2', false],
]) {
  test(`claim and uninstall after an empty pre-scan: ${order}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eduwork-revoke-intent-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const store = migrationIntentStore({ localAppData: root, distribution: 'eduwork', platform: 'win32' })
    const sourceRoot = join(root, 'source')
    const intent = await store.write({ sourceRoot, sourceVersion: '0.4.14', installerVersion: '0.4.15' })
    const data = join(store.directory, 'eduwork-data')
    await writeFile(data, 'installed user data')
    const revoking = join(store.directory, `eduwork.portable-migration.revoking-${process.pid}.json`)
    const readDirectory = fs.readdir
    const activeClaims = async () => (await readDirectory(store.directory))
      .filter(name => name.startsWith(`eduwork.migration-${intent.id}-${process.pid}-`))
    assert.deepEqual(await activeClaims(), []) // N0

    const published = Promise.withResolvers()
    const resumeClaim = Promise.withResolvers()
    t.mock.method(fs, 'readdir', async directory => {
      published.resolve()
      await resumeClaim.promise
      return readDirectory(directory)
    })
    syncBuiltinESMExports()

    let claimResult
    let release
    let error
    try {
      for (const step of order.split(' ')) {
        switch (step) {
          case 'J1':
            claimResult = store.claim(intent.id).then(fn => { release = fn }, failure => { error = failure })
            await Promise.race([published.promise, claimResult])
            assert.equal((await activeClaims()).length, 1)
            break
          case 'J2':
            resumeClaim.resolve()
            await claimResult
            break
          case 'N1':
            // The real NSIS uses a pinned handle for this rename and its rollback.
            await rename(store.path, revoking)
            assert.equal(store.read(), null)
            break
          case 'N2':
            if ((await activeClaims()).length) {
              await rename(revoking, store.path)
            } else {
              await rm(revoking)
              await rm(data)
            }
            break
        }
      }

      if (claimWins) {
        assert.equal(typeof release, 'function')
        assert.equal(error, undefined)
        assert.deepEqual(store.read(), intent)
        assert.equal(await readFile(data, 'utf8'), 'installed user data')
      } else {
        assert.equal(release, undefined)
        assert.match(error?.message, /迁移意图已变更/)
        assert.equal(store.read(), null)
        await assert.rejects(readFile(data), { code: 'ENOENT' })
      }
      await assert.rejects(readFile(revoking), { code: 'ENOENT' })
    } finally {
      resumeClaim.resolve()
      await claimResult
      await release?.()
      t.mock.reset()
      syncBuiltinESMExports()
    }
    assert.deepEqual(await activeClaims(), [])
  })
}
