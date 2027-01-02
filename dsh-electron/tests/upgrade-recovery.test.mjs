import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { desktopPaths } from '../src/desktop-paths.mjs'
import {
  beginUpgrade, cleanupUpgradeBackup, previewUpgradeCleanup, previewUpgradeProtection,
  previewUpgradeRestore, protectUpgrade, readUpgradeState, restoreUpgrade,
} from '../src/upgrade-recovery.mjs'

const put = async (path, data) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, data) }
const read = path => readFile(path, 'utf8')
const table = (name, version) => JSON.stringify({ unit: { name, version }, tables: {} })
async function fixture(t, platform = 'win32', dataLayout = 'installed') {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'upgrade-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const distribution = 'eduwork'
  const paths = desktopPaths({ platform, appRoot: join(base, 'app/resources/app'),
    appData: join(base, 'profile'), settings: { distribution, dataLayout, node: 'node', product: 'product' } })
  const workspace = join(paths.home, 'storages/workspace.json')
  const session = join(paths.home, 'sessions/thread/log.zstd')
  await put(workspace, table('workspace', 2))
  await put(session, 'old')
  return { paths, workspace, session, options: { paths, distribution, isOffline: async () => true } }
}

test('synchronous preflight distinguishes a verified backup, a failed start and a ready desktop', async t => {
  const { paths, options, workspace } = await fixture(t)
  const status = () => readUpgradeState({ paths, distribution: options.distribution })
  assert.equal(status(), 'none')
  await assert.rejects(readdir(join(dirname(paths.home), 'upgrade-0.4')), { code: 'ENOENT' })
  await protectUpgrade(options)
  assert.equal(status(), 'protected')
  const markReady = await beginUpgrade(options)
  await put(workspace, table('workspace', 3))
  await put(join(paths.logs, 'desktop-start.json'), JSON.stringify({ shell: 'electron', dshVersion: '0.4.0-rc.2' }))
  assert.equal(status(), 'started')
  await markReady()
  assert.equal(status(), 'ready')
  await assert.rejects(beginUpgrade(options), /已开始/)
  const { token } = await previewUpgradeRestore(options)
  await restoreUpgrade({ ...options, token })
  assert.equal(status(), 'restored')
  await protectUpgrade(options)
  assert.equal(status(), 'protected')
  await assert.rejects(markReady(), /变化|结束/)
  assert.equal(status(), 'protected')
})

test('a missing or linked pointer and damaged lifecycle records cannot authorize startup', async t => {
  const { options, paths } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  const folder = dirname(backup), pointer = join(dirname(paths.home), 'upgrade-0.4/current.json')
  const markReady = await beginUpgrade(options)
  const record = join(folder, 'receipt.json'), receipt = await read(record)
  await put(record, '{}')
  assert.throws(() => readUpgradeState(options), /校验/)
  await put(record, receipt)
  await markReady()
  assert.throws(() => readUpgradeState({ ...options, distribution: 'other' }), /校验/)
  await rename(backup, join(folder, 'moved'))
  assert.throws(() => readUpgradeState(options), /缺失/)
  await rename(join(folder, 'moved'), backup)
  const ready = join(folder, 'ready')
  await put(ready, 'broken')
  assert.throws(() => readUpgradeState(options), /校验/)
  await rm(pointer)
  assert.equal(readUpgradeState(options), 'unknown')
  await mkdir(join(dirname(pointer), 'restoring'))
  assert.equal(readUpgradeState(options), 'restoring')
  await assert.rejects(previewUpgradeRestore(options), /缺失/)
  await symlink(folder, pointer, 'junction')
  assert.throws(() => readUpgradeState(options), /校验|链接/)
  await assert.rejects(protectUpgrade(options), /校验|链接/)
})

test('a missing predecessor cannot turn a later backup into a first generation', async t => {
  const { options, session } = await fixture(t)
  await protectUpgrade(options)
  await put(session, 'edited')
  const { backup } = await protectUpgrade(options)
  await (await beginUpgrade(options))()
  const path = join(dirname(backup), 'receipt.json')
  const receipt = JSON.parse(await read(path))
  for (const parent of [undefined, null]) {
    await put(path, JSON.stringify({ ...receipt, parent }))
    assert.throws(() => readUpgradeState(options), /校验/)
    await assert.rejects(previewUpgradeCleanup(options), /校验/)
  }
})

test('the first verified copy survives a partially upgraded registry and never follows later writes', async t => {
  const { session, workspace, options } = await fixture(t)
  const original = await protectUpgrade(options)
  await put(workspace, table('workspace', 3))
  await put(session, 'later')
  const again = await protectUpgrade(options)
  assert.equal(again.backup, original.backup)
  assert.equal(await read(join(again.backup, 'dsh/sessions/thread/log.zstd')), 'old')
  assert.equal(await read(join(again.backup, 'dsh/storages/workspace.json')), table('workspace', 2))
  assert.equal(await read(session), 'later')
  assert.equal(await read(workspace), table('workspace', 3))
})

