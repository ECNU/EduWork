import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import * as profile from '../../dsh-host/product-profile.mjs'
import { firstRunPending, firstRunPendingSync, firstRunDialogs, resolveFirstRunData } from '../src/first-run.mjs'
import { bootstrapKey, markBootstrapProfile, reclaimBootstrapPaths, removeBootstrapLock, removeBootstrapProfile } from '../src/bootstrap-profile.mjs'

test('first-run detection applies only to the Windows installed layout', async () => {
  const list = () => assert.fail('other layouts must not inspect the target')
  for (const [platform, dataLayout] of [['darwin', 'installed'], ['linux', 'installed'], ['win32', undefined], ['win32', 'portable']])
    assert.equal(await firstRunPending({ userRoot: 'unused', dataLayout, platform, list }), false)
})

test('first-run detection treats a missing or empty target as pending and existing data as reuse', async () => {
  const installed = { userRoot: 'C:\\Users\\测试 用户\\AppData\\Local\\EduWork\\eduwork', dataLayout: 'installed', platform: 'win32' }
  assert.equal(await firstRunPending({ ...installed, list: () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })) }), true)
  assert.equal(await firstRunPending({ ...installed, list: async () => [] }), true)
  assert.equal(await firstRunPending({ ...installed, list: async () => ['data'] }), false)
  assert.equal(await firstRunPending({ ...installed, list: async () => ['.eduwork-migration.json'] }), false)
  await assert.rejects(firstRunPending({ ...installed, list: () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) }), /denied/)
})

test('first-run detection reads the real target directory', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-first-run-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const userRoot = join(base, 'EduWork', 'eduwork')
  const installed = { userRoot, dataLayout: 'installed', platform: 'win32' }
  assert.equal(await firstRunPending(installed), true)
  await mkdir(userRoot, { recursive: true })
  assert.equal(await firstRunPending(installed), true)
  await writeFile(join(userRoot, 'marker'), 'x')
  assert.equal(await firstRunPending(installed), false)
})

test('the synchronous first-run check mirrors the async detection for module-load activation', () => {
  const list = () => assert.fail('other layouts must not inspect the target')
  for (const [platform, dataLayout] of [['darwin', 'installed'], ['linux', 'installed'], ['win32', undefined], ['win32', 'portable']])
    assert.equal(firstRunPendingSync({ userRoot: 'unused', dataLayout, platform, list }), false)
  const installed = { userRoot: 'C:\\Users\\测试 用户\\AppData\\Local\\EduWork\\eduwork', dataLayout: 'installed', platform: 'win32' }
  assert.equal(firstRunPendingSync({ ...installed, list: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } }), true)
  assert.equal(firstRunPendingSync({ ...installed, list: () => [] }), true)
  assert.equal(firstRunPendingSync({ ...installed, list: () => ['data'] }), false)
  assert.throws(() => firstRunPendingSync({ ...installed, list: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } }), /denied/)
})

test('the synchronous check reads the real target directory', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-first-run-sync-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const userRoot = join(base, 'EduWork', 'eduwork')
  const installed = { userRoot, dataLayout: 'installed', platform: 'win32' }
  assert.equal(firstRunPendingSync(installed), true)
  await mkdir(userRoot, { recursive: true })
  assert.equal(firstRunPendingSync(installed), true)
  await writeFile(join(userRoot, 'marker'), 'x')
  assert.equal(firstRunPendingSync(installed), false)
})

test('a target path occupied by a file fails explicitly in both gate checks', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-first-run-enotdir-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const userRoot = join(base, 'occupied')
  await writeFile(userRoot, 'not a directory')
  const installed = { userRoot, dataLayout: 'installed', platform: 'win32' }
  // A pre-gate inspection failure must surface, never read as pending (empty
  // start) or reuse; the installed candidate then fails startup explicitly.
  assert.throws(() => firstRunPendingSync(installed), { code: 'ENOTDIR' })
  await assert.rejects(firstRunPending(installed), { code: 'ENOTDIR' })
})

