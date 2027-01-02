import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { updateCoordinator } from '../src/update-coordinator.mjs'
import { softwareUpdateControl } from '../src/software-update-control.mjs'

const semver = pathToFileURL(createRequire(new URL('../../scripts/electron-builder/package.json', import.meta.url)).resolve('semver')).href
const hook = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === 'semver' && /\/(portable-migration-upgrade|portable-installer-feed)\.mjs$/.test(context.parentURL) ? semver : specifier, context)
} })
const { createPortableMigration, locateInstalledEduwork, verifyInstalledSelfLocation, withdrawPendingMigration } = await import('../src/portable-migration-upgrade.mjs')
hook.deregister()

const version = '0.4.14'
const target = version => ({ provider: 'github', channel: 'stable', version, bytes: 200, sha256: 'a'.repeat(64),
  fileName: `EduWork-Setup-${version}-x64.exe`, url: `https://github.com/ECNU/EduWork/releases/download/v${version}/EduWork-Setup-${version}-x64.exe` })
const update = { enabled: true, userEnabled: true, policy: 'stable', state: 'available', latestVersion: '0.4.15', portableMigration: target('0.4.15') }
const idle = () => true
const tick = () => new Promise(resolve => setImmediate(resolve))

function fixture(overrides = {}, failAt) {
  const seen = []
  const step = (name, value) => async () => {
    seen.push(name)
    if (name === failAt) {
      if (name === 'confirm') return false
      throw Error(name)
    }
    return value
  }
  const migration = createPortableMigration({ source: { provider: 'github' }, version,
    reserve: async (_policy, allowed) => {
      await step('reserve')()
      if (!allowed(update)) throw Error('no longer authorized')
      return () => seen.push('release')
    },
    download: step('download', 'installer.exe'), verify: step('verify'), cleanup: step('cleanup'),
    preflight: step('preflight', {}), inspectTasks: step('inspect', true), confirm: step('confirm', true),
    stop: step('stop'), intents: { write: step('write', { id: 'intent' }), claim: step('claim', step('unlock')), remove: step('remove') },
    launch: step('launch'), quit: () => seen.push('quit'), report: () => seen.push('report'), ...overrides })
  return { migration, seen }
}

test('only an authorized winning update is offered and a ZIP relaunch silences same-version migration', () => {
  assert.equal(createPortableMigration({ source: null }), null)
  const { migration } = fixture()
  assert.equal(migration.state(update).mode, 'upgrade')
  for (const change of [{ userEnabled: false }, { installOnQuit: true }, { installOnNextStart: true }, { state: 'ready' }, { state: 'installed' }, { state: 'checking' }]) {
    assert.equal(migration.state({ ...update, ...change }), undefined)
  }
  const same = { ...update, state: 'up_to_date', latestVersion: version, portableMigration: target(version) }
  assert.equal(migration.state(same).mode, 'same-version')
  assert.equal(migration.state({ ...same, relaunchedVersion: version }), undefined)
  assert.equal(fixture({ justUpdated: true }).migration.state(same), undefined)
})

test('same-version hints explain missing actions without authorizing a download or revealing the installer', async () => {
  const same = { ...update, state: 'up_to_date', latestVersion: version, portableMigration: target(version) }
  for (const [change, expected, justUpdated] of [
    [{ state: 'idle' }, 'check'], [{ state: 'checking' }, 'check'],
    [{ state: 'error', failedOperation: 'check' }, 'offline'], [{ state: 'installed' }, 'restart'],
    [{ relaunchedVersion: version }, 'restart'], [{}, 'restart', true],
    [{ portableMigration: undefined }, 'unavailable'], [{ portableMigration: { ...target(version), sha256: '' } }, 'unavailable'],
    [{ userEnabled: false }, undefined], [{ enabled: false }, undefined], [{ installOnQuit: true }, undefined],
    [{ state: 'downloading' }, undefined], [{ state: 'error', failedOperation: 'install' }, undefined],
  ]) {
    const { migration, seen } = fixture({ justUpdated })
    const software = { action: async () => ({ update: { ...same, ...change } }) }
    const coordinator = updateCoordinator({ migration, software, content: { snapshot: () => ({}) } })
    const status = await coordinator.action('status')
    assert.equal(status.portableMigrationHint, expected)
    assert.equal(status.portableMigration, undefined)
    assert.equal(status.update.portableMigration, undefined)
    await assert.rejects(coordinator.action('download-portable-migration'), /请等待|没有可用/)
    assert.deepEqual(seen, [])
  }
  for (const current of [same, update]) {
    const { migration } = fixture()
    const coordinator = updateCoordinator({ migration, software: { action: async () => ({ update: current }) }, content: { snapshot: () => ({}) } })
    const status = await coordinator.action('status')
    assert.equal(status.portableMigrationHint, undefined)
    assert.equal(status.portableMigration?.mode ?? status.update.migrationMode, current === same ? 'same-version' : 'upgrade')
  }
})

