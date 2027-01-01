import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { migrationIntentStore } from '../src/first-run-migration-intent.mjs'
import { portableRedirectGate, handlePortableRedirect, portableRedirectDialogs } from '../src/portable-migrated-redirect.mjs'
import { refreshPortableShortcuts } from '../src/portable-import-shortcuts.mjs'
import { writePortableSourceHint } from '../src/portable-source-hint.mjs'

const root = join(tmpdir(), 'old EduWork')
const intent = { id: 'same', sourceRoot: root, installerVersion: '0.4.15' }
const settings = { portableMigration: true, distribution: 'eduwork' }

test('pending migration dialogs match the actions actually available', async () => {
  let options, response
  const dialog = portableRedirectDialogs(async value => { options = value; return { response } })
  for (const [available, actions] of [[true, ['resume', 'withdraw', 'exit']], [false, ['withdraw', 'exit']]]) {
    for (const [index, action] of actions.entries()) {
      response = index
      assert.equal(await dialog.choose(available), action)
    }
    assert.equal(options.title, '上次迁移到安装版尚未完成')
    assert.deepEqual(options.buttons, [...(available ? ['打开安装版继续迁移'] : []), '取消迁移并继续用旧版', '退出'])
    assert.match(options.message, available ? /安装版已就绪/ : /当前未检测到可继续迁移的安装版/)
    assert.match(options.detail, available ? /仅清除未完成的迁移记录/ : /回到旧版后，可在设置页重新发起迁移/)
    assert.equal(options.defaultId, available ? 0 : 1)
    assert.equal(options.cancelId, actions.length - 1)
  }
  await dialog.fail(Error('synthetic migrated'), 'migrated')
  assert.equal(options.title, '无法打开 EduWork 安装版')
  assert.match(options.message, /数据已迁移到安装版.*旧客户端不再启动以免产生两份数据.*请重新安装/)
  assert.equal(options.detail, 'synthetic migrated')

  await dialog.fail(Error('synthetic unreadable'), 'unconfirmed')
  assert.equal(options.title, '无法确认迁移状态')
  assert.equal(options.message, '无法确认迁移状态，为避免两份数据，已停止启动旧版。')
  assert.doesNotMatch(options.message, /数据已迁移到安装版|重新安装/)
  assert.equal(options.detail, 'synthetic unreadable')

  await dialog.fail(Error('synthetic pending'), 'pending')
  assert.equal(options.title, '无法打开 EduWork 安装版')
  assert.match(options.message, /原便携数据未被修改/)
  assert.equal(options.detail, 'synthetic pending')
})

test('before activation an opt-out skips all portable migration state', () => {
  const read = () => assert.fail('disabled must not read migration state')
  for (const override of [{ settings: {} }, { platform: 'darwin' }, { testRoot: root }, { settings: { ...settings, dataLayout: 'installed' } }, { settings: { ...settings, sourceAlpha: true } }]) {
    assert.equal(portableRedirectGate({ root, localAppData: root, platform: 'win32', settings, read, ...override }), undefined)
  }
})

test('a portable instance exits silently for a new intent after acquiring the desktop lock, but redirects for a receipt', async t => {
  const localAppData = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-redirect-lock-'))
  t.after(() => rm(localAppData, { recursive: true, force: true }))
  const platform = 'win32', sourceRoot = join(localAppData, 'old')
  await mkdir(sourceRoot)
  const store = migrationIntentStore({ localAppData, platform, distribution: settings.distribution })
  const readPortableRedirect = () => portableRedirectGate({ root: sourceRoot, localAppData, platform, settings })
  const earlyPortableRedirect = readPortableRedirect()
  assert.equal(earlyPortableRedirect, undefined)
  const published = await store.write({ sourceRoot, sourceVersion: '0.4.14', installerVersion: '0.4.15' })
  const product = await readFile(new URL('../src/product.mjs', import.meta.url), 'utf8')
  const native = await readFile(new URL('../src/native-desktop.mjs', import.meta.url), 'utf8')
  const resolver = product.slice(product.indexOf('export async function resolvePortableRedirect('), product.indexOf('export async function recordPortableSource('))
  const startup = native.slice(native.indexOf('async function main()'), native.indexOf('  activateEduworkPaths()', native.indexOf('async function main()')))
  const runStartup = async snapshot => {
    const events = []
    await runInNewContext(`${resolver.replace('export ', '')}\n${startup}\n  startOldHost()\n}\nmain()`, {
      earlyPortableRedirect: snapshot, bootstrapLock: snapshot ? true : undefined,
      upgradeBlock: undefined, legacyDesktopEngine: () => true,
      readPortableRedirect: () => { events.push('recheck'); return readPortableRedirect() }, handlePortableRedirect,
      installEduworkFromDmg: async () => false, isQuitting: () => false, showDesktop() {},
      claimDesktopSingleInstance: () => { events.push('lock'); return true },
      desktopHostLog: () => events.push('log'),
      portableMigrationHelper: async options => events.push([options.mode, options.intentId]),
      portableRedirectDialogs: () => ({ choose: async () => { events.push('choose'); return 'resume' }, fail: error => { throw error } }),
      resolveInstalledFirstRun: async () => ({ action: 'reuse' }), startOldHost: () => events.push('old-host'), app: { quit: () => events.push('quit') },
    })
    return events
  }
  await t.test('new intent exits without probing, prompting or launching', async () => {
    assert.deepEqual(await runStartup(earlyPortableRedirect), ['lock', 'recheck', 'log', 'quit'])
  })
  await t.test('an intent present during early startup still prompts for recovery', async () => {
    assert.deepEqual(await runStartup(readPortableRedirect()),
      ['lock', 'recheck', ['probe', published.id], 'choose', ['redirect', published.id], 'quit'])
  })
  await t.test('new receipt redirects without prompting', async () => {
    const target = join(store.directory, settings.distribution)
    await mkdir(target)
    await writeFile(join(target, '.eduwork-migration.json'), JSON.stringify({
      schemaVersion: 2, distribution: settings.distribution, state: 'imported', sourceRoot,
    }))
    assert.deepEqual(await runStartup(earlyPortableRedirect), ['lock', 'recheck', ['redirect', undefined], 'quit'])
  })
})

