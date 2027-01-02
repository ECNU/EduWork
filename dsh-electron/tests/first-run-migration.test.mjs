import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { migrationProgressPage } from '../src/first-run-progress.mjs'
import { firstRunPendingSync } from '../src/first-run.mjs'
import { migrationIntentStore } from '../src/first-run-migration-intent.mjs'
import { migrationNotice, migrationNoticeRelaunchArgs } from '../src/migration-notice.mjs'

const semver = pathToFileURL(createRequire(new URL('../../scripts/electron-builder/package.json', import.meta.url)).resolve('semver')).href
const hook = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === 'semver' && context.parentURL?.endsWith('/first-run-migration.mjs') ? semver : specifier, context)
} })
const { installedMigrationDialogs, installedMigrationIntent, resolveInstalledMigration } = await import('../src/first-run-migration.mjs')
hook.deregister()

async function fixture(t) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-migration-decision-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const targetRoot = join(base, 'installed')
  const intent = { id: 'intent', distribution: 'eduwork', sourceRoot: join(base, 'old'), sourceVersion: '0.4.14', installerVersion: '0.4.15' }
  const receipt = { schemaVersion: 2, state: 'imported', intentId: intent.id, distribution: intent.distribution, sourceRoot: intent.sourceRoot }
  const events = []
  const options = { targetRoot, version: '0.4.15', intent, store: { read: () => intent, claim: async () => () => {}, remove: id => { events.push(['remove', id]); return true } },
    inspect: async () => ({ root: intent.sourceRoot, version: intent.sourceVersion }),
    useProgress: async run => { events.push('progress'); return run(() => {}) },
    importSource: async args => { events.push(['import', args.intentId]); return receipt },
    createTarget: async () => { events.push('create-target') },
    confirmImport: async () => true,
    conflict: async () => { events.push('conflict'); return false },
    failed: async error => events.push(['error', error.message]),
  }
  return { targetRoot, intent, receipt, events, options }
}

test('only an installed Windows client checks for an intent; IO errors still block startup', () => {
  const denied = () => { throw Object.assign(Error('access denied'), { code: 'EACCES' }) }
  assert.equal(installedMigrationIntent({ platform: 'win32', dataLayout: undefined, openStore: denied }), undefined)
  assert.equal(installedMigrationIntent({ platform: 'darwin', dataLayout: 'installed', openStore: denied }), undefined)
  assert.equal(installedMigrationIntent({ platform: 'win32', dataLayout: 'installed', openStore: () => ({ read: () => null }) }), undefined)
  const error = installedMigrationIntent({ platform: 'win32', dataLayout: 'installed', openStore: () => ({ read: denied }) }).error
  assert.equal(error.code, 'EACCES')
})

test('installed startup quarantines invalid intent and uses its existing data without importing', async t => {
  const { targetRoot, intent: { sourceRoot, distribution } } = await fixture(t)
  const platform = 'win32', dataLayout = 'installed', testRoot = join(targetRoot, '..')
  const store = migrationIntentStore({ testRoot, distribution, platform })
  await mkdir(sourceRoot)
  await mkdir(targetRoot)
  await writeFile(join(sourceRoot, 'existing'), 'portable')
  await writeFile(join(targetRoot, 'existing'), 'installed')
  await writeFile(store.path, '{}')
  assert.ok(installedMigrationIntent({ testRoot, distribution, platform, dataLayout, isolateInvalid: false }).error)
  assert.equal(await readFile(store.path, 'utf8'), '{}')
  assert.equal(installedMigrationIntent({ testRoot, distribution, platform, dataLayout }), undefined)
  assert.equal(firstRunPendingSync({ platform, dataLayout, userRoot: targetRoot }), false)
  const backup = (await readdir(testRoot)).find(name => /^eduwork\.portable-migration\.invalid-\d+.*\.json$/.test(name))
  assert.equal(await readFile(join(testRoot, backup), 'utf8'), '{}')
  assert.equal(await readFile(join(sourceRoot, 'existing'), 'utf8'), 'portable')
  assert.equal(await readFile(join(targetRoot, 'existing'), 'utf8'), 'installed')
  assert.deepEqual(await readdir(sourceRoot), ['existing'])
  assert.deepEqual(await readdir(targetRoot), ['existing'])
})

