import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopUpgradeSession } from '../src/upgrade-session.mjs'

const approve = () => true
const cancel = () => false

async function fixture(t, initial = 'none') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'desktop-upgrade-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'dsh')
  const paths = { home, userRoot: root, userData: join(root, 'browser'), logs: join(root, 'logs') }
  const dshVersion = '0.4.0-rc.2'
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(root, 'upgrade-0.4'))
  await writeFile(join(root, 'upgrade-0.4/current.json'), '"synthetic"')
  await mkdir(paths.logs)
  await writeFile(join(paths.logs, 'desktop-start.json'), JSON.stringify({ shell: 'electron', dshVersion }))
  await writeFile(join(home, 'storages/workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 3 }, global: { initialized: true, workspaceIds: [] },
    tables: { workspaces: {}, environments: {} },
  }))
  const distribution = 'example'
  const marker = join(home, '.eduwork-desktop-home.json')
  await writeFile(marker, JSON.stringify({ schemaVersion: 1, shell: 'electron', distribution }))
  const state = { phase: initial, offline: true, calls: [] }
  const recovery = {
    readUpgradeState: () => state.phase,
    previewUpgradeProtection: async () => ({ requiredBytes: 21 }),
    protectUpgrade: async () => {
      state.calls.push('protect')
      state.phase = 'protected'
      return { backup: 'before' }
    },
    beginUpgrade: async () => {
      state.calls.push('begin')
      state.phase = 'started'
      return async () => { state.calls.push('ready'); state.phase = 'ready' }
    },
    previewUpgradeRestore: async () => ({
      token: 'bound', interrupted: state.phase === 'restoring', taskReview: true, requiredBytes: 8,
    }),
    restoreUpgrade: async options => {
      assert.equal(options.token, 'bound')
      assert(!Object.hasOwn(options, 'tasksReviewed'))
      state.calls.push('restore')
      state.phase = 'restored'
      return { archived: 'after', tasksHeld: true }
    },
  }
  const open = () => desktopUpgradeSession({ recovery, distribution, paths, dshVersion, isOffline: () => state.offline })
  return { open, state, marker, recovery, paths }
}

test('only the final launch can acknowledge readiness and a cancelled launch stays recoverable', async t => {
  const { open, state } = await fixture(t)
  assert.equal(await open().protect(cancel), undefined)
  assert.equal(await open().protect(view => {
    assert.deepEqual(view, { action: 'protect', requiredBytes: 21 })
    return true
  }).then(r => r.backup), 'before')
  const aborted = await open().begin()
  assert.equal(await aborted(cancel), false)
  await assert.rejects(aborted(approve), /已结束/)
  await assert.rejects(open().begin(), /当前升级状态/)
  assert.equal(state.phase, 'started')
  await open().restore(approve)
  await open().protect(approve)
  const ready = await open().begin()
  assert.equal(await ready(approve), true)
  await assert.rejects(ready(approve), /已结束/)
  assert.deepEqual(state.calls, ['protect', 'begin', 'restore', 'protect', 'begin', 'ready'])
})

test('an acknowledgement without the durable ready transition is not a successful launch', async t => {
  const { open, state, recovery } = await fixture(t, 'protected')
  recovery.beginUpgrade = async () => {
    state.phase = 'started'
    return async () => {}
  }
  const ready = await open().begin()
  state.offline = false
  await assert.rejects(ready(approve), /未生效/)
  await assert.rejects(ready(approve), /已结束/)
})

test('a changed owner, a different engine or an unfinished write cannot acknowledge the launch', async t => {
  for (const change of ['owner', 'version', 'state', 'storage', 'history']) {
    const { open, state, marker, paths } = await fixture(t, 'protected')
    const ready = await open().begin()
    state.offline = false
    if (change === 'owner') await writeFile(marker, '{}')
    if (change === 'version') await writeFile(join(paths.logs, 'desktop-start.json'),
      JSON.stringify({ shell: 'electron', dshVersion: '0.4.0-rc.1' }))
    if (change === 'state') state.phase = 'retired'
    if (change === 'storage') await writeFile(join(paths.home, 'storages/workspace.json'), '{')
    if (change === 'history') await rm(join(paths.userRoot, 'upgrade-0.4/current.json'))
    await assert.rejects(ready(approve), /请保留副本/)
    assert.deepEqual(state.calls, ['begin'])
  }
})