test('activation redirects only the canonical source for this distribution', async t => {
  const localAppData = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-redirect-'))
  t.after(() => rm(localAppData, { recursive: true, force: true }))
  const source = join(localAppData, '旧 EduWork'), target = join(localAppData, 'EduWork', 'eduwork')
  await mkdir(source)
  await mkdir(target, { recursive: true })
  const sourceRoot = await realpath(source), path = join(target, '.eduwork-migration.json')
  const options = { root: source, localAppData, settings, platform: 'win32' }
  const receipt = { schemaVersion: 2, distribution: 'eduwork', state: 'imported', sourceRoot: sourceRoot.toUpperCase() }
  await writeFile(path, JSON.stringify(receipt))
  assert.deepEqual(portableRedirectGate(options), { receipt })
  for (const change of [{ distribution: 'other' }, { sourceRoot: target }]) {
    await writeFile(path, JSON.stringify({ ...receipt, ...change }))
    assert.equal(portableRedirectGate(options), undefined)
  }
  const legacy = { ...receipt, workspacesMissing: [{ id: 'legacy', path: 'x'.repeat(1_400_000) }] }
  await writeFile(path, JSON.stringify(legacy))
  assert.deepEqual(portableRedirectGate(options), { receipt: legacy })
  for (const contents of ['{', 'x'.repeat(16 * 1024 * 1024 + 1), JSON.stringify({ ...receipt, state: 'staged' }),
    JSON.stringify({ ...receipt, schemaVersion: 1 })]) {
    await writeFile(path, contents)
    const gate = portableRedirectGate(options)
    assert.match(gate.error.message, /迁移回执无法读取/)
    const shown = []
    assert.equal(await handlePortableRedirect({
      gate,
      ...portableRedirectDialogs(async dialog => { shown.push(dialog); return { response: 0 } }),
    }), 'exit')
    assert.equal(shown.length, 1)
    assert.equal(shown[0].title, '无法确认迁移状态')
    assert.equal(shown[0].message, '无法确认迁移状态，为避免两份数据，已停止启动旧版。')
    assert.doesNotMatch(shown[0].message, /数据已迁移到安装版|重新安装/)
    assert.match(shown[0].detail, /迁移回执无法读取/)
  }
  await rm(path)
  await mkdir(path)
  {
    const gate = portableRedirectGate(options)
    assert.match(gate.error.message, /迁移回执无法读取/)
    const shown = []
    assert.equal(await handlePortableRedirect({
      gate,
      ...portableRedirectDialogs(async dialog => { shown.push(dialog); return { response: 0 } }),
    }), 'exit')
    assert.equal(shown[0].title, '无法确认迁移状态')
    assert.equal(shown[0].message, '无法确认迁移状态，为避免两份数据，已停止启动旧版。')
  }
  await rm(path, { recursive: true })
  await writeFile(path, JSON.stringify(receipt))
  const realTarget = join(localAppData, 'actual-data')
  await rename(target, realTarget)
  await symlink(realTarget, target, 'junction')
  {
    const gate = portableRedirectGate(options)
    assert.match(gate.error.message, /迁移回执无法读取/)
    const shown = []
    assert.equal(await handlePortableRedirect({
      gate,
      ...portableRedirectDialogs(async dialog => { shown.push(dialog); return { response: 0 } }),
    }), 'exit')
    assert.equal(shown[0].title, '无法确认迁移状态')
    assert.equal(shown[0].message, '无法确认迁移状态，为避免两份数据，已停止启动旧版。')
  }
})

