import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, realpath, writeFile, symlink, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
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