test('protection must be refreshed after cancellation and cannot be used as a restore request', async t => {
  const { open, state, recovery } = await fixture(t, 'protected')
  await assert.rejects(open().restore(approve), /当前升级状态/)
  await open().protect(approve)
  assert.deepEqual(state.calls, ['protect'])
  recovery.protectUpgrade = async () => null
  await assert.rejects(open().protect(approve), /未生成/)
  recovery.previewUpgradeProtection = async () => ({ requiredBytes: -1 })
  await assert.rejects(open().protect(approve), /磁盘空间/)
})

test('unknown state, unavailable writer exclusion and changed ownership block every write', async t => {
  const { open, state, marker } = await fixture(t, 'unknown')
  const check = async pattern => {
    await assert.rejects(open().protect(approve), pattern)
    await assert.rejects(open().restore(approve), pattern)
    await assert.rejects(open().begin(), pattern)
    assert.deepEqual(state.calls, [])
  }
  await check(/当前升级状态/)
  state.offline = undefined
  await check(/完全退出/)
  state.offline = true
  await writeFile(marker, '{}')
  await check(/归属/)
  await rm(marker)
  await check({ code: 'ENOENT' })
})

test('an interrupted restore needs confirmation again, without accepting a renderer token or task override', async t => {
  for (const phase of ['started', 'ready', 'restoring']) {
    const { open, state } = await fixture(t, phase)
    const session = open()
    await assert.rejects(session.protect(approve), /当前升级状态/)
    assert.equal(await session.restore(() => ({ token: 'other', tasksReviewed: true })), undefined)
    assert.deepEqual(state.calls, [])
    const result = await session.restore(view => {
      assert.deepEqual(view, { action: phase === 'restoring' ? 'resume' : 'restore', requiredBytes: 8, taskReview: true })
      return true
    })
    assert.equal(result.tasksHeld, true)
    assert.deepEqual(state.calls, ['restore'])
    await assert.rejects(session.restore(approve), /当前升级状态/)
  }
})

test('recheck the lease and phase after user confirmation, before any changes', async t => {
  const { open, state } = await fixture(t)
  await assert.rejects(open().protect(() => { state.offline = false; return true }), /完全退出/)
  state.offline = true
  state.phase = 'started'
  await assert.rejects(open().restore(() => { state.phase = 'ready'; return true }), /当前升级状态/)
  assert.deepEqual(state.calls, [])
})

test('backup cleanup binds a single main-process selection without accepting a path or a token', async t => {
  const { open, recovery, state } = await fixture(t, 'restored')
  const id = 'ab'.repeat(8), token = 'cd'.repeat(32)
  const moved = []
  const trash = async path => { moved.push(path) }
  const backup = ({ paths }) => join(paths.home, '..', 'upgrade-0.4', id, 'data')
  recovery.previewUpgradeCleanup = async options => [{ backup: backup(options), token, bytes: 42 }]
  recovery.cleanupUpgradeBackup = async options => {
    assert.equal(options.token, token)
    await options.trash(backup(options))
  }
  assert.equal(await open().cleanup(() => undefined, trash), false)
  for (const bad of [true, token, '../data', -1, 1]) {
    await assert.rejects(open().cleanup(() => bad, trash), /重新选择/)
  }
  await assert.rejects(open().cleanup(() => { state.offline = false; return 0 }, trash), /完全退出/)
  state.offline = true
  assert.deepEqual(moved, [])
  assert.equal(await open().cleanup(items => {
    assert.deepEqual(items, [{ id, bytes: 42 }])
    return 0
  }, trash), true)
  assert.equal(moved.length, 1)
  recovery.cleanupUpgradeBackup = options => options.trash(options.paths.home)
  await assert.rejects(open().cleanup(() => 0, trash), /副本已变化/)
  recovery.previewUpgradeCleanup = async options => [{ backup: options.paths.home, token, bytes: 42 }]
  await assert.rejects(open().cleanup(() => 0, trash), /无法核对/)
  for (const phase of ['started', 'restoring', 'unknown']) {
    state.phase = phase
    await assert.rejects(open().cleanup(() => 0, trash), /当前升级状态/)
  }
  assert.equal(moved.length, 1)
})