test('migration stays ready and busy while waiting for quit confirmation, and enters applying only after approval', async () => {
  const confirmation = Promise.withResolvers(), enteredConfirm = Promise.withResolvers()
  const stopping = Promise.withResolvers(), enteredStop = Promise.withResolvers()
  const { migration } = fixture({
    confirm: async () => { enteredConfirm.resolve(); return confirmation.promise },
    stop: async () => { enteredStop.resolve(); return stopping.promise },
  })
  await migration.start('download', update, idle)
  const run = migration.start('install', update, idle)
  await enteredConfirm.promise
  assert.equal(migration.state(update).state, 'ready')
  assert.equal(migration.state(update).busy, true)
  confirmation.resolve(true)
  await enteredStop.promise
  assert.equal(migration.state(update).state, 'applying')
  stopping.resolve()
  await run
})

test('ready releases the download reservation and strict handoff advances only after each prior step', async () => {
  for (const failAt of ['verify', 'preflight', 'inspect', 'confirm', 'stop', 'write', 'launch', undefined]) {
    const { migration, seen } = fixture({}, failAt)
    await migration.start('download', update, idle)
    assert.equal(migration.state(update).state, 'ready')
    assert.equal(migration.busy, false)
    assert.deepEqual(seen.splice(0), ['reserve', 'download', 'release'])
    await migration.start('install', update, idle)
    const steps = ['reserve', 'verify', 'preflight', 'inspect', 'confirm', 'stop', 'write', 'launch', 'quit']
    const tail = { verify: ['cleanup', 'report'], confirm: [], write: ['cleanup', 'report'], launch: ['claim', 'remove', 'unlock', 'cleanup', 'report'] }
    assert.deepEqual(seen, failAt ? [...steps.slice(0, steps.indexOf(failAt) + 1), ...(tail[failAt] ?? ['report']), 'release'] : [...steps, 'release'])
    if (failAt === 'confirm') assert.equal(migration.state(update).state, 'ready')
    else if (failAt) assert.equal(migration.state(update).failedOperation, 'install')
  }
})

test('download and verification remain cancellable and cancellation is silent', async () => {
  for (const stage of ['downloading', 'verifying']) {
    const { migration, seen } = fixture({ download: async (_, { signal, onProgress }) => {
      onProgress({ stage, downloadedBytes: 50, totalBytes: 200 })
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    } })
    const run = migration.start('download', update, idle)
    await tick()
    assert.equal(migration.state(update).state, stage)
    assert.equal(migration.state(update).downloadedBytes, 50)
    assert.equal(migration.state(update).cancellable, true)
    migration.cancel()
    assert.equal(migration.state(update).cancellable, false)
    await run
    assert.deepEqual(seen, ['reserve', 'release'])
    assert.equal(migration.state(update).state, 'available')
  }
})

test('disabling, switching, changed authorization and ordinary quit discard the unhanded installer', async () => {
  for (const changed of [{ userEnabled: false }, { policy: 'development' }, { portableMigration: undefined },
    { portableMigration: { ...update.portableMigration, sha256: 'b'.repeat(64) } }, null]) {
    const { migration, seen } = fixture()
    await migration.start('download', update, idle)
    assert.equal(migration.state({ ...update, state: 'checking', portableMigration: undefined }), undefined)
    assert.equal(migration.state(update).state, 'ready')
    if (changed) assert.notEqual(migration.state({ ...update, ...changed })?.state, 'ready')
    await migration.close()
    assert.deepEqual(seen, ['reserve', 'download', 'release', 'cleanup'])
  }
})

test('ordinary close during the strict stop does not create a migration intent', async () => {
  const stopping = Promise.withResolvers(), stopped = Promise.withResolvers()
  const { migration, seen } = fixture({ stop: () => { stopping.resolve(); return stopped.promise } })
  await migration.start('download', update, idle)
  const install = migration.start('install', update, idle)
  await stopping.promise
  const close = migration.close()
  stopped.resolve()
  await Promise.all([install, close])
  assert.ok(seen.includes('cleanup'))
  assert.ok(!seen.includes('write'))
})

