import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { desktopPaths } from '../src/desktop-paths.mjs'
import { previewUpgradeRestore, protectUpgrade, restoreUpgrade } from '../src/upgrade-recovery.mjs'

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
  await assert.rejects(read(join(dirname(paths.home), 'upgrade-0.4/before/receipt.json')), { code: 'ENOENT' })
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
  for (const path of [draft, image, session, paths.config]) assert.equal(await read(path), 'old')
  for (const path of [document, vault]) assert.equal(await read(path), 'new')
  for (const path of [extra, task]) await assert.rejects(read(path), { code: 'ENOENT' })
  assert.equal(await read(join(backup, 'dsh/storages/schedule.json')), table('schedule', 2))
  assert.equal(await read(join(archived, 'dsh/storages/schedule.json')), table('schedule', 3))
  assert.equal(await read(join(archived, 'dsh/imports/sessions.json')), 'new')
  assert.equal(await read(join(archived, 'browser/Local Storage/leveldb/000001.log')), 'new')
  await assert.rejects(restoreUpgrade({ ...options, token }), /已恢复/)
})

test('a reviewed task table can be restored intact before first write on all desktop layouts', async t => {
  for (const [platform, layout] of [['win32', 'portable'], ['darwin'], ['linux']]) {
    const { workspace, options } = await fixture(t, platform, layout)
    const task = join(dirname(workspace), 'schedule.json')
    await put(task, table('schedule', 2))
    await protectUpgrade(options)
    const { token } = await previewUpgradeRestore(options)
    const result = await restoreUpgrade({ ...options, token, tasksReviewed: true })
    assert.equal(result.tasksHeld, false)
    assert.equal(await read(task), table('schedule', 2))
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