test('portable startup quarantines damaged intent, keeps both data directories and still honors a receipt', async t => {
  const localAppData = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-redirect-invalid-'))
  t.after(() => rm(localAppData, { recursive: true, force: true }))
  const source = join(localAppData, 'old'), directory = join(localAppData, 'EduWork'), target = join(directory, 'eduwork')
  const platform = 'win32', options = { root: source, localAppData, settings, platform }
  const store = migrationIntentStore({ localAppData, distribution: settings.distribution, platform })
  await mkdir(source)
  await mkdir(target, { recursive: true })
  await writeFile(join(source, 'existing'), 'portable')
  await writeFile(join(target, 'existing'), 'installed')
  await writeFile(store.path, '{')
  assert.ok(portableRedirectGate({ ...options, isolateInvalid: false }).error)
  assert.equal(await readFile(store.path, 'utf8'), '{')
  assert.equal(portableRedirectGate(options), undefined)
  const backup = (await readdir(directory)).find(name => /^eduwork\.portable-migration\.invalid-\d+.*\.json$/.test(name))
  assert.equal(await readFile(join(directory, backup), 'utf8'), '{')
  assert.equal(await readFile(join(source, 'existing'), 'utf8'), 'portable')
  assert.equal(await readFile(join(target, 'existing'), 'utf8'), 'installed')
  assert.deepEqual(await readdir(source), ['existing'])
  assert.deepEqual(await readdir(target), ['existing'])
  const receipt = { schemaVersion: 2, distribution: 'eduwork', state: 'imported', sourceRoot: await realpath(source) }
  await writeFile(join(target, '.eduwork-migration.json'), JSON.stringify(receipt))
  await writeFile(store.path, '{')
  assert.deepEqual(portableRedirectGate(options), { receipt })
})

test('a receipt outranks a pending intent; a matching pending intent opens installed or can be withdrawn', async () => {
  const calls = []
  const params = { gate: { receipt: true, intent }, launch: async request => calls.push(['launch', request]),
    canResume: async () => true, choose: async () => 'resume', withdraw: async () => calls.push(['withdraw']),
    fail: async error => calls.push(['error', error.message]) }
  assert.equal(await handlePortableRedirect(params), 'exit')
  assert.deepEqual(calls.splice(0), [['launch', { mode: 'redirect' }]])
  params.gate = { intent }
  assert.equal(await handlePortableRedirect(params), 'exit')
  assert.deepEqual(calls.splice(0), [['launch', { mode: 'redirect', intentId: 'same' }]])
  assert.equal(await handlePortableRedirect({ ...params, canResume: async () => false, choose: async () => 'withdraw' }), 'relaunch')
  assert.deepEqual(calls.splice(0), [['withdraw']])
  assert.equal(await handlePortableRedirect({ ...params, canResume: async () => false, choose: async () => 'exit' }), 'exit')
  assert.deepEqual(calls, [])
  assert.equal(await handlePortableRedirect({ ...params, gate: { receipt: true }, launch: async () => { throw Error('uninstalled') } }), 'exit')
  assert.deepEqual(calls, [['error', 'uninstalled']])

  // End-to-end dialog copy separates confirmed migration launch failure from
  // unreadable-state blocking and pending-intent failures.
  const shown = []
  const dialogs = portableRedirectDialogs(async dialog => { shown.push(dialog); return { response: 0 } })
  assert.equal(await handlePortableRedirect({ ...params, ...dialogs, gate: { receipt: true }, launch: async () => { throw Error('uninstalled') } }), 'exit')
  assert.equal(shown.at(-1).title, '无法打开 EduWork 安装版')
  assert.match(shown.at(-1).message, /数据已迁移到安装版.*请重新安装/)
  assert.equal(shown.at(-1).detail, 'uninstalled')

  assert.equal(await handlePortableRedirect({ ...params, ...dialogs, gate: { error: Error('迁移回执无法读取'), receiptUnreadable: true } }), 'exit')
  assert.equal(shown.at(-1).title, '无法确认迁移状态')
  assert.equal(shown.at(-1).message, '无法确认迁移状态，为避免两份数据，已停止启动旧版。')
  assert.equal(shown.at(-1).detail, '迁移回执无法读取')

  assert.equal(await handlePortableRedirect({ ...params, ...dialogs, gate: { intent }, choose: async () => 'resume', launch: async () => { throw Error('helper failed') } }), 'exit')
  assert.equal(shown.at(-1).title, '无法打开 EduWork 安装版')
  assert.match(shown.at(-1).message, /原便携数据未被修改/)
  assert.equal(shown.at(-1).detail, 'helper failed')
})