test('empty profiles are skipped and foreign, damaged or already upgraded homes never become a baseline', async t => {
  const { paths, workspace, options } = await fixture(t)
  await assert.rejects(protectUpgrade({ ...options, isOffline: undefined }), /退出/)
  const owner = join(paths.home, '.eduwork-desktop-home.json')
  await put(owner, JSON.stringify({ schemaVersion: 1, shell: 'electron', distribution: 'another' }))
  await assert.rejects(protectUpgrade(options), /another desktop edition/)
  await rm(owner)
  const schedule = join(dirname(workspace), 'schedule.json')
  for (const data of [table('schedule', 3), table('workspace', 2), '{']) {
    await put(schedule, data)
    await assert.rejects(protectUpgrade(options))
  }
  await rm(paths.home, { recursive: true })
  assert.equal(await protectUpgrade(options), null)
  await assert.rejects(readdir(join(dirname(paths.home), 'upgrade-0.4')), { code: 'ENOENT' })
})

test('linked trees, insufficient space and concurrent writes fail closed, and the copy can be retried', async t => {
  const { options, paths, workspace } = await fixture(t)
  const attachments = join(paths.home, 'attachments')
  await symlink(paths.userRoot, attachments, 'junction')
  await assert.rejects(protectUpgrade(options), /链接/)
  await rm(attachments)
  await assert.rejects(protectUpgrade({ ...options, freeSpace: () => ({ bavail: 0, bsize: 1 }) }), /空间/)
  await assert.rejects(protectUpgrade({ ...options, onProgress: () => put(workspace, 'changed') }), /写入|校验/)
  await put(workspace, table('workspace', 2))
  const { backup } = await protectUpgrade(options)
  await put(join(backup, 'dsh/storages/workspace.json'), 'bad')
  await assert.rejects(protectUpgrade(options), /校验/)
  assert.equal(await read(workspace), table('workspace', 2))
})

test('restore keeps new work separate and holds scheduled tasks until delivery is reviewed', async t => {
  const { session, workspace, paths, options } = await fixture(t)
  const task = join(dirname(workspace), 'schedule.json')
  const draft = join(paths.userData, 'Local Storage/leveldb/000001.log')
  const image = join(paths.home, 'attachments/image.png')
  const extra = join(paths.home, 'imports/sessions.json')
  const document = join(paths.home, 'imported-workspaces/notes.md')
  const vault = join(paths.userRoot, 'config/credentials.encrypted')
  await put(task, table('schedule', 2))
  for (const path of [draft, image, paths.config, document, vault]) await put(path, 'old')
  const { backup } = await protectUpgrade(options)
  await rm(image)
  for (const path of [session, draft, extra, paths.config, document, vault]) await put(path, 'new')
  await put(workspace, table('workspace', 3))
  const first = await previewUpgradeRestore(options)
  assert.equal(first.taskReview, true)
  await put(task, table('schedule', 3))
  await assert.rejects(restoreUpgrade({ ...options, token: first.token }), /变化/)
  assert.equal(await read(session), 'new')
  const { token } = await previewUpgradeRestore(options)
  const { archived, tasksHeld } = await restoreUpgrade({ ...options, token })
  assert.equal(tasksHeld, true)
  assert.deepEqual(await previewUpgradeCleanup(options), [])
  for (const path of [draft, image, session, paths.config]) assert.equal(await read(path), 'old')
  for (const path of [document, vault]) assert.equal(await read(path), 'new')
  for (const path of [extra, task]) await assert.rejects(read(path), { code: 'ENOENT' })
  assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  assert.equal(await read(join(archived, 'dsh/storages/schedule.json')), table('schedule', 3))
  assert.equal(await read(join(archived, 'dsh/imports/sessions.json')), 'new')
  assert.equal(await read(join(archived, 'browser/Local Storage/leveldb/000001.log')), 'new')
  await assert.rejects(restoreUpgrade({ ...options, token }), /已恢复/)
})

test('adding a review flag after preview never re-enables the old task table on any layout', async t => {
  for (const [platform, layout] of [['win32', 'portable'], ['darwin'], ['linux']]) {
    const { workspace, options } = await fixture(t, platform, layout)
    const task = join(dirname(workspace), 'schedule.json')
    await put(task, table('schedule', 2))
    const { backup } = await protectUpgrade(options)
    await beginUpgrade(options)
    const { token } = await previewUpgradeRestore(options)
    const result = await restoreUpgrade({ ...options, token, tasksReviewed: true })
    assert.equal(result.tasksHeld, true)
    await assert.rejects(read(task), { code: 'ENOENT' })
    assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  }
})

