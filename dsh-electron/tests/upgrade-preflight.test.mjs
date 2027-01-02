import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { assertRetirableStorage, assertUpgradeReady, desktopUpgradeBlock, upgradedEmptyWorkspace } from '../src/upgrade-preflight.mjs'
import { desktopPaths } from '../src/desktop-paths.mjs'
import * as recovery from '../src/upgrade-recovery.mjs'
import { desktopUpgradeSession } from '../src/upgrade-session.mjs'

const dshVersion = '0.4.0-rc.2'
const distribution = 'example'
function fixture(t, platform = 'win32', dataLayout = 'installed', isolated = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'eduwork-preflight-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = { distribution, dataLayout, product: '../product', node: '../runtime/node', configurationOwnership: 'user' }
  const testRoot = isolated ? join(root, 'isolated') : undefined
  const paths = desktopPaths({ platform, settings, testRoot, appRoot: join(root, 'program/resources/app'), appData: join(root, 'data') })
  const history = join(dirname(paths.home), 'upgrade-0.4')
  const owner = join(paths.home, '.eduwork-desktop-home.json')
  const start = join(paths.logs, 'desktop-start.json')
  const storage = join(paths.home, 'storages')
  function put(file, value) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  function store(name, version, initialized = true) {
    const tables = name === 'workspace' ? { workspaces: {}, environments: {} } : { tasks: {} }
    put(join(storage, name + '.json'), { unit: { name, version }, global: { initialized, workspaceIds: [] }, tables })
  }
  function current() {
    put(owner, { schemaVersion: 1, shell: 'electron', distribution })
    put(start, { shell: 'electron', productVersion: '0.5.1', dshVersion })
    store('workspace', 3)
  }
  const block = (options = {}) => desktopUpgradeBlock({ paths, distribution, argv: [], dshVersion, testRoot, ...options })
  return { root, paths, history, owner, start, storage, put, store, current, block }
}