test('deferred startup initializes Electron off the real profiles and claims a shared bootstrap lock', t => {
  const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const native = readFileSync(new URL('../src/native-desktop.mjs', import.meta.url), 'utf8')
  assert.ok(native.indexOf('configureEduworkPaths()') < native.indexOf('app.whenReady()'))
  const configure = source.slice(source.indexOf('export function configureEduworkPaths()'), source.indexOf('const installedMigrationNotice'))
    .replace('export function', 'function')
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'eduwork-first-run-profile-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const userData = join(base, 'installed', 'browser')
  const defaultProfile = join(base, 'roaming', 'EduWork')
  let lockPath
  for (const deferred of ['intent', 'updated-intent', 'redirect', 'first-run', 'duplicate', 'upgrade', 'normal']) {
    const migration = deferred === 'intent' || deferred === 'updated-intent' ? { intent: {}, store: {} } : undefined
    const argv = deferred === 'updated-intent' ? ['EduWork.exe', '--updated'] : ['EduWork.exe']
    const digest = 'a'.repeat(64)
    const env = { EDUWORK_APPROVED_MIGRATION_SHA256: digest }
    const app = new EventEmitter()
    let profile = defaultProfile, logs, activated = false
    app.getAppPath = () => base
    app.getPath = key => { assert.equal(key, 'temp'); return base }
    app.setPath = (key, path) => { assert.equal(key, 'userData'); profile = path }
    app.setAppLogsPath = path => { logs = path }
    app.requestSingleInstanceLock = () => {
      assert.match(profile, /eduwork-bootstrap-lock-[a-f0-9]+$/)
      if (lockPath) assert.equal(profile, lockPath)
      lockPath = profile
      mkdirSync(lockPath, { recursive: true })
      return deferred !== 'duplicate'
    }
    const result = runInNewContext(`${configure}\nconfigureEduworkPaths()`, {
      app, join, bootstrapKey, markBootstrapProfile, reclaimBootstrapPaths, removeBootstrapLock, removeBootstrapProfile, mkdtempSync,
      importOwnerExited: () => false, process: { platform: 'win32', argv, env },
      readFileSync: () => '{"schemaVersion":1,"shell":"electron","appId":"eduwork","distribution":"eduwork"}',
      desktopPaths: () => ({ userData }), applyDesktopBrand() {}, attachAppActivation() {}, activationWindows() {},
      installedMigrationIntent: () => migration, readPortableRedirect: () => deferred === 'redirect',
      firstRunPendingSync: () => deferred === 'first-run' || deferred === 'duplicate',
      upgradeBlock: undefined, legacyDesktopEngine: () => deferred !== 'upgrade',
      desktopUpgradeBlock: ({ migrationPending }) => {
        assert.equal(migrationPending, !!migration || deferred === 'redirect')
        return deferred === 'upgrade' ? '升级已暂停' : undefined
      },
      activateEduworkPaths: () => { activated = true },
    })
    assert.equal(migration?.approval, deferred === 'updated-intent' ? digest : undefined)
    assert.equal(Object.hasOwn(env, 'EDUWORK_APPROVED_MIGRATION_SHA256'), false)
    if (deferred === 'normal') {
      assert.equal(result, undefined)
      assert.equal(activated, true)
      assert.equal(profile, defaultProfile)
      continue
    }
    assert.equal(result, deferred !== 'duplicate')
    assert.equal(activated, false)
    assert.notEqual(profile, lockPath)
    assert.match(profile, /eduwork-bootstrap-[^\\/]+$/)
    assert.equal(existsSync(profile), true)
    assert.deepEqual(JSON.parse(readFileSync(join(profile, '.eduwork-bootstrap.json'), 'utf8')),
      { schemaVersion: 1, distribution: 'eduwork', userDataKey: bootstrapKey(userData), pid: process.pid })
    assert.equal(logs, join(profile, 'logs'))
    assert.equal(existsSync(userData), false)
    assert.equal(existsSync(defaultProfile), false)
    app.emit('quit')
    assert.equal(existsSync(profile), false)
  }
})