async function migrationCoordinator(t, { beforeChannel, beforeCheck, duringDownload } = {}) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'eduwork-update-admission-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const fileName = 'EduWork-Setup-0.4.15-x64.exe'
  let policy = 'development', downloads = 0, checks = 0
  const status = () => ({ update: { enabled: true, policy, state: 'available', latestVersion: '0.4.15',
    portableMigration: policy === 'development' ? { provider: 'github', channel: 'stable', version: '0.4.15', fileName,
      bytes: 1024, sha256: 'a'.repeat(64), url: `https://github.com/ECNU/EduWork/releases/download/v0.4.15/${fileName}` } : undefined } })
  const backend = { async action(action) {
    if (action === 'use-stable-updates') { await beforeChannel?.(); policy = 'stable' }
    if (action === 'check-updates') await beforeCheck?.()
    return status()
  }, async close() {} }
  const software = await softwareUpdateControl({ dataRoot, version: '0.4.14', policy, start: async () => backend })
  const migration = createPortableMigration({ source: { provider: 'github' }, version: '0.4.14',
    reserve: (...args) => software.reserveIdle(...args), download: async () => { downloads++; await duringDownload?.(); return 'installer.exe' },
    cleanup: async () => {}, verify: async () => assert.fail('must not verify while content is active') })
  const content = { state: {}, snapshot: () => ({ state: 'available' }), async selectPolicy() {}, async check() { checks++ },
    download: () => assert.fail('must not download content alongside installer'), async close() {} }
  const coordinator = updateCoordinator({ software, content, migration })
  t.after(() => coordinator.close())
  return { coordinator, content, downloads: () => downloads, checks: () => checks }
}

test('a queued channel switch invalidates a migration candidate before download', async t => {
  const channel = Promise.withResolvers(), switching = Promise.withResolvers()
  const { coordinator, downloads } = await migrationCoordinator(t, { beforeChannel: () => { switching.resolve(); return channel.promise } })
  const changed = coordinator.action('use-stable-updates')
  await switching.promise
  try { await assert.rejects(coordinator.action('download-update'), /完成当前内容更新/) }
  finally { channel.resolve(); await changed }
  assert.equal(downloads(), 0)
  assert.equal((await coordinator.action('status')).update.migrationMode, undefined)
})

test('an ordinary check waiting on software cannot start a content check after migration starts', async t => {
  const check = Promise.withResolvers(), checking = Promise.withResolvers(), download = Promise.withResolvers()
  const { coordinator, checks } = await migrationCoordinator(t, { beforeCheck: () => { checking.resolve(); return check.promise }, duringDownload: () => download.promise })
  const ordinary = coordinator.action('check-updates')
  await checking.promise
  try {
    await coordinator.action('download-update')
    check.resolve()
    await ordinary
    assert.equal(checks(), 0)
  } finally { check.resolve(); download.resolve() }
})

test('migration blocks both download and handoff while content is busy, pending or on trial', async t => {
  const { coordinator, content, downloads } = await migrationCoordinator(t)
  for (const state of ['busy', 'pending', 'trial']) {
    const owner = state === 'busy' ? content : content.state
    owner[state] = true
    await assert.rejects(coordinator.action('download-update'), /完成当前内容更新/)
    delete owner[state]
  }
  assert.equal(downloads(), 0)
  await coordinator.action('download-update')
  await new Promise(resolve => setImmediate(resolve))
  const { update } = await coordinator.action('status')
  assert.equal(update.state, 'ready')
  assert.equal(update.canSchedule, false)
  assert.equal(update.installOnNextStart, false)
  assert.equal(update.installOnQuit, false)
  assert.equal(update.portableMigration, undefined)
  for (const state of ['busy', 'pending', 'trial']) {
    const owner = state === 'busy' ? content : content.state
    owner[state] = true
    await assert.rejects(coordinator.action('install-update'), /完成当前内容更新/)
    delete owner[state]
  }
  await assert.rejects(coordinator.action('schedule-update'), /仅支持/)
})

