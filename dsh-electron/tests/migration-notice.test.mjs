import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { migrationNotice, migrationNoticeRelaunchArgs } from '../src/migration-notice.mjs'

test('installed migration information is scoped to a valid receipt and dismissal key', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-migration-notice-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const programDir = join(root, 'program'), dataDir = join(root, 'data'), legacyDir = join(root, 'legacy')
  await Promise.all([programDir, dataDir, legacyDir].map(path => mkdir(path)))
  const opened = []
  const options = { dataLayout: 'installed', distribution: 'eduwork', programDir, dataDir, openPath: async path => { opened.push(path) } }
  const receipt = { schemaVersion: 2, state: 'imported', distribution: 'eduwork', sourceRoot: legacyDir, sourceVersion: '0.4.15',
    createdAt: '2026-12-05T01:00:00Z', intentId: '1fa4bc21-d77e-4033-84e2-b5fac108bb94',
    workspacesMoved: [{ id: 'internal', from: join(legacyDir, 'workspaces', 'internal'), to: join(dataDir, 'workspaces', 'internal') }],
    workspacesMissing: [{ id: 'missing', path: join(legacyDir, 'workspaces', 'missing') }] }
  const args = ['--update-health-file', join(root, 'update-health.json')]
  const startupArgs = migrationNoticeRelaunchArgs(args, receipt)
  assert.deepEqual(migrationNoticeRelaunchArgs(startupArgs), args)
  const startupOptions = { ...options, startupArgs }
  const notice = migrationNotice(startupOptions)
  const status = () => notice('migration-notice-status')
  const saveReceipt = changes => writeFile(join(dataDir, '.eduwork-migration.json'), JSON.stringify({ ...receipt, ...changes }))
  assert.equal((await status()).available, false)
  for (const changes of [{ distribution: 'other' }, { state: 'kept' }, { sourceRoot: 'relative' }, { workspacesMoved: [{}] }]) {
    await saveReceipt(changes)
    assert.equal((await status()).available, false)
  }
  await saveReceipt()
  assert.equal((await migrationNotice({ ...options, dataLayout: 'portable' })('migration-notice-status')).available, false)
  assert.deepEqual(await status(), { available: true, dismissed: false, showOnStartup: true, createdAt: receipt.createdAt, sourceVersion: receipt.sourceVersion,
    programDir, dataDir, legacyDir, legacyExists: true, workspacesMoved: receipt.workspacesMoved, workspacesMissing: receipt.workspacesMissing })
  await saveReceipt({ workspacesFile: '.eduwork-migration-workspaces.json', workspacesMovedCount: 1, workspacesMissingCount: 1,
    workspacesMoved: [], workspacesMissing: [] })
  assert.equal((await status()).available, true)
  assert.deepEqual((await status()).workspacesMissing, [])
  const workspaceFile = join(dataDir, '.eduwork-migration-workspaces.json')
  await writeFile(workspaceFile, JSON.stringify({ schemaVersion: 1, workspacesMoved: receipt.workspacesMoved, workspacesMissing: receipt.workspacesMissing }))
  assert.deepEqual((await status()).workspacesMissing, receipt.workspacesMissing)
  await writeFile(workspaceFile, 'x'.repeat(16 * 1024 * 1024 + 1))
  assert.equal((await status()).available, true)
  assert.deepEqual((await status()).workspacesMissing, [])
  await saveReceipt()
  assert.equal((await migrationNotice(options)('migration-notice-status')).showOnStartup, false)
  // Manual import has no intent ID and still gets a notice on its own relaunch.
  await saveReceipt({ intentId: undefined })
  const manualArgs = migrationNoticeRelaunchArgs(args, { ...receipt, intentId: undefined })
  assert.equal((await migrationNotice({ ...options, startupArgs: manualArgs })('migration-notice-status')).showOnStartup, true)
  await saveReceipt()
  const dismissed = await notice('dismiss-migration-notice')
  assert.equal(dismissed.dismissed, true)
  assert.equal(dismissed.showOnStartup, false)
  const marker = JSON.parse(await readFile(join(dataDir, 'data/state/migration-notice-dismissed.json'), 'utf8'))
  assert.deepEqual(marker, { schemaVersion: 1, receiptKey: createHash('sha256').update([legacyDir, receipt.createdAt, receipt.intentId].join('|')).digest('hex') })
  assert.equal((await migrationNotice(startupOptions)('migration-notice-status')).showOnStartup, false)
  await saveReceipt({ createdAt: '2026-12-05T02:00:00Z' })
  assert.equal((await status()).dismissed, false)
  await saveReceipt({ intentId: '3db9fe37-4693-4923-bf48-1696df29b326' })
  assert.equal((await status()).dismissed, false)
  assert.equal((await status()).showOnStartup, false)
  const unnormalized = migrationNotice({ ...options, programDir: `${programDir}${sep}.${sep}` })
  assert.equal((await unnormalized('open-migration-directory', 'program')).error, undefined)
  for (const target of ['program', 'data', 'legacy']) assert.equal((await notice('open-migration-directory', target)).error, undefined)
  await assert.rejects(notice('open-migration-directory', legacyDir), /未知的迁移目录/)
  await rename(legacyDir, join(root, 'moved'))
  assert.equal((await status()).legacyExists, false)
  assert.match((await notice('open-migration-directory', 'legacy')).error, /已移除或移动/)
  await symlink(join(root, 'moved'), legacyDir, 'junction')
  assert.equal((await status()).legacyExists, false)
  assert.match((await notice('open-migration-directory', 'legacy')).error, /包含链接/)
  assert.deepEqual(opened, [programDir, programDir, dataDir, legacyDir])
  const stateDir = join(dataDir, 'data/state')
  await rename(stateDir, join(dataDir, 'data/previous-state'))
  await writeFile(stateDir, 'blocks dismissal I/O')
  assert.equal((await status()).available, true)
  assert.equal((await status()).showOnStartup, false)
})