test('bootstrap recovery removes only dead profiles owned by this distribution and userData path', t => {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'eduwork-bootstrap-reclaim-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const distribution = 'eduwork', userDataKey = bootstrapKey(join(temp, 'userData'))
  const profile = (name, marker = {}) => {
    const path = join(temp, `eduwork-bootstrap-${userDataKey}-${name}`)
    mkdirSync(path)
    writeFileSync(join(path, '.eduwork-bootstrap.json'), JSON.stringify({ schemaVersion: 1, distribution, userDataKey, pid: 1234, ...marker }))
    writeFileSync(join(path, 'state'), 'test')
    return path
  }
  const dead = profile('dead'), live = profile('live', { pid: process.pid }), foreign = profile('other-dist', { distribution: 'other' })
  const wrongKey = profile('wrong-key', { userDataKey: 'other' }), currentProfile = profile('current')
  const link = join(temp, `eduwork-bootstrap-${userDataKey}-link`)
  symlinkSync(foreign, link, 'junction')
  const activeLockPath = join(temp, `eduwork-bootstrap-lock-${userDataKey}`)
  mkdirSync(activeLockPath)
  const options = { temp, distribution, userDataKey, currentProfile, isPidExited: pid => pid === 1234 }
  reclaimBootstrapPaths({ ...options, activeLockPath })
  assert.equal(existsSync(dead), false)
  for (const path of [live, foreign, wrongKey, currentProfile, link, activeLockPath]) assert.equal(existsSync(path), true, path)
  reclaimBootstrapPaths(options)
  assert.equal(existsSync(activeLockPath), false)
})

test('the gate reuses existing data without dialogs, and activation is idempotent and owns the fresh target', () => {
  const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const resolve = source.slice(source.indexOf('export async function resolveInstalledFirstRun()'), source.indexOf('export function installEduworkFromDmg()'))
  assert.match(resolve, /if \(!await firstRunPending\(\{ userRoot: paths\.userRoot, dataLayout: settings\.dataLayout \}\)\) return \{ action: 'reuse' \}/)
  assert.match(resolve, /createTarget: \(\) => mkdirSync\(paths\.userData, \{ recursive: true \}\)/)
  const activate = source.slice(source.indexOf('export function activateEduworkPaths()'), source.indexOf('export async function resolveInstalledFirstRun()'))
  assert.match(activate, /if \(pathsActivated\) return/)
})

test('a settled first-run relaunches to rebind os_crypt; cancel quits without a target', () => {
  const source = readFileSync(new URL('../src/native-desktop.mjs', import.meta.url), 'utf8')
  const main = source.slice(source.indexOf('async function main()'), source.indexOf('app.on(\'will-quit\''))
  assert.match(main, /const \{ action: firstRunAction, receipt \} = await resolveInstalledFirstRun\(\)/)
  assert.match(main, /if \(firstRunAction === 'cancel'\) \{ app\.quit\(\); return \}/)
  assert.match(main, /if \(bootstrapLock === false\) \{ app\.quit\(\); return \}/)
  assert.match(main, /if \(bootstrapLock === true \|\| firstRunAction === 'imported' \|\| firstRunAction === 'fresh' \|\| firstRunAction === 'relaunch'\) \{[\s\S]*?app\.relaunch\(\{ args: migrationNoticeRelaunchArgs\(process\.argv\.slice\(1\), receipt\) \}\)[\s\S]*?app\.quit\(\)[\s\S]*?return[\s\S]*?\}/)
  // The relaunch must precede activation/Host startup so the next process binds the target.
  assert.ok(main.indexOf('app.relaunch(') < main.indexOf('activateEduworkPaths()'))
})

test('the native shell copies the migration notice adapter and includes it in its receipt', () => {
  const build = readFileSync(new URL('../scripts/build-shell.mjs', import.meta.url), 'utf8')
  assert.match(build, /const migrationAdapters = \[[^\n]*'migration-notice\.mjs'/)
  assert.match(build, /electronAdapters\.push\(\.\.\.migrationAdapters\)\s+for \(const name of electronAdapters\) await copyFile/)
  assert.match(build, /\.\.\.migrationAdapters\.map\(name => `dsh-electron\/src\/\$\{name\}`\)\]\) adapters\[file\]/)
})

function dialogFixture(responses, suggestedSource) {
  const boxes = [], opens = []
  const dialogs = firstRunDialogs({ productName: 'EduWork 测试版', suggestedSource,
    showMessageBox: async options => { boxes.push(options); return { response: responses.box.shift() } },
    showOpenDialog: async options => { opens.push(options); return responses.open.shift() } })
  return { dialogs, boxes, opens }
}