test('locateInstalledEduwork invokes helper locate mode and validates status payload', async () => {
  let captured
  const found = await locateInstalledEduwork({
    helper: 'C:\\Portable\\resources\\update\\EduWork-Updater.exe',
    distribution: 'eduwork',
    parentPid: 1234,
    run: async (file, args) => {
      captured = { file, args }
      return { stdout: JSON.stringify({ status: 'found', root: 'D:\\Apps\\EduWork', executable: 'D:\\Apps\\EduWork\\EduWork-Electron.exe', version: '0.5.0' }) + '\n' }
    },
  })
  assert.deepEqual(captured, {
    file: 'C:\\Portable\\resources\\update\\EduWork-Updater.exe',
    args: ['portable-migration', '--mode', 'locate', '--distribution', 'eduwork', '--parent-pid', '1234'],
  })
  assert.equal(found.status, 'found')
  assert.equal(found.root, 'D:\\Apps\\EduWork')

  const missing = await locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"not_installed"}\n' }),
  })
  assert.equal(missing.status, 'not_installed')

  await assert.rejects(locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"unexpected"}' }),
  }), /无法解析安装版位置查询结果/)

  await assert.rejects(locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"found","root":"relative\\\\path","executable":"D:\\\\Apps\\\\EduWork\\\\EduWork-Electron.exe","version":"0.5.0"}' }),
  }), /缺少必要字段或路径无效/)

  await assert.rejects(locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"found","root":"D:\\\\Apps\\\\EduWork","executable":"C:\\\\Other\\\\EduWork-Electron.exe","version":"0.5.0"}' }),
  }), /主程序路径与根目录不一致/)

  const corruptWithCandidates = await locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"corrupt","candidateRoots":["C:\\\\Apps\\\\EduWork","D:\\\\Apps\\\\EduWork"],"error":"mismatch"}\n' }),
  })
  assert.equal(corruptWithCandidates.status, 'corrupt')
  assert.deepEqual(corruptWithCandidates.candidateRoots, ['C:\\Apps\\EduWork', 'D:\\Apps\\EduWork'])

  await assert.rejects(locateInstalledEduwork({
    helper: 'helper.exe', distribution: 'eduwork', parentPid: 1234,
    run: async () => ({ stdout: '{"status":"corrupt","candidateRoots":["relative\\\\bad"]}' }),
  }), /无效候选目录/)

  const selfVerified = await verifyInstalledSelfLocation({
    helper: 'D:\\Apps\\EduWork\\resources\\update\\EduWork-Updater.exe',
    distribution: 'eduwork',
    targetRoot: 'D:\\Apps\\EduWork',
    run: async (file, args) => {
      assert.deepEqual(args, ['inspect-install', '--mode', 'installed-self', '--distribution', 'eduwork', '--target', 'D:\\Apps\\EduWork'])
      return { stdout: JSON.stringify({ status: 'found', root: 'D:\\Apps\\EduWork', executable: 'D:\\Apps\\EduWork\\EduWork-Electron.exe', version: '0.5.0' }) }
    },
  })
  assert.equal(selfVerified.root, 'D:\\Apps\\EduWork')

  await assert.rejects(verifyInstalledSelfLocation({
    helper: 'helper.exe', distribution: 'eduwork', targetRoot: 'C:\\Copy\\EduWork',
    run: async () => ({ stdout: JSON.stringify({ status: 'found', root: 'D:\\Apps\\EduWork', executable: 'D:\\Apps\\EduWork\\EduWork-Electron.exe', version: '0.5.0' }) }),
  }), /不一致/)
})

test('withdrawPendingMigration guards receipt race, unverifiable state, and secondary busy root while allowing confirmed offline withdrawal', async () => {
  const runCase = async overrides => {
    let released = 0, withdraws = 0
    const err = await withdrawPendingMigration({
      claim: async () => () => { released += 1 },
      readReceipt: () => null,
      locate: async () => ({ status: 'not_installed' }),
      statPath: async () => { const e = new Error('missing'); e.code = 'ENOENT'; throw e },
      listProcesses: async () => [],
      runWithdraw: async () => { withdraws += 1 },
      ...overrides,
    }).then(() => null, e => e)
    return { err, released, withdraws }
  }

  // 1. Receipt appeared while user sat on dialog -> 0 withdraws, claim released
  const r1 = await runCase({ readReceipt: () => ({ sourceRoot: 'C:\\Portable' }) })
  assert.match(r1.err?.message ?? '', /数据已迁移/)
  assert.deepEqual([r1.withdraws, r1.released], [0, 1])

  // 2. Unverifiable default ancestor (permission denied / non-fixed drive) -> 0 withdraws, claim released
  const r2 = await runCase({
    locate: async () => ({ status: 'corrupt', unverifiable: true, error: 'ancestor unreadable' }),
  })
  assert.match(r2.err?.message ?? '', /ancestor unreadable/)
  assert.deepEqual([r2.withdraws, r2.released], [0, 1])

  // 3. Mismatched dual keys: first candidate offline (ENOENT), second candidate has running process -> 0 withdraws, claim released
  const r3 = await runCase({
    locate: async () => ({ status: 'corrupt', candidateRoots: ['X:\\Offline\\EduWork', 'D:\\Live\\EduWork'] }),
    statPath: async p => {
      if (p.startsWith('X:')) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
      return {}
    },
    listProcesses: async p => p.startsWith('D:') ? [{ pid: 42 }] : [],
  })
  assert.match(r3.err?.message ?? '', /请先正常退出安装版/)
  assert.deepEqual([r3.withdraws, r3.released], [0, 1])

  // 4. Confirmed offline corrupt registration (even with format error on DisplayVersion) -> 1 withdraw, claim released
  const r4 = await runCase({
    locate: async () => ({ status: 'corrupt', candidateRoots: ['X:\\Offline\\EduWork'], error: 'invalid DisplayVersion type' }),
    statPath: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e },
  })
  assert.equal(r4.err, null)
  assert.deepEqual([r4.withdraws, r4.released], [1, 1])
})