test('restore holds mixed-case task filenames even when the platform is not Windows', async t => {
  const { workspace, options } = await fixture(t, 'darwin')
  const task = join(dirname(workspace), 'Schedule.json')
  const tasks = JSON.stringify({ unit: { name: 'schedule', version: 2 },
    tables: { tasks: { one: { record: { id: 'one' }, pendingDelivery: { id: 'unsent' } } } } })
  await put(task, tasks)
  const { backup } = await protectUpgrade(options)
  await beginUpgrade(options)
  const preview = await previewUpgradeRestore(options)
  assert.equal(preview.taskReview, true)
  const { tasksHeld, archived } = await restoreUpgrade({ ...options, token: preview.token })
  assert.equal(tasksHeld, true)
  await assert.rejects(read(task), { code: 'ENOENT' })
  assert.equal(await read(join(backup, 'dsh/storages/Schedule.json')), tasks)
  assert.equal(await read(join(archived, 'dsh/storages/Schedule.json')), tasks)
})

test('interrupted swaps resume from disk, refuse changed data and keep the original task decision', async t => {
  const { workspace, session, options } = await fixture(t)
  const task = join(dirname(workspace), 'schedule.json')
  await put(task, table('schedule', 2))
  const { backup } = await protectUpgrade(options)
  await put(workspace, table('workspace', 3))
  await put(session, 'continued')
  const { token } = await previewUpgradeRestore(options)
  // Lose exclusive access just after moving the new registry out of the way.
  const isOffline = async () => read(workspace).then(() => true, () => false)
  await assert.rejects(restoreUpgrade({ ...options, token, isOffline }), /退出/)
  await assert.rejects(protectUpgrade(options), /恢复尚未完成/)
  assert.equal(readUpgradeState(options), 'restoring')
  const pending = join(dirname(options.paths.home), 'upgrade-0.4/restoring/receipt.json')
  const receipt = JSON.parse(await read(pending))
  await put(pending, JSON.stringify({ ...receipt, tasksHeld: false }))
  assert.equal(readUpgradeState(options), 'restoring')
  await assert.rejects(restoreUpgrade({ ...options, token }), /校验/)
  await put(pending, JSON.stringify(receipt))
  const resume = await previewUpgradeRestore(options)
  assert.equal(resume.token, token)
  assert.equal(resume.interrupted, true)
  await put(session, 'unexpected')
  await assert.rejects(restoreUpgrade({ ...options, token }), /变化/)
  await assert.rejects(read(workspace), { code: 'ENOENT' })
  await put(session, 'continued')
  const { archived, tasksHeld } = await restoreUpgrade({ ...options, token, tasksReviewed: true })
  assert.equal(tasksHeld, true)
  assert.equal(await read(workspace), table('workspace', 2))
  assert.equal(await read(session), 'old')
  assert.equal(await read(join(archived, 'dsh/sessions/thread/log.zstd')), 'continued')
  assert.equal(await read(join(archived, 'dsh/storages/workspace.json')), table('workspace', 3))
  assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  await assert.rejects(read(task), { code: 'ENOENT' })
})

test('a changed offline profile and an unconfirmed restore both leave the new session alone', async t => {
  const { paths, options, session } = await fixture(t)
  await assert.rejects(protectUpgrade({ ...options, paths: { ...paths, config: join(paths.root, 'override') } }), /自定义/)
  await protectUpgrade(options)
  await beginUpgrade(options)
  await put(session, 'later')
  await assert.rejects(restoreUpgrade(options), /变化/)
  const { token } = await previewUpgradeRestore(options)
  await assert.rejects(restoreUpgrade({ ...options, token, onProgress: () => put(session, 'latest') }), /写入/)
  assert.equal(await read(session), 'latest')
  assert.equal((await previewUpgradeRestore(options)).interrupted, false)
})

test('cancel, edit and retry refreshes only an unstarted backup and preserves the last good copy on failure', async t => {
  const { options, paths, session } = await fixture(t)
  const draft = join(paths.userData, 'Local Storage/leveldb/000001.log')
  const first = await protectUpgrade(options)
  await put(draft, 'after cancel')
  await assert.rejects(protectUpgrade({ ...options, freeSpace: () => ({ bavail: 0, bsize: 1 }) }), /空间/)
  assert.equal(await read(join(first.backup, 'dsh/sessions/thread/log.zstd')), 'old')
  const second = await protectUpgrade(options)
  assert.equal(await read(join(second.backup, 'browser/Local Storage/leveldb/000001.log')), 'after cancel')
  assert.deepEqual((await previewUpgradeCleanup(options)).map(item => item.backup), [first.backup])
  await put(session, 'before launch')
  await assert.rejects(beginUpgrade(options), /变化/)
  const latest = await protectUpgrade(options)
  await beginUpgrade(options)
  await put(session, 'first new write before registry conversion')
  assert.equal((await protectUpgrade(options)).backup, latest.backup)
  await assert.rejects(beginUpgrade(options), /已开始/)
  const { token } = await previewUpgradeRestore(options)
  await restoreUpgrade({ ...options, token })
  assert.equal(await read(session), 'before launch')
})

