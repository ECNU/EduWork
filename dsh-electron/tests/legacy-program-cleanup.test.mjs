import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, toNamespacedPath } from 'node:path'
import test from 'node:test'
import { migrationNotice } from '../src/migration-notice.mjs'
import { startNativeBridge } from '../src/native-vault.mjs'
import { importPortableData, windowsSourceProcessLister } from '../src/portable-import.mjs'

const preview = 'preview-legacy-cleanup', confirm = 'confirm-legacy-cleanup'
const launcher = 'EduWork-Electron.exe', moduleFile = 'resources/product/server.js'
const receiptFile = '.eduwork-migration.json', inventoryFile = 'RELEASE-MANIFEST.json'
const distribution = 'eduwork', version = '0.4.16'
const status = 'migration-notice-status'

async function fixture(t, changeManifest, alias = false) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-clean-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const sourceRoot = join(base, '旧版'), dataDir = join(base, 'user'), programDir = join(base, 'installed')
  await mkdir(programDir)
  const path = name => join(sourceRoot, name)
  const files = []
  const put = async (name, text) => {
    await mkdir(dirname(path(name)), { recursive: true })
    await writeFile(path(name), text)
    files.push({ path: name, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') })
  }
  const common = { schemaVersion: 1, distribution, shell: 'electron' }
  await put('release.json', JSON.stringify({ ...common, version, dshVersion: '0.2.2-rc.3' }))
  await put('resources/app/eduwork.desktop.json', JSON.stringify({ ...common, productVersion: version }))
  await put('config/eduwork.jsonc', '{}')
  await put('resources/app/personal/work.txt', 'workspace')
  if (alias) await symlink(path('resources/app/personal'), join(base, 'alias'), 'junction')
  await put('data/eduwork-electron/dsh/storages/workspace.json', JSON.stringify({
    tables: { workspaces: { original: { path: alias ? join(base, 'alias') : path('resources/app/personal'), sessionIds: [] } } },
  }))
  await put('data/eduwork-electron/dsh/memory.sqlite3', 'data')
  await put(launcher, 'exe')
  await put(moduleFile, 'code')
  await put('locales/zh-CN.pak', 'zh')
  await put('personal.pdf', 'pdf')
  await put('resources/app/user-edit.js', 'before')
  const manifest = { ...common, kind: 'eduwork-portable-release', version, platform: 'windows-x64', files }
  changeManifest?.(manifest)
  if (changeManifest !== null) await writeFile(path(inventoryFile), JSON.stringify(manifest))
  await importPortableData({ sourceRoot, targetRoot: dataDir, distribution, listProcesses: async () => [] })
  await writeFile(path('resources/app/user-edit.js'), 'edited')
  await writeFile(path('resources/app/untracked.js'), 'untracked')
  const state = { running: [], answer: 1, dialogs: [] }
  const options = {
    dataLayout: 'installed', programDir, dataDir, distribution,
    processes: dir => async () => { assert.equal(dir, sourceRoot); return state.running },
    showMessageBox: async options => {
      state.dialogs.push(options)
      await state.onDialog?.()
      return { response: state.answer }
    },
  }
  return { path, state, dataDir, sourceRoot, options, notice: migrationNotice(options) }
}

test('no automatic cleanup, single-use preview, native cancellation and confirmed program-only deletion', async t => {
  const { notice, state, path, dataDir, sourceRoot } = await fixture(t)
  assert.equal((await notice(status)).canCleanLegacy, true)
  assert.match((await notice(confirm)).error, /先检查/)
  assert.equal(state.dialogs.length, 0)
  const summary = { files: 3, bytes: 9 }
  assert.deepEqual((await notice(preview)).cleanup, summary)
  state.answer = 0
  assert.deepEqual((await notice(confirm)).cleanup, { ...summary, cancelled: true })
  const [dialog] = state.dialogs
  assert.equal(dialog.defaultId, 0)
  assert.equal(dialog.cancelId, 0)
  assert.deepEqual(dialog.buttons, ['取消', '确认清理'])
  assert.ok(dialog.detail.includes(sourceRoot))
  assert.match((await notice(confirm)).error, /先检查/)
  assert.equal(await readFile(path(launcher), 'utf8'), 'exe')
  state.answer = 1
  await notice(preview)
  assert.deepEqual((await notice(confirm)).cleanup, { ...summary, completed: true })
  for (const name of [launcher, moduleFile, 'locales/zh-CN.pak']) await assert.rejects(readFile(path(name)), { code: 'ENOENT' })
  for (const [name, expected] of Object.entries({
    'resources/app/user-edit.js': 'edited', 'resources/app/untracked.js': 'untracked', 'personal.pdf': 'pdf',
    'data/eduwork-electron/dsh/memory.sqlite3': 'data', 'config/eduwork.jsonc': '{}', 'resources/app/personal/work.txt': 'workspace',
  })) assert.equal(await readFile(path(name), 'utf8'), expected)
  assert.equal(await readFile(join(dataDir, 'data/eduwork-electron/dsh/memory.sqlite3'), 'utf8'), 'data')
  assert.deepEqual((await notice(preview)).cleanup, { files: 0, bytes: 0 })
})

test('large program files are hashed as streams, and changes during the process check are caught', async t => {
  const { path, options } = await fixture(t, manifest => {
    const bytes = Buffer.alloc(256 * 1024)
    manifest.files.push({ path: 'resources.pak', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  })
  await writeFile(path('resources.pak'), Buffer.alloc(256 * 1024))
  const notice = migrationNotice({ ...options, processes: () => async () => {
    await writeFile(path(launcher), 'new')
    return []
  } })
  assert.equal((await notice(preview)).cleanup.files, 4)
  assert.match((await notice(confirm)).error, /变化/)
  assert.equal(await readFile(path(launcher), 'utf8'), 'new')
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('busy processes, modified files, swapped inventories and missing receipts prevent deletion', async t => {
  const { notice, state, path, dataDir } = await fixture(t)
  state.running = [{ pid: 42 }]
  await notice(preview)
  assert.match((await notice(confirm)).error, /运行/)
  state.running = []
  await notice(preview)
  state.onDialog = () => writeFile(path(moduleFile), 'edit')
  assert.match((await notice(confirm)).error, /变化/)
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'edit')
  await notice(preview)
  const saved = await readFile(path(inventoryFile))
  state.onDialog = () => writeFile(path(inventoryFile), Buffer.concat([saved, Buffer.from('\n')]))
  assert.match((await notice(confirm)).error, /变化/)
  await writeFile(path(inventoryFile), saved)
  await notice(preview)
  state.onDialog = () => rename(join(dataDir, receiptFile), join(dataDir, 'archived'))
  assert.match((await notice(confirm)).error, /变化/)
  assert.equal(await readFile(path(launcher), 'utf8'), 'exe')
})

test('a historical import without an inventory stays readable and never enables deletion', async t => {
  const { notice, state } = await fixture(t, null)
  assert.equal((await notice(status)).legacyExists, true)
  assert.ok(!(await notice(status)).canCleanLegacy)
  assert.ok((await notice(preview)).error)
  assert.ok((await notice(confirm)).error)
  assert.equal(state.dialogs.length, 0)
})

test('reject invalid manifest paths, ambiguous names and overlapping live roots', async t => {
  for (const name of ['resources/app/../../personal.pdf', 'resources/app/file:stream', launcher.toLowerCase()]) {
    const { notice } = await fixture(t, manifest => manifest.files.push({ ...manifest.files[0], path: name }))
    assert.ok((await notice(preview)).error)
  }
  const { options, path } = await fixture(t)
  const overlap = migrationNotice({ ...options, programDir: path('resources/app') })
  assert.ok((await overlap(preview)).error)
})

test('hard links and junctions are excluded even when file bytes match', async t => {
  const { notice, path, dataDir } = await fixture(t)
  await link(path(launcher), join(dataDir, 'shared.exe'))
  await rename(path('resources/product'), join(dataDir, 'other'))
  await symlink(join(dataDir, 'other'), path('resources/product'), 'junction')
  assert.deepEqual((await notice(preview)).cleanup, { files: 1, bytes: 2 })
  assert.equal((await notice(confirm)).cleanup.files, 1)
  assert.equal(await readFile(path(launcher), 'utf8'), 'exe')
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('protect the canonical import location even after the workspace alias is removed and new workspaces registered', async t => {
  const { notice, path, dataDir, sourceRoot } = await fixture(t, undefined, true)
  await rename(join(dirname(sourceRoot), 'alias'), join(dirname(sourceRoot), 'previous-alias'))
  assert.deepEqual(Object.keys((await notice(status)).workspacesMoved[0]), ['id', 'from', 'to'])
  const registry = join(dataDir, 'data/eduwork-electron/dsh/storages/workspace.json')
  await writeFile(registry, JSON.stringify({ tables: { workspaces: { new: { path: path('resources/product') } } } }))
  assert.equal((await notice(preview)).cleanup.files, 2)
  assert.equal((await notice(confirm)).cleanup.files, 2)
  assert.equal(await readFile(path('resources/app/personal/work.txt'), 'utf8'), 'workspace')
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('cleanup protects both the main and additional directories of a workspace environment', async t => {
  const { notice, path, dataDir } = await fixture(t)
  const registry = join(dataDir, 'data/eduwork-electron/dsh/storages/workspace.json')
  await writeFile(registry, JSON.stringify({ unit: { name: 'workspace', version: 3 }, tables: {
    workspaces: { new: { defaultEnvironmentId: 'env' } },
    environments: { env: { resources: ['locales', 'resources/product'].map(name => ({ kind: 'dir', path: path(name) })) } },
  } }))
  assert.equal((await notice(preview)).cleanup.files, 1)
  assert.equal((await notice(confirm)).cleanup.files, 1)
  assert.equal(await readFile(path('locales/zh-CN.pak'), 'utf8'), 'zh')
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('workspace registration during the final process check aborts cleanup before removing any launcher', async t => {
  const { path, options, dataDir } = await fixture(t)
  const registry = join(dataDir, 'data/eduwork-electron/dsh/storages/workspace.json')
  const notice = migrationNotice({ ...options, processes: () => async () => {
    await writeFile(registry, JSON.stringify({ tables: { workspaces: { new: { path: path('resources/product') } } } }))
    return []
  } })
  assert.equal((await notice(preview)).cleanup.files, 3)
  assert.match((await notice(confirm)).error ?? '', /变化/)
  assert.equal(await readFile(path(launcher), 'utf8'), 'exe')
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('Windows local extended paths protect workspaces inside the old program', { skip: process.platform !== 'win32' }, async t => {
  const { notice, path, dataDir } = await fixture(t)
  const registry = join(dataDir, 'data/eduwork-electron/dsh/storages/workspace.json')
  const workspaces = { local: { path: toNamespacedPath(path('resources/product')) } }
  await writeFile(registry, JSON.stringify({ tables: { workspaces } }))
  assert.equal((await notice(preview)).cleanup.files, 2)
  assert.equal((await notice(confirm)).cleanup.files, 2)
  assert.equal(await readFile(path(moduleFile), 'utf8'), 'code')
})

test('cleanup counts a running parent and refuses empty process lists', async () => {
  const root = tmpdir()
  const rows = [{ ProcessId: process.pid, ParentProcessId: 17 }, { ProcessId: 17, ExecutablePath: join(root, launcher) }]
  assert.equal((await windowsSourceProcessLister(root, null, async () => rows)()).length, 1)
  await assert.rejects(windowsSourceProcessLister(root, null, async () => [])(), /核实/)
})

test('incomplete workspace detail disables cleanup without hiding the migration record', async t => {
  const { dataDir, notice } = await fixture(t)
  const file = join(dataDir, receiptFile)
  const receipt = JSON.parse(await readFile(file))
  await writeFile(file, JSON.stringify({ ...receipt, workspacesFile: 'unknown.json' }))
  assert.equal((await notice(status)).available, true)
  assert.ok(!(await notice(status)).canCleanLegacy)
  assert.ok((await notice(preview)).error)
})

test('the bridge rejects external targets and cannot bypass or duplicate the native prompt', async t => {
  const { notice, state, path } = await fixture(t)
  const bridge = await startNativeBridge({ vault: { flush: async () => {} }, migrationNotice: notice })
  t.after(() => bridge.close())
  const { baseURL, token } = bridge.bootstrap.nativeBridge
  const send = body => fetch(baseURL + '/v1/extensions/migration-notice', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal((await send({ action: preview, target: path(launcher) })).status, 400)
  assert.equal((await send({ action: confirm, confirmed: true })).status, 400)
  assert.equal((await (await send({ action: preview })).json()).cleanup.files, 3)
  state.answer = 0
  state.onDialog = async () => { assert.match((await notice(confirm)).error, /正在处理/) }
  assert.equal((await (await send({ action: confirm })).json()).cleanup.cancelled, true)
  assert.equal(state.dialogs.length, 1)
  assert.equal(await readFile(path(launcher), 'utf8'), 'exe')
})