test('the bundled engine version selects the guard, never the desktop version', () => {
  const build = readFileSync(new URL('../scripts/build-shell.mjs', import.meta.url), 'utf8')
  const product = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  assert.match(product, /import \{ readUpgradeState \} from '\.\/upgrade-recovery\.mjs'/)
  assert.match(product, /upgradeBlock = desktopUpgradeBlock\(\{[^}]*\breadUpgradeState\b/)
  assert.match(build, /electronAdapters\.push\([^)]*'upgrade-preflight\.mjs'/)
  assert.match(build, /'import\.meta\.eduworkDshVersion': JSON\.stringify\(coreLock\.packageVersion\)/)
  const paths = new Proxy({}, { get: () => assert.fail('0.3 must keep its original startup path') })
  assert.equal(desktopUpgradeBlock({ paths, dshVersion: '0.3.0-rc.5' }), undefined)
  assert.match(desktopUpgradeBlock({ paths, dshVersion: '0.4.broken' }), /无法确认/)
})

for (const [platform, layout] of [['win32', 'installed'], ['win32', 'portable'], ['linux'], ['darwin']]) {
  test(`empty and initialized 0.4 profiles on ${platform} ${layout ?? ''}`, t => {
    const { paths, block, current, store } = fixture(t, platform, layout)
    assert.equal(block(), undefined)
    for (const path of [paths.home, paths.userData, paths.logs]) assert.equal(existsSync(path), false)
    mkdirSync(paths.userData, { recursive: true }) // Fresh install choice before relaunched Chromium
    assert.equal(block(), undefined)
    current()
    assert.equal(block(), undefined)
    store('schedule', 3)
    assert.equal(block(), undefined)
    assert.equal(existsSync(join(paths.logs, 'desktop-host.log')), false)
  })
}

test('same-directory environments remain independent and a v3 envelope cannot hide migration work', t => {
  const { current, storage, put, block, root, history } = fixture(t)
  current()
  const file = join(storage, 'workspace.json')
  const data = JSON.parse(readFileSync(file))
  const time = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
  for (const id of ['a', 'b']) {
    data.global.workspaceIds.push(id)
    data.tables.workspaces[id] = { ...time, title: 'same', sessionIds: [id], defaultEnvironmentId: 'env' + id }
    data.tables.environments['env' + id] = { ...time, resources: [{ kind: 'dir', path: root }] }
  }
  put(file, data)
  assert.equal(block(), undefined)
  for (const change of [
    d => { d.tables.workspaces.a.path = root },
    d => { delete d.tables.workspaces.a.defaultEnvironmentId },
    d => { d.tables.workspaces.b.defaultEnvironmentId = 'enva' },
    d => { d.tables.workspaces.b.sessionIds = ['a'] },
    d => { d.global.workspaceIds = ['a', 'a'] },
    d => { d.global.pinnedSessionIds = {} },
    d => { d.global.pinnedSessionIds = ['a']; d.global.archivedSessionIds = ['a'] },
    d => { d.global.defaultWorkspaceId = null },
    d => { d.tables.environments.enva.resources[0].path = root + '\0leaf' },
    d => { d.global.pendingMutation = { operation: 'delete', workspaceId: 'a' } },
    d => { delete d.tables.environments.envb },
    d => { d.tables.environments.envb.resources = [] },
    d => { d.tables.environments.orphan = d.tables.environments.enva },
    d => { d.tables = {} },
  ]) {
    const mixed = structuredClone(data)
    change(mixed)
    put(file, mixed)
    assert.match(block(), /无法确认/)
    assert.deepEqual(JSON.parse(readFileSync(file)), mixed)
  }
  put(file, data)
  const task = { record: {}, sessionId: 'a' }
  put(join(storage, 'schedule.json'), { unit: { name: 'schedule', version: 3 }, tables: { tasks: { task } } })
  assert.match(block(), /无法确认/)
  const check = () => block({ readUpgradeState: () => 'ready' })
  const schedule = row => put(join(storage, 'schedule.json'), {
    unit: { name: 'schedule', version: 2 }, tables: { tasks: { task: row } },
  })
  const retained = { record: { id: 'task' }, target: { kind: 'session', sessionId: 'a' } }
  schedule(retained)
  assert.match(check(), /旧版/)
  put(join(history, 'current.json'), 'synthetic')
  assert.equal(check(), undefined)
  for (const invalid of [
    { ...retained, target: { kind: 'session', sessionId: 'orphan' } },
    { ...retained, target: { kind: 'new' } },
    { ...retained, record: { id: 'other' } },
    { ...retained, sessionId: 'b' },
    { ...retained, pendingDelivery: { targetSessionId: 'a' } },
  ]) {
    schedule(invalid)
    assert.match(check(), /旧版/)
  }
})

test('only a normal restart may hand a single well-formed workspace interruption to rc.2', t => {
  const { current, paths, storage, root, put, block, history } = fixture(t)
  current()
  const file = join(storage, 'workspace.json')
  const time = { createdAt: '2026-10-01', updatedAt: '2026-10-01' }
  const env = { ...time, resources: [{ kind: 'dir', path: root }] }
  const row = { ...time, title: 'one', sessionIds: [], defaultEnvironmentId: 'env' }
  const data = JSON.parse(readFileSync(file))
  data.global.workspaceIds = ['w']
  data.tables.workspaces.w = row
  data.tables.environments.env = env
  for (const operation of ['create', 'delete']) {
    delete data.tables.environments.other
    delete data.tables.workspaces.pending
    data.global.pendingMutation = { operation, workspaceId: 'pending' }
    for (const moment of ['marker', 'environment', 'row']) {
      if (moment === 'environment') data.tables.environments.other = env
      if (moment === 'row') data.tables.workspaces.pending = { ...row, defaultEnvironmentId: 'other' }
      put(file, data)
      assert.equal(block(), undefined)
      assert.deepEqual(JSON.parse(readFileSync(file)), data)
      assert.throws(() => assertRetirableStorage(storage), /已保留旧版副本/)
    }
  }
  for (const change of [
    d => { d.global.pendingMutation.operation = 'rename' },
    d => { d.global.pendingMutation.workspaceId = 'w' },
    d => { d.global.pendingMutation.workspaceId = 'unknown' },
    d => { d.tables.environments.extra = env },
    d => { delete d.tables.environments.other },
    d => { d.tables.workspaces.pending.defaultEnvironmentId = 'env' },
    d => { d.tables.workspaces.pending.path = root },
    d => { delete d.tables.workspaces.pending; d.tables.environments.other = {} },
    d => { d.global.pendingMutation.operation = 'create'; d.tables.workspaces.pending.sessionIds.push('a') },
  ]) {
    const broken = structuredClone(data)
    change(broken)
    put(file, broken)
    assert.match(block(), /无法确认/)
  }
  put(file, data)
  put(join(history, 'current.json'), 'synthetic')
  assert.throws(() => assertUpgradeReady({ paths, distribution, dshVersion, readUpgradeState: () => 'started' }), /保留副本/)
  const check = () => block({ readUpgradeState: () => 'ready' })
  assert.equal(check(), undefined)
  const target = { kind: 'new', create: { destination: { kind: 'workspace', workspaceId: 'pending' } } }
  put(join(storage, 'schedule.json'), {
    unit: { name: 'schedule', version: 3 }, tables: { tasks: { t: { record: { id: 't' }, target } } },
  })
  assert.match(check(), /无法确认/)
})

const emptyV2 = {
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: [], defaultWorkspaceId: 'removed', pinnedSessionIds: ['a'] },
  tables: { workspaces: {} },
}