test('a second upgrade with identical inputs cannot reuse confirmation or overwrite the first archive', async t => {
  const { options, session } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  await beginUpgrade(options)
  await put(session, 'new')
  const { token } = await previewUpgradeRestore(options)
  const first = await restoreUpgrade({ ...options, token })
  assert.deepEqual((await previewUpgradeCleanup(options)).map(item => item.backup), [backup])
  const second = await protectUpgrade(options)
  assert.notEqual(second.backup, backup)
  assert.deepEqual((await previewUpgradeCleanup(options)).map(item => item.backup), [backup])
  await beginUpgrade(options)
  await put(session, 'new')
  await assert.rejects(restoreUpgrade({ ...options, token }), /变化/)
  const preview = await previewUpgradeRestore(options)
  const result = await restoreUpgrade({ ...options, token: preview.token })
  assert.notEqual(result.archived, first.archived)
  for (const { archived } of [first, result]) assert.equal(await read(join(archived, 'dsh/sessions/thread/log.zstd')), 'new')
})

test('cleanup follows published generations across restarts, preserving archives, current data and held tasks', async t => {
  const { options, session, workspace } = await fixture(t)
  const first = await protectUpgrade(options)
  await put(session, 'edited')
  const second = await protectUpgrade(options)
  await beginUpgrade(options)
  const { token } = await previewUpgradeRestore(options)
  const { archived } = await restoreUpgrade({ ...options, token })
  const task = join(dirname(workspace), 'schedule.json')
  await put(task, table('schedule', 2))
  const held = await protectUpgrade(options)
  await beginUpgrade(options)
  await restoreUpgrade({ ...options, token: (await previewUpgradeRestore(options)).token })
  const current = await protectUpgrade(options)
  const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { previewUpgradeCleanup } from ${JSON.stringify(module)}
    console.log(JSON.stringify(await previewUpgradeCleanup({ ...${JSON.stringify(options)}, isOffline: () => true })))
  `], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  const candidates = JSON.parse(child.stdout)
  assert.deepEqual(candidates.map(item => item.backup), [second.backup, first.backup])
  assert.deepEqual(candidates.map(item => item.bytes), [second.bytes, first.bytes])
  assert.equal(await read(join(held.backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  for (const dir of [archived, current.backup]) assert.equal(await read(join(dir, 'dsh/sessions/thread/log.zstd')), 'edited')
})

const initializedWorkspace = JSON.stringify({
  unit: { name: 'workspace', version: 3 }, global: { initialized: true, workspaceIds: [] },
  tables: { workspaces: {}, environments: {} },
})

test('retiring the current ready backup needs an explicit separate preview and survives a failed trash', async t => {
  const { options, paths, workspace, session } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  const retire = { ...options, retireCurrent: true }
  assert.deepEqual(await previewUpgradeCleanup(retire), [])
  const ready = await beginUpgrade(options)
  await put(workspace, initializedWorkspace)
  await put(session, 'new')
  assert.deepEqual(await previewUpgradeCleanup(retire), [])
  await ready()
  const restore = await previewUpgradeRestore(options)
  assert.deepEqual(await previewUpgradeCleanup(options), [])
  const [item] = await previewUpgradeCleanup(retire)
  assert.equal(item.backup, backup)
  assert.equal(readUpgradeState(options), 'ready')
  const bin = join(paths.userRoot, 'bin')
  const trash = path => rename(path, bin)
  await assert.rejects(cleanupUpgradeBackup({ ...options, token: item.token, trash }), /确认/)
  await assert.rejects(cleanupUpgradeBackup({ ...retire, token: item.token }), /回收站/)
  assert.equal(readUpgradeState(options), 'ready')
  await mkdir(bin)
  await put(join(bin, 'keep'), 'mine')
  await assert.rejects(cleanupUpgradeBackup({ ...retire, token: item.token, trash }))
  assert.equal(readUpgradeState(options), 'retired')
  await assert.rejects(previewUpgradeRestore(options), /清理/)
  await assert.rejects(restoreUpgrade({ ...options, token: restore.token }), /清理/)
  await assert.rejects(protectUpgrade(options), /清理/)
  await rename(bin, join(paths.userRoot, 'occupied'))
  const [retry] = await previewUpgradeCleanup(retire)
  assert.notEqual(retry.token, item.token)
  await assert.rejects(cleanupUpgradeBackup({ ...retire, token: item.token, trash }), /确认/)
  await cleanupUpgradeBackup({ ...retire, token: retry.token, trash })
  assert.equal(readUpgradeState(options), 'retired')
  assert.equal(await read(join(bin, 'dsh/sessions/thread/log.zstd')), 'old')
  assert.equal(await read(session), 'new')
  assert.deepEqual(await previewUpgradeCleanup(retire), [])
  await assert.rejects(cleanupUpgradeBackup({ ...retire, token: retry.token, trash }), /确认/)
  await assert.rejects(previewUpgradeRestore(options), /清理/)
})

test('a process exit on either side of trash preserves the retirement decision and older copies', async t => {
  for (const moved of [false, true]) {
    const { options, paths, workspace, session } = await fixture(t, 'win32', 'portable')
    const older = await protectUpgrade(options)
    await put(session, 'before')
    const { backup } = await protectUpgrade(options)
    const ready = await beginUpgrade(options)
    await put(workspace, initializedWorkspace)
    await ready()
    const retire = { ...options, retireCurrent: true }
    const [{ token }] = await previewUpgradeCleanup(retire)
    const bin = join(paths.userRoot, 'bin')
    const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { renameSync } from 'node:fs'
      import { cleanupUpgradeBackup } from ${JSON.stringify(module)}
      await cleanupUpgradeBackup({ ...${JSON.stringify({ ...retire, token })}, isOffline: () => true, trash(path) {
        if (${moved}) renameSync(path, ${JSON.stringify(bin)})
        process.exit(85)
      } })
    `], { encoding: 'utf8', windowsHide: true })
    assert.equal(child.status, 85, child.stderr)
    assert.equal(readUpgradeState(options), 'retired')
    assert.deepEqual((await previewUpgradeCleanup(retire)).map(item => item.backup), moved ? [] : [backup])
    assert.deepEqual((await previewUpgradeCleanup(options)).map(item => item.backup), [older.backup])
    assert.equal(await read(join(moved ? bin : backup, 'dsh/sessions/thread/log.zstd')), 'before')
    await put(join(dirname(backup), 'retired'), 'broken')
    assert.throws(() => readUpgradeState(options), /校验/)
  }
})

