import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { desktopPaths } from '../src/desktop-paths.mjs'
import { beginUpgrade, previewUpgradeProtection, previewUpgradeRestore, protectUpgrade, restoreUpgrade } from '../src/upgrade-recovery.mjs'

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
  const { archived, tasksHeld, superseded } = await restoreUpgrade({ ...options, token })
  assert.equal(tasksHeld, true)
  assert.equal(superseded, undefined)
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
    const { token } = await previewUpgradeRestore(options)
    const result = await restoreUpgrade({ ...options, token, tasksReviewed: true })
    assert.equal(result.tasksHeld, true)
    await assert.rejects(read(task), { code: 'ENOENT' })
    assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  }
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
  const pending = join(dirname(options.paths.home), 'upgrade-0.4/restoring/receipt.json')
  const receipt = JSON.parse(await read(pending))
  await put(pending, JSON.stringify({ ...receipt, tasksHeld: false }))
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
  assert.equal(second.superseded, first.backup)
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
  await put(session, 'new')
  const { token } = await previewUpgradeRestore(options)
  const first = await restoreUpgrade({ ...options, token })
  assert.equal(first.superseded, backup)
  const second = await protectUpgrade(options)
  assert.equal(second.superseded, undefined)
  await put(session, 'new')
  await assert.rejects(restoreUpgrade({ ...options, token }), /变化/)
  const preview = await previewUpgradeRestore(options)
  const result = await restoreUpgrade({ ...options, token: preview.token })
  assert.notEqual(result.archived, first.archived)
  for (const { archived } of [first, result]) assert.equal(await read(join(archived, 'dsh/sessions/thread/log.zstd')), 'new')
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
  const saved = join(backup, 'dsh/attachments/object'), object = await inode(saved)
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
  await put(file, 'unexpected')
  await assert.rejects(restoreUpgrade({ ...options, token }), /变化/)
  await put(file, 'original')
  const { archived } = await restoreUpgrade({ ...options, token })
  assert.equal(await read(join(archived, 'dsh/attachments/old')), 'new')
})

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

test('retry after process exit reclaims only the abandoned copy before checking space', async t => {
  const { options, paths } = await fixture(t)
  const history = join(dirname(paths.home), 'upgrade-0.4')
  const foreign = join(history, 'keep/document')
  await put(foreign, 'mine')
  const module = new URL('../src/upgrade-recovery.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { protectUpgrade } from ${JSON.stringify(module)}
    await protectUpgrade({ ...${JSON.stringify(options)}, isOffline: () => true, onProgress: () => process.exit(84) })
  `], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 84, child.stderr)
  assert.equal((await readdir(history)).length, 2)
  await protectUpgrade({ ...options, freeSpace: async () => {
    assert.deepEqual(await readdir(history), ['keep'])
    return { bavail: 1000, bsize: 4096 }
  } })
  assert.equal(await read(foreign), 'mine')
})