test('choice dialog offers import, fresh start and cancel with cancel as the escape default', async () => {
  const { dialogs, boxes } = dialogFixture({ box: [0, 1, 2], open: [] })
  assert.equal(await dialogs.choose(), 'import')
  assert.equal(await dialogs.choose(), 'fresh')
  assert.equal(await dialogs.choose(), 'cancel')
  assert.equal(boxes.length, 3)
  for (const options of boxes) {
    assert.deepEqual(options.buttons, ['选择旧目录导入', '全新开始', '取消'])
    assert.equal(options.cancelId, 2)
    assert.equal(options.defaultId, 0)
    assert.equal(options.noLink, true)
    assert.match(options.title, /EduWork 测试版/)
  }
})

test('directory picker selects a real directory and treats a closed dialog as no selection', async () => {
  const { dialogs, opens } = dialogFixture({ box: [], open: [
    { canceled: false, filePaths: ['D:\\旧 客户端\\EduWork'] },
    { canceled: true, filePaths: [] },
  ] })
  assert.equal(await dialogs.pickSource(), 'D:\\旧 客户端\\EduWork')
  assert.equal(await dialogs.pickSource(), undefined)
  for (const options of opens) {
    assert.deepEqual(options.properties, ['openDirectory'])
    assert.match(options.title, /EduWork 测试版/)
  }
})

test('a verified portable source is preselected while missing or invalid hints leave manual selection', async () => {
  const source = 'D:\\旧 客户端\\EduWork'
  const verified = dialogFixture({ box: [], open: [{ canceled: false, filePaths: [source] }] }, source)
  assert.equal(await verified.dialogs.pickSource(), source)
  assert.equal(verified.opens[0].defaultPath, source)
  const manual = dialogFixture({ box: [], open: [{ canceled: false, filePaths: ['D:\\手动选择'] }] })
  assert.equal(await manual.dialogs.pickSource(), 'D:\\手动选择')
  assert.equal(Object.hasOwn(manual.opens[0], 'defaultPath'), false)
})

test('import failure dialog keeps the source error visible and maps retry versus cancel', async () => {
  const { dialogs, boxes } = dialogFixture({ box: [0, 1], open: [] })
  assert.equal(await dialogs.importFailed(new Error('所选目录不是 EduWork 便携客户端（缺少 release.json）')), true)
  assert.equal(await dialogs.importFailed(new Error('旧客户端或其后台 Host 仍在运行')), false)
  assert.equal(boxes.length, 2)
  for (const [options, message] of [[boxes[0], '所选目录不是 EduWork 便携客户端（缺少 release.json）'], [boxes[1], '旧客户端或其后台 Host 仍在运行']]) {
    assert.equal(options.type, 'error')
    assert.deepEqual(options.buttons, ['重新选择', '取消'])
    assert.equal(options.cancelId, 1)
    assert.ok(options.detail.includes(message))
    assert.match(options.detail, /旧目录保持原样/)
  }
})

test('fresh start and cancel never open the picker or import', async () => {
  for (const choice of ['fresh', 'cancel']) {
    const result = await resolveFirstRunData({
      choose: async () => choice,
      pickSource: () => assert.fail('picker must stay closed'),
      importSource: () => assert.fail('import must not run'),
      importFailed: () => assert.fail('no failure to report'),
      createTarget: async () => {},
    })
    assert.deepEqual(result, { action: choice })
  }
})