test('retirement cannot discard the last good copy after losing the live registry or changing the backup', async t => {
  const { options, workspace, session } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  const ready = await beginUpgrade(options)
  await put(workspace, initializedWorkspace)
  await ready()
  const retire = { ...options, retireCurrent: true }
  const [{ token }] = await previewUpgradeCleanup(retire)
  const clean = () => cleanupUpgradeBackup({ ...retire, token, trash: () => assert.fail('unexpected trash') })
  await rm(workspace)
  await assert.rejects(clean(), /工作区/)
  assert.equal(readUpgradeState(options), 'ready')
  await put(workspace, initializedWorkspace)
  await put(join(backup, 'dsh/sessions/thread/log.zstd'), 'modified')
  await assert.rejects(clean(), /校验/)
  assert.equal(readUpgradeState(options), 'ready')
  assert.equal(await read(session), 'old')
})

for (const phase of ['ready', 'retired']) {
  test(phase + ' backup cannot be discarded if live data becomes unsafe after preview', async t => {
    const { options, workspace } = await fixture(t)
    const { backup } = await protectUpgrade(options)
    const ready = await beginUpgrade(options)
    await put(workspace, initializedWorkspace)
    await ready()
    const request = { ...options, retireCurrent: true }
    if (phase === 'retired') {
      const [{ token }] = await previewUpgradeCleanup(request)
      await assert.rejects(cleanupUpgradeBackup({ ...request, token, trash() { throw Error('busy') } }), /busy/)
    }
    const [{ token }] = await previewUpgradeCleanup(request)
    const schedule = join(dirname(workspace), 'schedule.json')
    const task = { record: { id: 'one' }, target: { kind: 'new', create: {} } }
    const tasks = (version, row) => JSON.stringify({ unit: { name: 'schedule', version }, tables: { tasks: { one: row } } })
    let calls = 0
    const clean = () => cleanupUpgradeBackup({ ...request, token, trash() { calls++ } })
    async function blocked() {
      await assert.rejects(previewUpgradeCleanup(request), /工作区|任务/)
      await assert.rejects(clean(), /工作区|任务/)
      assert.equal(calls, 0)
      assert.equal(readUpgradeState(options), phase)
      assert.equal(await read(join(backup, 'dsh/sessions/thread/log.zstd')), 'old')
    }
    for (const change of [
      d => { d.global.workspaceIds = ['lost'] },
      d => { d.global.pendingMutation = { kind: 'change' } },
      d => { d.tables.workspaces = [] },
      d => { d.tables.environments.orphan = {} },
    ]) {
      const data = JSON.parse(initializedWorkspace)
      change(data)
      await put(workspace, JSON.stringify(data))
      await blocked()
    }
    await put(workspace, initializedWorkspace)
    for (const version of [2, 3]) {
      await put(schedule, tasks(version, { ...task, pendingDelivery: { id: 'unsent' } }))
      await blocked()
      await put(schedule, tasks(version, task))
      assert.equal((await previewUpgradeCleanup(request))[0].phase, phase)
    }
    await rm(schedule)
    await put(join(dirname(workspace), 'Schedule.json'), tasks(3, { ...task, pendingDelivery: {} }))
    await blocked()
  })
}