test('a v2 table with unfinished work, residual rows or invalid flags must never be stamped v3', () => {
  for (const change of [
    d => { d.global.initialized = false },
    d => { d.global.pendingMutation = { operation: 'delete', workspaceId: 'removed' } },
    d => { d.global.archivedSessionIds = ['a'] },
    d => { d.global.workspaceIds = ['w'] },
    d => { d.tables.environments = {} },
    d => { d.tables.workspaces.w = { path: 'old' } },
    d => { delete d.tables.workspaces },
  ]) {
    const data = structuredClone(emptyV2)
    change(data)
    assert.equal(upgradedEmptyWorkspace(data), undefined)
  }
})

test('losing the offline handoff before the empty v2 write preserves the original and rollback', async t => {
  const { paths, storage, current, put } = fixture(t)
  current()
  const file = join(storage, 'workspace.json')
  put(file, emptyV2)
  const options = { paths, distribution, recovery, dshVersion, isOffline: () => true }
  const { backup } = await desktopUpgradeSession(options).protect(() => true)
  const interrupted = desktopUpgradeSession({
    ...options, isOffline: () => recovery.readUpgradeState(options) !== 'started',
  })
  await assert.rejects(interrupted.begin(), /退出/)
  assert.deepEqual(JSON.parse(readFileSync(file)), emptyV2)
  assert.deepEqual(JSON.parse(readFileSync(join(backup, 'dsh/storages/workspace.json'))), emptyV2)
  await desktopUpgradeSession(options).restore(() => true)
  assert.equal(recovery.readUpgradeState(options), 'restored')
})