test('desktop refresh updates portable links in place without adding a duplicate or touching unrelated links', async t => {
  const desktop = await mkdtemp(join(tmpdir(), 'eduwork-migration-links-'))
  t.after(() => rm(desktop, { recursive: true, force: true }))
  const target = join(desktop, 'installed', 'EduWork-Electron.exe')
  const links = new Map([['old.LNK', join(root, 'EduWork.exe')], ['second.lnk', join(root, 'ChatECNU-Work.exe')],
    ['other.lnk', join(root + '-backup', 'EduWork.exe')], ['tool.lnk', join(root, 'Node.exe')], ['external.url', join(root, 'EduWork.exe')]])
  for (const name of links.keys()) await writeFile(join(desktop, name), '')
  const writes = [], failures = []
  await refreshPortableShortcuts({ desktop, sourceRoot: root, executable: target, productName: 'EduWork', appId: 'org.eduwork.eduwork.electron',
    read: path => ({ target: links.get(path.split(/[\\/]/).at(-1)) }),
    write: (path, operation, options) => { writes.push([path, operation, options]); return !path.endsWith('second.lnk') }, warn: error => failures.push(error) })
  assert.deepEqual(writes.map(([path]) => path.split(/[\\/]/).at(-1)).sort(), ['old.LNK', 'second.lnk'])
  assert.equal(writes[0][1], 'update')
  assert.deepEqual(writes[0][2], { target, cwd: join(desktop, 'installed'), args: '', icon: target, iconIndex: 0, appUserModelId: 'org.eduwork.eduwork.electron' })
  assert.equal(failures.length, 1)
})

test('a successful import supplies a branded desktop entry once, even if another file occupies its name', async t => {
  const desktop = await mkdtemp(join(tmpdir(), 'eduwork-desktop-'))
  t.after(() => rm(desktop, { recursive: true, force: true }))
  const executable = join(desktop, 'installed', 'EduWork-Electron.exe')
  const productName = 'EduWork@Campus', appId = 'org.eduwork.campus.electron'
  const primary = join(desktop, productName + '.lnk'), alternate = join(desktop, productName + '（标准安装版）.lnk')
  const calls = [], warnings = []
  const options = { desktop, sourceRoot: root, executable, productName, appId,
    read: path => ({ target: readFileSync(path, 'utf8') }),
    write: (path, operation, value) => {
      calls.push({ path, operation, value })
      writeFileSync(path, value.target, { flag: 'wx' })
      return true
    }, warn: error => warnings.push(error) }
  await refreshPortableShortcuts(options)
  await refreshPortableShortcuts(options)
  assert.deepEqual(await readdir(desktop), [productName + '.lnk'])
  assert.equal(await readFile(primary, 'utf8'), executable)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].operation, 'create')
  assert.equal(calls[0].value.appUserModelId, appId)
  assert.equal(calls[0].value.description, '打开 EduWork@Campus（标准安装版）')
  assert.equal(calls[0].value.icon, executable)
  await assert.rejects(readFile(calls[0].path), { code: 'ENOENT' })
  await writeFile(primary, 'another application')
  await refreshPortableShortcuts(options)
  await refreshPortableShortcuts(options)
  assert.equal(await readFile(primary, 'utf8'), 'another application')
  assert.equal(await readFile(alternate, 'utf8'), executable)
  assert.equal(calls[1].value.description, calls[0].value.description)
  assert.equal(calls.length, 2)
  assert.deepEqual(warnings, [])
  await writeFile(alternate, 'personal')
  await refreshPortableShortcuts(options)
  assert.equal(await readFile(alternate, 'utf8'), 'personal')
  assert.equal(await readFile(primary, 'utf8'), 'another application')
  assert.equal(warnings[0].code, 'EEXIST')
  await refreshPortableShortcuts({ ...options, productName: '../invalid' })
  assert.equal(calls.length, 3)
  assert.match(warnings[1].message, /名称/)
  await refreshPortableShortcuts({ ...options, write: () => false })
  assert.match(warnings[2].message, /无法创建/)
})

test('new source hints retain the historical format and do not write in the portable root', async t => {
  const localAppData = await mkdtemp(join(tmpdir(), 'eduwork-migration-hint-'))
  t.after(() => rm(localAppData, { recursive: true, force: true }))
  const path = await writePortableSourceHint({ localAppData, distribution: 'eduwork', root, version: '0.4.15' })
  assert.equal(path, join(localAppData, 'EduWork', 'eduwork.portable-source.json'))
  assert.equal(JSON.parse(await readFile(path, 'utf8')).root, root)
  assert.equal(await writePortableSourceHint({ localAppData, distribution: '../wrong', root, version: '0.4.15' }), undefined)
})