test('an empty archive directory cannot turn the only rollback copy into a cleanup candidate', async t => {
  const { options } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  await beginUpgrade(options)
  await mkdir(join(dirname(backup), 'after'))
  assert.throws(() => readUpgradeState(options))
  await assert.rejects(previewUpgradeCleanup(options))
  await assert.rejects(protectUpgrade(options))
  assert.equal(await read(join(backup, 'dsh/sessions/thread/log.zstd')), 'old')
})

test('cleanup rechecks confirmation, replacement and contents before moving just the selected copy to trash', async t => {
  const { options, paths, session } = await fixture(t)
  const first = await protectUpgrade(options)
  await put(session, 'edited')
  const second = await protectUpgrade(options)
  const [candidate] = await previewUpgradeCleanup(options)
  const bin = join(paths.userRoot, 'bin')
  const trash = path => rename(path, bin)
  const clean = token => cleanupUpgradeBackup({ ...options, trash, token })
  await assert.rejects(clean(second.backup), /确认/)
  const extra = join(first.backup, 'personal.txt')
  await put(extra, 'mine')
  await assert.rejects(clean(candidate.token), /校验|变化/)
  assert.equal(await read(extra), 'mine')
  await rm(extra)
  const replacement = join(second.backup, 'dsh/sessions/thread/log.zstd')
  await put(replacement, 'damaged')
  await assert.rejects(clean(candidate.token), /校验/)
  await put(replacement, 'edited')
  await put(session, 'latest')
  await protectUpgrade(options)
  await assert.rejects(clean(candidate.token), /确认/)
  const [, fresh] = await previewUpgradeCleanup(options)
  await assert.rejects(cleanupUpgradeBackup({ ...options, token: fresh.token, trash, isOffline: () => false }), /退出/)
  await mkdir(bin)
  await put(join(bin, 'keep'), 'mine')
  await assert.rejects(clean(fresh.token))
  assert.equal(await read(join(bin, 'keep')), 'mine')
  await rename(bin, join(paths.userRoot, 'occupied'))
  await clean(fresh.token)
  assert.equal(await read(join(bin, 'dsh/sessions/thread/log.zstd')), 'old')
  assert.equal(await read(replacement), 'edited')
  assert.equal(await read(session), 'latest')
  assert.deepEqual((await previewUpgradeCleanup(options)).map(item => item.backup), [second.backup])
  await assert.rejects(clean(fresh.token), /确认/)
})

test('only existing attachment aliases share space inside a backup, and recovery moves them without a third copy', async t => {
  const { paths, options, workspace } = await fixture(t)
  const dir = join(paths.home, 'attachments'), image = join(dir, 'object')
  const inode = async path => (await stat(path, { bigint: true })).ino
  const bytes = 1024 * 1024
  await put(image, Buffer.alloc(bytes))
  await link(image, join(dir, 'alias'))
  await put(join(dir, 'independent'), Buffer.alloc(bytes))
  await put(join(dirname(workspace), 'schedule.json'), table('schedule', 2))
  const freeSpace = () => ({ bavail: 2.3 * bytes, bsize: 1 })
  const estimate = await previewUpgradeProtection(options)
  await assert.rejects(readdir(join(dirname(paths.home), 'upgrade-0.4')), { code: 'ENOENT' })
  const { backup, bytes: copied } = await protectUpgrade({ ...options, freeSpace })
  assert.equal(estimate.backupBytes, copied)
  assert.equal(estimate.requiredBytes, Math.ceil(copied * 1.1))
  assert.equal((await previewUpgradeProtection(options)).requiredBytes, 0)
  assert.ok(copied >= 2 * bytes && copied < 2.1 * bytes)
  await beginUpgrade(options)
  const saved = join(backup, 'dsh/attachments/object'), object = await inode(saved)
  const record = join(dirname(backup), 'receipt.json'), receipt = await read(record)
  await put(record, JSON.stringify({ ...JSON.parse(receipt), attachments: null }))
  await assert.rejects(previewUpgradeRestore(options), /校验/)
  await put(record, receipt)
  assert.notEqual(object, await inode(image))
  assert.equal(object, await inode(join(dirname(saved), 'alias')))
  assert.notEqual(object, await inode(join(dirname(saved), 'independent')))
  await put(image, 'changed')
  const preview = await previewUpgradeRestore(options)
  assert.equal(preview.restoreBytes, Buffer.byteLength(table('workspace', 2)) + 3)
  const small = bavail => () => ({ bavail, bsize: 1 })
  await assert.rejects(restoreUpgrade({ ...options, token: preview.token, freeSpace: small(0) }), /空间/)
  assert.equal(await read(image), 'changed')
  const result = await restoreUpgrade({ ...options, token: preview.token, freeSpace: small(1024) })
  assert.equal(await inode(image), object)
  assert.equal((await stat(image)).size, bytes)
  await assert.rejects(stat(saved), { code: 'ENOENT' })
  await rm(image)
  assert.equal(await read(join(result.archived, 'dsh/attachments/object')), 'changed')
})