for (const layout of ['installed', 'portable']) {
  test(`${layout} upgrades an initialized empty v2 only after protection and can restore it`, async t => {
    const { paths, storage, start, put, current, block } = fixture(t, 'win32', layout)
    current()
    const file = join(storage, 'workspace.json')
    put(file, emptyV2)
    put(start, { shell: 'electron', dshVersion: '0.3.0-rc.5' })
    const check = () => block({ readUpgradeState: recovery.readUpgradeState })
    const open = () => desktopUpgradeSession({ paths, distribution, isOffline: () => true, recovery, dshVersion })
    const original = readFileSync(file, 'utf8')
    assert.match(check(), /旧版/)
    const { backup } = await open().protect(() => true)
    assert.equal(readFileSync(file, 'utf8'), original)
    const ready = await open().begin()
    assert.deepEqual(JSON.parse(readFileSync(file)), {
      ...emptyV2, unit: { name: 'workspace', version: 3 }, tables: { workspaces: {}, environments: {} },
    })
    assert.equal(readFileSync(join(backup, 'dsh/storages/workspace.json'), 'utf8'), original)
    assert.match(check(), /升级未完成/)
    put(start, { shell: 'electron', dshVersion })
    assert.equal(await ready(() => true), true)
    assert.equal(check(), undefined)
    await open().restore(() => true)
    assert.equal(readFileSync(file, 'utf8'), original)
  })

  test(`ready ${layout} upgrades check task targets independently of the schedule table version`, t => {
    const { current, storage, put, block, root, history } = fixture(t, 'win32', layout)
    current()
    const file = join(storage, 'schedule.json')
    const time = { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
    put(join(storage, 'workspace.json'), {
      unit: { name: 'workspace', version: 3 }, global: { initialized: true, workspaceIds: ['w'] },
      tables: {
        workspaces: { w: { ...time, title: 'one', sessionIds: ['existing'], defaultEnvironmentId: 'env' } },
        environments: { env: { ...time, resources: [{ kind: 'dir', path: root }] } },
      },
    })
    const check = () => block({ readUpgradeState: () => 'ready' })
    const cwd = join(root, 'unregistered')
    const fresh = { kind: 'new', create: { cwd } }
    const once = { kind: 'new_once', sessionId: 'reserved', create: {} }
    const task = target => ({ record: { id: 'a' }, target })
    const save = (version, a, other = {}) => put(file, {
      unit: { name: 'schedule', version }, tables: { tasks: { a, ...other } },
    })
    save(2, task(fresh))
    assert.match(check(), /旧版/)
    put(join(history, 'current.json'), 'synthetic')
    assert.match(block({ readUpgradeState: () => 'started' }), /升级未完成/)
    for (const version of [2, 3]) {
      for (const target of [
        fresh, once, { ...once, create: { cwd, agentPreset: 'default' } },
        { kind: 'new', create: {} }, { kind: 'session', sessionId: 'existing' },
      ]) {
        save(version, task(target))
        const original = readFileSync(file)
        assert.equal(check(), undefined)
        assert.deepEqual(readFileSync(file), original)
      }
      for (const invalid of [
        { ...task(fresh), sessionId: 'legacy' },
        { ...task(fresh), record: { id: 'other' } },
        { ...task(fresh), pendingDelivery: { targetSessionId: 'reserved' } },
        task({ kind: 'session', sessionId: 'orphan' }),
        task({ ...once, sessionId: 'existing' }), task({ ...once, sessionId: '' }),
        task({ ...fresh, sessionId: 'unexpected' }), task({ kind: 'new' }),
        task({ ...fresh, create: { cwd: 'relative' } }),
        task({ ...fresh, create: { cwd, destination: { kind: 'default' } } }),
        task({ ...fresh, create: { destination: { kind: 'workspace', workspaceId: 'missing' } } }),
        task({ ...fresh, create: { destination: { kind: 'unknown' } } }),
      ]) {
        save(version, invalid)
        assert.match(check(), /旧版|无法确认/)
      }
      save(version, task(once), { b: { record: { id: 'b' }, target: once } })
      assert.match(check(), /旧版|无法确认/)
    }
    const receipt = {
      targetSessionId: 'standalone', messageId: 'delivered',
      scheduledAt: '2026-01-01T00:00:00.000Z', deliveredAt: '2026-01-01T00:00:01.000Z',
    }
    const delivered = {
      ...task({ kind: 'session', sessionId: 'standalone' }), status: 'ended',
      involvedSessionIds: ['standalone'], lastDelivery: receipt,
      deliveryHistory: { records: [{ ...receipt, prompt: 'reminder' }] },
    }
    save(3, delivered)
    assert.equal(check(), undefined)
    const duplicate = { record: { id: 'b' }, target: { ...once, sessionId: 'standalone' } }
    save(3, delivered, { b: duplicate })
    assert.match(check(), /无法确认/)
    save(3, task(duplicate.target), { b: { ...delivered, record: { id: 'b' } } })
    assert.match(check(), /无法确认/)
    for (const change of [
      { involvedSessionIds: [] }, { lastDelivery: null }, { deliveryHistory: { records: [] } },
      { lastDelivery: { ...receipt, messageId: 'different' } },
      { lastDelivery: { ...receipt, targetSessionId: 'existing' } },
      { pendingDelivery: { targetSessionId: 'standalone' } },
    ]) {
      save(3, { ...delivered, ...change })
      assert.match(check(), /无法确认/)
    }
    for (const destination of [
      { kind: 'workspace', workspaceId: 'w' }, { kind: 'directory', cwd }, { kind: 'default' },
    ]) {
      const b = { record: { id: 'b' }, target: { ...once, create: { destination } } }
      save(3, task(fresh), { b })
      assert.equal(check(), undefined)
      save(3, { ...task(fresh), pendingDelivery: { targetSessionId: 'pending' } }, { b })
      assert.match(check(), /无法确认/)
    }
  })
}

test('an empty linked root or a pending migration cannot take the fresh-install path', t => {
  const { root, paths, block } = fixture(t)
  assert.match(block({ migrationPending: true }), /待处理的迁移记录/)
  const other = join(root, 'external')
  mkdirSync(other)
  mkdirSync(dirname(paths.userRoot), { recursive: true })
  symlinkSync(other, paths.userRoot, process.platform === 'win32' ? 'junction' : 'dir')
  assert.match(block(), /无法确认/)
  assert.equal(existsSync(paths.userData), false)
})

test('an isolated test data root neither reads nor uses receipts outside that root', t => {
  const { paths, block, current, put, store } = fixture(t, 'win32', 'portable', true)
  put(join(paths.userRoot, '.eduwork-migration.json'), {})
  assert.equal(block(), undefined)
  current()
  assert.equal(block(), undefined)
  store('workspace', 2)
  assert.match(block(), /旧版/)
})

test('old and partially converted tables stop even when a new launch log already exists', t => {
  const { current, store, block, put, start } = fixture(t)
  current()
  store('workspace', 2)
  assert.match(block(), /旧版/)
  store('workspace', 3)
  for (const old of [1, 2]) {
    store('schedule', old)
    assert.match(block(), /旧版/)
  }
  store('schedule', 3)
  put(start, { shell: 'electron', dshVersion: '0.3.0-rc.5' })
  assert.match(block(), /旧版/)
})

test('browser-only, session-only and imported data without version evidence cannot count as fresh', t => {
  const { paths, block, put } = fixture(t)
  const draft = join(paths.userData, 'Local Storage', 'draft')
  put(draft, 'synthetic')
  assert.match(block(), /无法确认/)
  assert.equal(readFileSync(draft, 'utf8'), 'synthetic')
  rmSync(paths.userData, { recursive: true })
  put(join(paths.home, 'sessions', 'entry'), 'synthetic')
  assert.match(block(), /无法确认/)
  rmSync(paths.home, { recursive: true })
  assert.match(block({ argv: ['--eduwork-migration', 'synthetic'] }), /旧版/)
  put(join(paths.userRoot, '.eduwork-migration.json'), {})
  assert.match(block(), /无法确认/)
})

test('unknown, damaged, incomplete and foreign profiles stop without exposing paths or contents', t => {
  const { current, store, put, block, start, owner, storage } = fixture(t)
  current()
  for (const [path, value] of [
    [owner, '{secret'], [owner, { schemaVersion: 1, shell: 'electron', distribution: 'other' }],
    [start, { shell: 'electron', dshVersion: '0.4.bad' }],
    [join(storage, 'workspace.json'), { unit: { name: 'schedule', version: 3 }, tables: {} }],
    [join(storage, 'workspace.json'), { unit: { name: 'workspace', version: 3 }, tables: [] }],
    [start, '{secret'],
  ]) {
    put(path, value)
    const message = block()
    assert.match(message, /无法确认/)
    assert.doesNotMatch(message, /secret|\.json/)
    current()
  }
  store('workspace', 3, false)
  assert.match(block(), /无法确认/)
  store('workspace', 4)
  assert.match(block(), /无法确认/)
  rmSync(join(storage, 'workspace.json'))
  assert.match(block(), /无法确认/)
})

test('only ready and retired generations with verified live data can authorize ordinary startup', t => {
  const { block, history, current, put, store, paths } = fixture(t)
  put(join(history, 'current.json'), 'synthetic')
  const check = phase => block({ readUpgradeState: options => {
    assert.equal(options.paths, paths)
    assert.equal(options.distribution, distribution)
    return phase
  } })
  assert.match(check('ready'), /无法确认/)
  assert.match(check('retired'), /无法确认/)
  current()
  assert.match(block(), /升级记录/)
  assert.match(check('restoring'), /恢复尚未完成/)
  assert.match(check('restored'), /已回退/)
  assert.match(check('started'), /未完成/)
  assert.match(check('protected'), /是否继续升级/)
  for (const phase of ['unknown', 'none', 'future']) assert.match(check(phase), /升级记录/)
  assert.match(block({ readUpgradeState: () => { throw Error('bad receipt') } }), /无法确认/)
  assert.equal(check('ready'), undefined)
  assert.equal(check('retired'), undefined)
  store('workspace', 2)
  assert.match(check('ready'), /旧版/)
  assert.match(check('retired'), /旧版/)
})

for (const layout of ['installed', 'portable']) {
  test(layout + ' recovers an unacknowledged launch only after confirmation with an offline owner', async t => {
    const { paths, start, storage, put, store, current, block } = fixture(t, 'win32', layout)
    let offline = true
    const options = { paths, distribution, isOffline: () => offline }
    const open = () => desktopUpgradeSession({ ...options, recovery, dshVersion })
    const read = () => recovery.readUpgradeState(options)
    const check = () => block({ readUpgradeState: recovery.readUpgradeState })
    const session = join(paths.home, 'sessions', 'thread', 'session.jsonl')
    const old = 'old session\n'
    const newer = 'old session\nnew message\n'
    current()
    put(start, { shell: 'electron', dshVersion: '0.3.0-rc.5' })
    store('workspace', 2)
    store('schedule', 1)
    put(session, old)
    assert.match(check(), /旧版/)
    assert.equal(await open().protect(() => false), undefined)
    assert.equal(read(), 'none')
    await assert.rejects(open().protect(() => { offline = false; return true }), /完全退出/)
    assert.equal(read(), 'none')
    offline = true
    const { backup } = await open().protect(view => view.action === 'protect' && view.requiredBytes > 0)
    const ready = await open().begin()
    offline = false
    current()
    put(session, newer)
    // The old task table is still present. A responsive Host alone is
    // insufficient to turn a partially converted profile into ready.
    await assert.rejects(ready(() => true), /保留副本/)
    assert.equal(read(), 'started')
    assert.match(check(), /升级未完成/)
    await assert.rejects(open().restore(assert.fail), /完全退出/)
    offline = true
    assert.equal(await open().restore(() => false), undefined)
    assert.equal(readFileSync(session, 'utf8'), newer)
    await assert.rejects(open().restore(() => { offline = false; return true }), /完全退出/)
    assert.equal(read(), 'started')
    offline = true
    const { archived, tasksHeld } = await open().restore(view =>
      view.action === 'restore' && view.requiredBytes > 0 && view.taskReview === true)
    assert.equal(tasksHeld, true)
    assert.equal(existsSync(join(storage, 'schedule.json')), false)
    assert.equal(readFileSync(join(backup, 'dsh/sessions/thread/session.jsonl'), 'utf8'), old)
    assert.equal(readFileSync(join(archived, 'dsh/sessions/thread/session.jsonl'), 'utf8'), newer)
    assert.equal(readFileSync(session, 'utf8'), old)
    assert.equal(read(), 'restored')
    assert.match(check(), /已回退/)
  })

  test(layout + ' retains startup evidence after retirement and retries only an already retired copy', async t => {
    const { root, paths, history, owner, start, storage, put, store, current, block } = fixture(t, 'win32', layout)
    const options = { paths, distribution, isOffline: () => true }
    const check = () => block({ readUpgradeState: recovery.readUpgradeState })
    const open = () => desktopUpgradeSession({ ...options, recovery, dshVersion })
    const retry = { retryRetired: true }
    const first = () => 0
    current()
    store('workspace', 2)
    put(start, { shell: 'electron', dshVersion: '0.3.0-rc.5' })
    const { backup } = await open().protect(() => true)
    assert.match(check(), /是否继续升级/)
    const ready = await open().begin()
    current()
    assert.match(check(), /升级未完成/)
    await ready(() => true)
    assert.equal(check(), undefined)
    assert.equal(await open().cleanup(first, assert.fail), false)
    await assert.rejects(open().cleanup(first, assert.fail, retry), /当前升级状态/)

    // Simulate a previously consented retirement whose move to trash failed.
    const retire = { ...options, retireCurrent: true }
    const [{ token }] = await recovery.previewUpgradeCleanup(retire)
    await assert.rejects(recovery.cleanupUpgradeBackup({ ...retire, token, trash: () => { throw Error('busy') } }), /busy/)
    assert.equal(recovery.readUpgradeState(options), 'retired')
    assert.equal(check(), undefined)
    await assert.rejects(open().restore(assert.fail), /当前升级状态/)
    await assert.rejects(open().protect(assert.fail), /当前升级状态/)
    await assert.rejects(open().begin(), /当前升级状态/)
    const workspace = join(storage, 'workspace.json')
    const data = JSON.parse(readFileSync(workspace))
    const broken = () => put(workspace, { ...data, global: { ...data.global, pendingMutation: {} } })
    await assert.rejects(open().cleanup(() => { broken(); return 0 }, assert.fail, retry), /保留/)
    assert.ok(check())
    assert.ok(existsSync(backup))
    put(workspace, data)
    const schedule = join(storage, 'schedule.json')
    for (const version of [2, 3]) {
      const task = { record: { id: 't' }, target: { kind: 'new', create: {} }, pendingDelivery: {} }
      put(schedule, { unit: { name: 'schedule', version }, tables: { tasks: { t: task } } })
      assert.ok(check())
      await assert.rejects(open().cleanup(first, assert.fail, retry), /保留/)
    }
    store('schedule', 3)
    // The provider resolves the actual case of a Windows directory.
    const lower = process.platform === 'win32'
      ? Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, typeof v === 'string' ? v.toLowerCase() : v]))
      : paths
    const reopened = desktopUpgradeSession({ ...options, paths: lower, recovery, dshVersion })
    assert.equal(await reopened.cleanup(first, path => {
      assert.equal(path, backup)
      renameSync(path, join(root, 'synthetic-trash'))
    }, retry), true)
    assert.equal(check(), undefined)
    assert.equal(await open().cleanup(first, assert.fail, retry), false)
    put(owner, { schemaVersion: 1, shell: 'electron', distribution: 'foreign' })
    assert.ok(check())
    current()
    rmSync(join(history, 'current.json'))
    assert.ok(check())
  })
}