test('an empty target imports exactly the validated source with progress before removing the matching intent', async t => {
  const { options, events } = await fixture(t)
  assert.equal((await resolveInstalledMigration(options)).action, 'imported')
  assert.deepEqual(events, ['progress', ['import', 'intent'], ['remove', 'intent']])
})

test('only matching Setup consent can skip the installed fallback, and cancellation withdraws just this intent', async t => {
  const { options, intent, events } = await fixture(t)
  const digest = row => createHash('sha256').update(JSON.stringify(row) + '\n').digest('hex')
  for (const approval of [undefined, digest({ ...intent, id: 'other' }), digest({ ...intent, sourceVersion: '0.4.12' })]) {
    const { confirmImport } = installedMigrationDialogs(async dialog => {
      assert.deepEqual(dialog.buttons, ['迁移并打开', '暂不迁移'])
      assert.equal(dialog.message, '将便携版的会话、附件、设置和登录凭据复制到安装版，然后打开安装版？')
      assert.equal(dialog.detail, '安装版已有数据不会自动合并。迁移成功后请从桌面或开始菜单打开安装版。取消后仍可从原入口使用便携版，原便携目录会保留。')
      assert.equal(dialog.defaultId, 1)
      assert.equal(dialog.cancelId, 1)
      return { response: dialog.cancelId }
    })
    assert.equal((await resolveInstalledMigration({ ...options, approval, confirmImport })).action, 'cancel')
    assert.deepEqual(events.splice(0), [['remove', 'intent']])
  }
  const result = await resolveInstalledMigration({ ...options, approval: digest(intent),
    confirmImport: () => assert.fail('already confirmed in Setup') })
  assert.equal(result.action, 'imported')
})

test('changing a claimed intent under the same ID cannot import or withdraw the replacement', async t => {
  for (const choice of [true, false]) {
    const { options, intent, events } = await fixture(t)
    options.failed = async (error, context) => { events.push(['failed', error.message, context.canAbandon]) }
    const result = await resolveInstalledMigration({ ...options, confirmImport: async () => {
      options.store.read = () => ({ ...intent, sourceVersion: '0.4.13' })
      return choice
    } })
    assert.equal(result.action, 'cancel')
    assert.deepEqual(events, [['failed', '迁移意图已变更，请退出后重试', false]])
  }
})

test('an installed downgrade or changed source cannot import or clear the intent', async t => {
  const { options, events } = await fixture(t)
  assert.equal((await resolveInstalledMigration({ ...options, version: '0.4.14' })).action, 'cancel')
  assert.equal((await resolveInstalledMigration({ ...options, inspect: async () => ({ root: options.intent.sourceRoot, version: '0.4.15' }) })).action, 'cancel')
  assert.deepEqual(events.map(entry => entry[0]), ['error', 'error'])
})

test('existing data is untouched on keep or cancel; only keep removes the intent', async t => {
  const { options, targetRoot, events } = await fixture(t)
  await mkdir(targetRoot)
  await writeFile(join(targetRoot, 'existing'), 'unchanged')
  assert.equal((await resolveInstalledMigration(options)).action, 'cancel')
  assert.equal((await resolveInstalledMigration({ ...options, conflict: async () => true })).action, 'relaunch')
  assert.deepEqual(events, ['conflict', ['remove', 'intent']])
  assert.deepEqual(await readdir(targetRoot), ['existing'])
  assert.equal(await readFile(join(targetRoot, 'existing'), 'utf8'), 'unchanged')
})

test('a nonempty target created during copy follows the same decision; never merges', async t => {
  const { options, targetRoot, events } = await fixture(t)
  const importSource = async () => {
    await mkdir(targetRoot)
    await writeFile(join(targetRoot, 'racer'), 'existing')
    throw Error('activation failed')
  }
  assert.equal((await resolveInstalledMigration({ ...options, importSource })).action, 'cancel')
  assert.deepEqual(events, ['progress', 'conflict'])
  assert.deepEqual(await readdir(targetRoot), ['racer'])
})