test('a process exit after the attachment swap requires intact live files before recovery can resume', async t => {
  const { options, paths } = await fixture(t)
  const file = join(paths.home, 'attachments/old')
  await put(file, 'original')
  const { backup } = await protectUpgrade(options)
  await beginUpgrade(options)
  await put(file, 'new')
  const { token } = await previewUpgradeRestore(options)
  const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { existsSync } from 'node:fs'
    import { restoreUpgrade } from ${JSON.stringify(module)}
    await restoreUpgrade({ ...${JSON.stringify(options)}, token: ${JSON.stringify(token)}, isOffline() {
      if (!existsSync(${JSON.stringify(join(backup, 'dsh/attachments'))})) process.exit(85)
      return true
    } })
  `], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 85, child.stderr)
  assert.equal(await read(file), 'original')
  assert.equal((await previewUpgradeRestore(options)).restoreBytes, 0)
  await assert.rejects(previewUpgradeCleanup(options), /恢复尚未完成/)
  await put(file, 'unexpected')
  await assert.rejects(restoreUpgrade({ ...options, token }), /变化/)
  await put(file, 'original')
  const { archived } = await restoreUpgrade({ ...options, token })
  assert.equal(await read(join(archived, 'dsh/attachments/old')), 'new')
  const [candidate] = await previewUpgradeCleanup(options)
  await cleanupUpgradeBackup({ ...options, token: candidate.token, trash: path => rename(path, join(paths.userRoot, 'bin')) })
  assert.equal(readUpgradeState(options), 'restored')
  assert.equal(await read(join(archived, 'dsh/attachments/old')), 'new')
  assert.deepEqual(await previewUpgradeCleanup(options), [])
  await protectUpgrade(options)
  assert.equal(readUpgradeState(options), 'protected')
})

for (const layout of ['installed', 'portable']) {
  test(`missing current pointer cannot reclassify new ${layout} data as the original`, async t => {
    const { options, paths, session } = await fixture(t, 'win32', layout)
    const { backup } = await protectUpgrade(options)
    await (await beginUpgrade(options))()
    const history = join(dirname(paths.home), 'upgrade-0.4')
    await rm(join(history, 'current.json'))
    await put(session, 'after upgrade')
    const entries = await readdir(history)
    for (const action of [previewUpgradeProtection, protectUpgrade]) {
      await assert.rejects(action(options), /升级记录/)
      assert.equal(readUpgradeState(options), 'unknown')
      assert.deepEqual(await readdir(history), entries)
    }
    assert.equal(await read(join(backup, 'dsh/sessions/thread/log.zstd')), 'old')
    assert.equal(await read(session), 'after upgrade')
  })
}

test('a corrupt generation pointer never authorizes a fresh backup or launch', async t => {
  const { options, paths } = await fixture(t)
  await protectUpgrade(options)
  const pointer = join(dirname(paths.home), 'upgrade-0.4/current.json')
  for (const value of [null, '../dsh', '1234567890abcdef']) {
    await put(pointer, JSON.stringify(value))
    await assert.rejects(protectUpgrade(options), /校验|缺失/)
    await assert.rejects(beginUpgrade(options), /校验|缺失/)
  }
})

for (const layout of ['installed', 'portable']) for (const cut of ['copy', 'receipt']) {
  test(`first backup interrupted at ${cut} can restart after editing the old ${layout} profile`, async t => {
    const { options, paths, session } = await fixture(t, 'win32', layout)
    const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { readdirSync } from 'node:fs'
      import { protectUpgrade } from ${JSON.stringify(module)}
      await protectUpgrade({ ...${JSON.stringify(options)},
        onProgress() { if ('${cut}' === 'copy') process.exit(86) },
        isOffline() {
          const files = readdirSync(${JSON.stringify(dirname(paths.home))}, { recursive: true })
          if (files.some(name => name.endsWith('receipt.json'))) process.exit(87)
          return true
        },
      })
    `], { encoding: 'utf8', windowsHide: true })
    assert.equal(child.status, cut === 'copy' ? 86 : 87, child.stderr)
    assert.equal(readUpgradeState(options), 'none')
    assert.equal(await read(session), 'old')
    await put(session, 'edited')
    const { backup } = await protectUpgrade(options)
    assert.equal(await read(join(backup, 'dsh/sessions/thread/log.zstd')), 'edited')
    assert.equal(readUpgradeState(options), 'protected')
    assert.deepEqual((await readdir(dirname(paths.home))).filter(name => name.startsWith('.eduwork-import-')), [])
    await beginUpgrade(options)
  })
}