test('the legacy portable helper cannot open a 0.4 profile even on a normal update', async t => {
  const { block, current, paths } = fixture(t, 'win32', 'portable')
  const argv = ['EduWork.exe', '--update-health-file', join(paths.root, 'health.ok')]
  assert.match(block({ argv }), /便携更新器/)
  assert.equal(block({ argv, dshVersion: '0.3.0-rc.5' }), undefined)
  current()
  const upgradeBlock = block({ argv })
  assert.match(upgradeBlock, /便携更新器/)
  const product = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const choose = product.slice(product.indexOf('async function chooseInstalledData('), product.indexOf('export function installEduworkFromDmg('))
  const result = await runInNewContext(choose + '\nchooseInstalledData()', { process: { argv }, upgradeBlock })
  assert.equal(result.action, 'cancel')
  assert.equal(existsSync(argv[2]), false)
  assert.equal(existsSync(paths.userData), false)
})

test('a linked data directory is not considered an empty target', t => {
  const { block, paths, root } = fixture(t)
  const other = join(root, 'other')
  mkdirSync(other)
  mkdirSync(dirname(paths.home), { recursive: true })
  symlinkSync(other, paths.home, process.platform === 'win32' ? 'junction' : 'dir')
  assert.match(block(), /无法确认/)
})