test('keep clears the intent even when writing the notice dismissal fails; the next startup shows history only in settings', async t => {
  const { targetRoot, receipt, options, events } = await fixture(t)
  const startup = { platform: 'win32', dataLayout: 'installed', distribution: 'eduwork', testRoot: join(targetRoot, '..') }
  const store = migrationIntentStore(startup)
  await store.write(options.intent)
  const marker = join(targetRoot, 'data/state/migration-notice-dismissed.json')
  await mkdir(marker, { recursive: true })
  const createdAt = '2026-11-20T01:00:00Z'
  const historical = JSON.stringify({ ...receipt, intentId: 'older', sourceVersion: '0.4.13', createdAt })
  const receiptPath = join(targetRoot, '.eduwork-migration.json')
  await writeFile(receiptPath, historical)
  const noticeOptions = { dataLayout: startup.dataLayout, dataDir: targetRoot, programDir: join(targetRoot, '..', 'program'), distribution: startup.distribution }
  await assert.rejects(migrationNotice(noticeOptions)('dismiss-migration-notice'), { code: /^(EPERM|EISDIR|EEXIST)$/ })
  const result = await resolveInstalledMigration({ ...options, ...installedMigrationIntent(startup),
    conflict: async () => { events.push('keep'); return true }, finish: () => assert.fail('no new import') })
  assert.deepEqual(result, { action: 'relaunch' })
  assert.deepEqual(events, ['keep'])
  await assert.rejects(readFile(store.path), { code: 'ENOENT' })
  assert.equal(installedMigrationIntent(startup), undefined)
  assert.equal(firstRunPendingSync({ ...startup, userRoot: targetRoot }), false)
  const startupArgs = migrationNoticeRelaunchArgs([], result.receipt)
  const status = await migrationNotice({ ...noticeOptions, startupArgs })('migration-notice-status')
  assert.equal(status.createdAt, createdAt)
  assert.equal(status.available, true)
  assert.equal(status.dismissed, false)
  assert.equal(status.showOnStartup, false)
  assert.equal(await readFile(receiptPath, 'utf8'), historical)
})

test('activation receipt resumes only the same intent and removes its interrupted progress marker', async t => {
  const { options, targetRoot, receipt, events } = await fixture(t)
  await mkdir(targetRoot)
  const progress = join(targetRoot, '.eduwork-import-progress.json')
  await writeFile(progress, 'synthetic progress')
  await writeFile(join(targetRoot, '.eduwork-migration.json'), JSON.stringify({ ...receipt, intentId: 'older' }))
  assert.equal((await resolveInstalledMigration(options)).action, 'cancel')
  assert.equal(await readFile(progress, 'utf8'), 'synthetic progress')
  await writeFile(join(targetRoot, '.eduwork-migration.json'), JSON.stringify(receipt))
  const result = await resolveInstalledMigration({ ...options, inspect: () => assert.fail('source not required after activation') })
  assert.deepEqual(result, { action: 'imported', receipt })
  assert.deepEqual(events, ['conflict', ['remove', 'intent']])
  await assert.rejects(readFile(progress), { code: 'ENOENT' })
})

test('progress is a labeled native control without a value before copy and after final verification starts', () => {
  const initial = migrationProgressPage(), copying = migrationProgressPage({ copied: 3, total: 4 }), verifying = migrationProgressPage({ copied: 4, total: 4 })
  assert.match(initial, /default-src 'none'; style-src 'unsafe-inline'/)
  assert.match(initial, /<label id="status" for="progress"><span aria-live="polite">正在检查原有数据…<\/span><span><\/span><\/label>\s*<progress id="progress"><\/progress>/)
  assert.match(initial, /原便携目录保持不变，完成后将自动打开工作台。/)
  assert.match(migrationProgressPage(undefined, true), /<body data-ds-dark-theme>/)
  assert.match(initial, /<body>/)
  assert.match(copying, /正在复制文件<\/span><span>3 \/ 4<\/span><\/label>\s*<progress id="progress" max="4" value="3">/)
  assert.match(verifying, /正在校验迁移完整性…/)
  assert.doesNotMatch(verifying, /value=/)
  assert.doesNotMatch(verifying, /4 \/ 4/)
})

