import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { desktopMigrationNotice, migrationNotice, migrationNoticeRelaunchArgs } from '../src/migration-notice.mjs'
import { desktopPaths } from '../src/desktop-paths.mjs'

test('Windows shows only the two current roots without a receipt and keeps non-Windows locations private', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-current-install-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const appRoot = join(root, 'program/resources/app'), appData = join(root, 'local')
  const opened = [], openPath = async path => { opened.push(path) }
  for (const dataLayout of [undefined, 'portable', 'installed']) {
    const settings = { dataLayout, distribution: 'example', productVersion: '0.4.16', configurationOwnership: 'user', product: '../product', node: '../runtime/node' }
    const paths = desktopPaths({ platform: 'win32', appRoot, appData, settings })
    await Promise.all([appRoot, paths.home].map(path => mkdir(path, { recursive: true })))
    const options = { settings, paths, openPath, platform: 'win32' }
    const notice = desktopMigrationNotice(options)
    const programDir = join(root, 'program')
    const dataDir = dataLayout === 'installed' ? join(appData, 'EduWork/example') : join(programDir, 'data/example-electron')
    const expected = { available: false, dismissed: false, showOnStartup: false, dataLayout: dataLayout ?? 'portable', programDir, dataDir }
    assert.deepEqual(await notice('migration-notice-status'), expected)
    if (dataLayout === 'installed') {
      await writeFile(join(dataDir, '.eduwork-migration.json'), '{')
      assert.deepEqual(await notice('migration-notice-status'), expected)
    }
    for (const key of ['program', 'data']) assert.deepEqual(await notice('open-migration-directory', key), expected)
    assert.match((await notice('open-migration-directory', 'legacy')).error, /迁移记录/)
    await assert.rejects(notice('open-migration-directory', root), /未知的迁移目录/)
    for (const platform of ['darwin', 'linux']) {
      const unsupported = desktopMigrationNotice({ ...options, platform })
      assert.deepEqual(await unsupported('migration-notice-status'), { available: false, dismissed: false, showOnStartup: false })
      await unsupported('open-migration-directory', 'program')
    }
    assert.deepEqual(opened.splice(0), [programDir, dataDir])
  }
})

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
  assert.deepEqual(await status(), { available: true, dataLayout: 'installed', dismissed: false, showOnStartup: true, createdAt: receipt.createdAt, sourceVersion: receipt.sourceVersion,
    programDir, dataDir, legacyDir, legacyExists: true, workspacesMoved: receipt.workspacesMoved, workspacesMissing: receipt.workspacesMissing,
    workspacesMovedTotal: 1, workspacesMissingTotal: 1, workspacesDetailFile: '', workspacesDetailUnavailable: false })
  const versioned = async (productVersion, args = startupArgs) =>
    (await migrationNotice({ ...options, startupArgs: args, productVersion })('migration-notice-status')).sameVersion
  assert.equal(await versioned(receipt.sourceVersion), true)
  assert.equal(await versioned('0.4.16'), false)
  assert.equal(await versioned('0.4.17', []), undefined)
  const workspacesMoved = Array.from({ length: 101 }, (_, id) => ({ id: String(id), from: join(legacyDir, String(id)), to: join(dataDir, String(id)) }))
  const workspacesMissing = Array.from({ length: 4200 }, (_, id) => ({ id: String(id), path: join(legacyDir, `missing-${id}`) }))
  await saveReceipt({ workspacesFile: '.eduwork-migration-workspaces.json', workspacesMovedCount: workspacesMoved.length, workspacesMissingCount: workspacesMissing.length,
    workspacesMoved: [], workspacesMissing: [] })
  const workspaceFile = join(dataDir, '.eduwork-migration-workspaces.json')
  const checkDetails = async (detailUnavailable, moved = [], missing = []) => {
    const value = await status()
    assert.equal(value.available, true)
    assert.equal(value.workspacesDetailFile, workspaceFile)
    assert.equal(value.workspacesDetailUnavailable, detailUnavailable)
    assert.equal(value.workspacesMovedTotal, 101)
    assert.equal(value.workspacesMissingTotal, 4200)
    assert.deepEqual(value.workspacesMoved, moved)
    assert.deepEqual(value.workspacesMissing, missing)
  }
  await checkDetails(true)
  const detail = { schemaVersion: 1, workspacesMoved, workspacesMissing }
  await writeFile(workspaceFile, JSON.stringify(detail))
  await checkDetails(false, workspacesMoved.slice(0, 100), workspacesMissing.slice(0, 100))
  await writeFile(workspaceFile, JSON.stringify({ ...detail, workspacesMissing: workspacesMissing.slice(1) }))
  await checkDetails(true)
  await writeFile(workspaceFile, JSON.stringify({ ...detail, workspacesMoved: [...workspacesMoved.slice(0, -1), {}] }))
  await checkDetails(true)
  await writeFile(workspaceFile, 'x'.repeat(16 * 1024 * 1024 + 1))
  await checkDetails(true)
  for (const target of ['program', 'data', 'legacy']) {
    const value = await notice('open-migration-directory', target)
    assert.equal(value.error, undefined)
    assert.equal(value.workspacesDetailUnavailable, true)
  }
  assert.deepEqual(opened.splice(0), [programDir, dataDir, legacyDir])
  await saveReceipt()
  assert.equal((await migrationNotice(options)('migration-notice-status')).showOnStartup, false)
  // Manual import has no intent ID and still gets a notice on its own relaunch.
  await saveReceipt({ intentId: undefined })
  const manualArgs = migrationNoticeRelaunchArgs(args, { ...receipt, intentId: undefined })
  assert.equal((await migrationNotice({ ...options, startupArgs: manualArgs })('migration-notice-status')).showOnStartup, true)
  assert.equal(await versioned(receipt.sourceVersion, manualArgs), undefined)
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

test('migration-workspaces tolerates Windows casing differences between dataDir and receipt paths', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-notice-case-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const programDir = join(root, 'Program'), dataDir = join(root, 'Data'), legacyDir = join(root, 'Legacy')
  await Promise.all([programDir, dataDir, legacyDir].map(path => mkdir(path)))
  const from = join(legacyDir, 'Workspaces', 'Demo'), to = join(dataDir, 'workspaces', 'Demo')
  await writeFile(join(dataDir, '.eduwork-migration.json'), JSON.stringify({
    schemaVersion: 2, state: 'imported', distribution: 'eduwork', sourceRoot: legacyDir, sourceVersion: '0.5.0',
    createdAt: '2026-12-31T00:00:00.000Z', workspacesMoved: [{ id: 'demo', from, to }], workspacesMissing: [],
  }))
  const notice = migrationNotice({ dataLayout: 'installed', distribution: 'eduwork', programDir, dataDir: dataDir.toLowerCase() })
  const result = await notice('migration-workspaces')
  assert.deepEqual(result.moves, [{ from, to }])
})