test('0.4 first run offers no import and checks the target again after confirmation', async () => {
  const readUpgradeState = () => 'none'
  const product = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const choose = product.slice(product.indexOf('async function chooseInstalledData('), product.indexOf('export function installEduworkFromDmg('))
  for (const [response, changed, expected] of [[1, false, 'cancel'], [0, true, 'cancel'], [0, false, 'fresh']]) {
    let writes = 0
    const result = await runInNewContext(choose + '\nchooseInstalledData()', {
      upgradeBlock: undefined, pendingInstalledMigration: undefined, legacyDesktopEngine: () => false,
      paths: {}, settings: {}, process: { argv: [], env: {} }, firstRunPending: async () => true,
      readUpgradeState,
      desktopUpgradeBlock: options => {
        assert.equal(options.readUpgradeState, readUpgradeState)
        return changed ? '目录已变更' : undefined
      },
      mkdirSync: () => { writes++ },
      dialog: { showMessageBox: async options => {
        assert.deepEqual([...options.buttons], ['全新开始', '退出'])
        assert.equal(options.defaultId, 1)
        return { response }
      } },
    })
    assert.equal(result.action, expected)
    assert.equal(writes, expected === 'fresh' ? 1 : 0)
  }
})

test('temporary startup exits after a single warning without activating a profile or relaunching', async () => {
  const product = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const choose = product.slice(product.indexOf('async function chooseInstalledData('), product.indexOf('export function installEduworkFromDmg('))
  const dialogs = []
  const result = await runInNewContext(choose + '\nchooseInstalledData()', {
    upgradeBlock: 'synthetic', process: { argv: [] }, dialog: { showMessageBox: async options => dialogs.push(options) },
  })
  assert.equal(result.action, 'cancel')
  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0].message, 'synthetic')
  assert.equal(dialogs[0].buttons.length, 1)
  const native = readFileSync(new URL('../src/native-desktop.mjs', import.meta.url), 'utf8')
  assert.match(native, /if \(firstRunAction === 'cancel'\) \{ app\.quit\(\); return \}/)
})