test('an occupied target defaults to exiting for review, with keeping existing data opt-in', async () => {
  let response = 1
  const { conflict } = installedMigrationDialogs(async options => {
    assert.equal(options.title, '安装版已有数据')
    assert.match(options.message, /不会自动覆盖或合并/)
    assert.match(options.detail, /打开旧便携版取消本次迁移/)
    assert.deepEqual(options.buttons, ['保留现有安装版', '退出以便核对'])
    assert.equal(options.defaultId, 1)
    assert.equal(options.cancelId, 1)
    return { response }
  })
  assert.equal(await conflict(), false)
  response = 0
  assert.equal(await conflict(), true)
})

test('migration failure explains data safety and the next recovery action', async () => {
  let dialog
  const { failed } = installedMigrationDialogs(async options => { dialog = options; return {} })
  assert.equal(await failed(new Error('目标目录不可写'), {
    canAbandon: true,
    intent: { sourceRoot: 'C:\\portable', sourceVersion: '0.4.14', installerVersion: '0.4.15' },
    targetRoot: 'C:\\installed',
  }), 'retry')
  assert.equal(dialog.message, '迁移未完成，原便携目录未修改。')
  assert.equal(dialog.detail, '目标目录不可写\n\n来源：C:\\portable\n目标：C:\\installed\n版本：旧版 0.4.14，当前安装版 未知，迁移要求至少 0.4.15\n\n迁移记录仍保留。退出后可以重新打开安装版重试，也可以放弃本次迁移并打开安装版。原便携目录保持原样。')
  assert.deepEqual(dialog.buttons, ['退出并稍后重试', '放弃迁移并打开安装版'])
})

test('closing a failed migration dialog keeps the recovery record', async () => {
  let dialog
  const { failed } = installedMigrationDialogs(async options => { dialog = options; return { response: options.cancelId } })
  assert.equal(await failed(new Error('目标目录不可写'), {
    canAbandon: true,
    intent: { sourceRoot: 'C:\\portable', sourceVersion: '0.4.14', installerVersion: '0.4.15' },
    targetRoot: 'C:\\installed',
    version: '0.4.16',
  }), 'retry')
  assert.equal(dialog.cancelId, 0)
  assert.equal(dialog.defaultId, 0)
})

test('a stable failed migration can be abandoned and starts a fresh installed layout', async t => {
  const { options, events } = await fixture(t)
  options.importSource = async () => { throw Error('目标目录不可写') }
  options.failed = async (error, context) => {
    events.push(['failed', error.message, context.canAbandon])
    return context.canAbandon ? 'abandon' : 'retry'
  }
  const result = await resolveInstalledMigration(options)
  assert.deepEqual(result, { action: 'fresh' })
  assert.deepEqual(events, ['progress', ['failed', '目标目录不可写', true], 'create-target', ['remove', 'intent']])
})

test('a migration that never obtains a stable claim cannot be abandoned', async t => {
  const { options, events } = await fixture(t)
  options.store.claim = async () => { throw Error('另一个客户端正在处理迁移，请稍后重试') }
  options.failed = async (error, context) => {
    events.push(['failed', error.message, context.canAbandon])
    return 'abandon'
  }
  assert.deepEqual(await resolveInstalledMigration(options), { action: 'cancel' })
  assert.deepEqual(events, [['failed', '另一个客户端正在处理迁移，请稍后重试', false]])
})

test('a concurrent intent change prevents abandoning a failed migration', async t => {
  const { options, events } = await fixture(t)
  options.importSource = async () => { throw Error('复制校验失败') }
  options.failed = async (error, context) => {
    events.push(['failed', error.message, context.canAbandon])
    if (context.canAbandon) {
      options.store.read = () => ({ ...options.intent, sourceVersion: '0.4.13' })
      return 'abandon'
    }
    return 'retry'
  }
  assert.deepEqual(await resolveInstalledMigration(options), { action: 'cancel' })
  assert.deepEqual(events, [
    'progress',
    ['failed', '复制校验失败', true],
    ['failed', '迁移意图已变更，请退出后重试', false],
  ])
})