test('retry after process exit reclaims only the abandoned copy before checking space', async t => {
  const { options, paths, session } = await fixture(t)
  const { backup } = await protectUpgrade(options)
  await put(session, 'edited')
  const history = join(dirname(paths.home), 'upgrade-0.4')
  const foreign = join(history, 'keep/document')
  await put(foreign, 'mine')
  const original = (await readdir(history)).sort()
  const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { protectUpgrade } from ${JSON.stringify(module)}
    await protectUpgrade({ ...${JSON.stringify(options)}, isOffline: () => true, onProgress: () => process.exit(84) })
  `], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 84, child.stderr)
  assert.equal((await readdir(history)).length, original.length + 1)
  await protectUpgrade({ ...options, freeSpace: async () => {
    assert.deepEqual((await readdir(history)).sort(), original)
    return { bavail: 1000, bsize: 4096 }
  } })
  assert.equal(await read(foreign), 'mine')
  assert.equal(await read(join(backup, 'dsh/sessions/thread/log.zstd')), 'old')
})

test('non-canonical Windows path casing still completes backup, begin and restore', { skip: process.platform !== 'win32' }, async t => {
  const { paths, options, session } = await fixture(t)
  const lower = Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, typeof v === 'string' ? v.toLowerCase() : v]))
  const alt = { ...options, paths: lower }
  assert.equal(readUpgradeState(alt), 'none')
  assert.ok((await previewUpgradeProtection(alt)).backupBytes > 0)
  await protectUpgrade({ ...alt, paths: { ...lower, config: lower.config.replaceAll('\\', '/') } })
  assert.equal(readUpgradeState(alt), 'protected')
  const markReady = await beginUpgrade(alt)
  await put(session, 'after')
  await markReady()
  assert.equal(readUpgradeState(alt), 'ready')
  const { token } = await previewUpgradeRestore(alt)
  await restoreUpgrade({ ...alt, token })
  assert.equal(readUpgradeState(alt), 'restored')
  assert.equal(await read(session), 'old')
})

test('only proven v3 writes after protection enter interrupted recovery and preserve newer work', async t => {
  for (const name of ['workspace', 'schedule']) {
    const { options, session, workspace } = await fixture(t)
    const schedule = join(dirname(workspace), 'schedule.json')
    await put(schedule, table('schedule', 2))
    const { backup } = await protectUpgrade(options)
    await put(session, 'later')
    assert.equal(readUpgradeState(options), 'protected')
    await assert.rejects(previewUpgradeRestore(options), /尚未开始/)
    await assert.rejects(restoreUpgrade(options), /尚未开始/)
    const changed = name === 'workspace' ? workspace : schedule
    await put(changed, table(name, 3))
    assert.equal(readUpgradeState(options), 'started')
    const { token } = await previewUpgradeRestore(options)
    await put(changed, table(name, 2))
    await assert.rejects(restoreUpgrade({ ...options, token }), /尚未开始/)
    await put(changed, table(name, 3))
    const { archived, tasksHeld } = await restoreUpgrade({ ...options, token })
    assert.equal(tasksHeld, true)
    assert.equal(readUpgradeState(options), 'restored')
    assert.equal(await read(session), 'old')
    assert.equal(await read(join(archived, 'dsh/sessions/thread/log.zstd')), 'later')
    assert.equal(await read(join(archived, 'dsh/storages', name + '.json')), table(name, 3))
    assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
    await assert.rejects(read(schedule), { code: 'ENOENT' })
  }
})

test('one v3 table cannot authorize recovery with an unknown or damaged companion table', async t => {
  const { options, workspace, session } = await fixture(t)
  await protectUpgrade(options)
  await put(workspace, initializedWorkspace)
  for (const value of ['{', table('workspace', 3), table('schedule', 4)]) {
    await put(join(dirname(workspace), 'schedule.json'), value)
    assert.throws(() => readUpgradeState(options))
    await assert.rejects(previewUpgradeRestore(options))
    await assert.rejects(protectUpgrade(options))
    assert.equal(await read(session), 'old')
  }
})

test('beginUpgrade reports an already converted v3 storage without prompting an infinite re-backup loop', async t => {
  const { workspace, options } = await fixture(t)
  await protectUpgrade(options)
  await put(workspace, table('workspace', 3))
  await assert.rejects(beginUpgrade(options), error => {
    assert.match(error.message, /新版|先恢复/)
    assert.doesNotMatch(error.message, /重新备份/)
    return true
  })
})