test('fresh start materializes a non-empty target before relaunch so the successor activates instead of re-prompting', async t => {
  const base = await mkdtemp(join(tmpdir(), 'eduwork-fresh-target-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const userRoot = join(base, 'EduWork', 'eduwork')
  const installed = { userRoot, dataLayout: 'installed', platform: 'win32' }
  assert.equal(firstRunPendingSync(installed), true)
  let created = 0
  const result = await resolveFirstRunData({
    choose: async () => 'fresh',
    pickSource: () => assert.fail('picker must stay closed'),
    importSource: () => assert.fail('import must not run'),
    importFailed: () => assert.fail('no failure to report'),
    createTarget: async () => { created++; await mkdir(join(userRoot, 'data'), { recursive: true }) },
  })
  assert.deepEqual(result, { action: 'fresh' })
  assert.equal(created, 1)
  // An empty userRoot still reads as pending; the successor must see existing data.
  assert.equal(firstRunPendingSync(installed), false)
})

test('a successful import returns the receipt and passes the selected directory to the shared validator', async () => {
  const receipt = { schemaVersion: 1, state: 'imported' }, imported = []
  const result = await resolveFirstRunData({
    choose: async () => 'import',
    pickSource: async () => 'D:\\旧 客户端\\EduWork',
    importSource: async sourceRoot => { imported.push(sourceRoot); return receipt },
    importFailed: () => assert.fail('import succeeded'),
  })
  assert.deepEqual(result, { action: 'imported', receipt })
  assert.deepEqual(imported, ['D:\\旧 客户端\\EduWork'])
})

test('a closed directory picker returns to the choice without importing', async () => {
  let choices = 0
  const result = await resolveFirstRunData({
    choose: async () => { choices++; return choices === 1 ? 'import' : 'fresh' },
    pickSource: async () => undefined,
    importSource: () => assert.fail('no directory was selected'),
    importFailed: () => assert.fail('no failure to report'),
    createTarget: async () => {},
  })
  assert.deepEqual(result, { action: 'fresh' })
  assert.equal(choices, 2)
})

test('import failure offers retry, and cancelling the error never falls back to an empty fresh start', async () => {
  const failure = new Error('目标用户目录已有数据'), seen = []
  let attempts = 0
  const result = await resolveFirstRunData({
    choose: async () => 'import',
    pickSource: async () => 'D:\\旧 客户端',
    importSource: async () => { attempts++; if (attempts === 1) throw failure; return { state: 'imported' } },
    importFailed: async error => { seen.push(error); return seen.length === 1 },
  })
  assert.deepEqual(result, { action: 'imported', receipt: { state: 'imported' } })
  assert.deepEqual(seen, [failure])
  assert.equal(attempts, 2)
  const cancelled = await resolveFirstRunData({
    choose: async () => 'import',
    pickSource: async () => 'D:\\旧 客户端',
    importSource: async () => { throw failure },
    importFailed: async () => false,
  })
  assert.deepEqual(cancelled, { action: 'cancel' })
})

test('desktop checks the data owner before seeding or updating configuration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-owner-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'dsh'), marker = join(home, '.eduwork-desktop-home.json')
  const config = join(root, 'eduwork.jsonc'), product = join(root, 'product')
  await mkdir(product)
  await writeFile(join(product, 'assembly.json'), JSON.stringify({ distribution: 'eduwork' }))
  const source = readFileSync(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const start = source.slice(source.indexOf('async function prepareDesktop()'), source.indexOf('  if (publisher) paths.config'))
  const calls = []
  const run = runInNewContext(start + '\n}\nprepareDesktop', {
    ...profile, readFile, join, isAbsolute: () => true, paths: { home, config, product },
    settings: { distribution: 'eduwork', dataLayout: 'installed', configurationOwnership: 'user' },
    process: { platform: 'win32', env: {} }, lifecycle: { check() {} }, startupCancelled: false,
    startupAppearance: () => ({}), isDsh030Development: () => false,
    initializeUserConfig: async () => calls.push('seed'),
    publisherBootstrap: async () => calls.push('bootstrap'),
  })
  await run()
  assert.deepEqual(calls.splice(0), ['seed', 'bootstrap'])
  assert.equal(existsSync(home), false)
  await mkdir(home)
  const owner = { schemaVersion: 1, shell: 'electron', distribution: 'eduwork' }
  await writeFile(marker, JSON.stringify(owner))
  await run()
  assert.deepEqual(calls.splice(0), ['seed', 'bootstrap'])
  for (const invalid of [JSON.stringify({ ...owner, distribution: 'other' }), JSON.stringify({ ...owner, shell: 'wails' }), '{']) {
    await writeFile(marker, invalid)
    await assert.rejects(run(), /another desktop edition|归属标记已损坏/)
    assert.deepEqual(calls, [])
    assert.equal(await readFile(marker, 'utf8'), invalid)
  }
  await writeFile(join(product, 'assembly.json'), JSON.stringify({ distribution: 'other' }))
  await assert.rejects(run(), /editions do not match/)
  assert.deepEqual(calls, [])
})
