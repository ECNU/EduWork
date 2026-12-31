import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { link, mkdtemp, mkdir, writeFile, readFile, readdir, rm, rename, stat, symlink, lstat, realpath } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { importPortableData, inspectPortableSource, buildCopyPlan, sessionProjectKey, windowsSourceProcessLister } from '../src/portable-import.mjs'
import { softwareUpdateControl } from '../src/software-update-control.mjs'
import { readPortableMigrationReceipt } from '../src/first-run-migration-intent.mjs'
import { migrationNotice } from '../src/migration-notice.mjs'
import { portableRedirectGate } from '../src/portable-migrated-redirect.mjs'

const distribution = 'eduwork'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function fixture() {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-portable-import-'))
  const source = join(base, 'old-app'), target = join(base, 'user-root')
  const home = join(source, 'data/eduwork-electron/dsh')
  const put = async (rel, content) => { const path = join(source, rel); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, content) }
  await put('release.json', JSON.stringify({ schemaVersion: 1, shell: 'electron', version: '0.4.13', dshVersion: '0.2.2-rc.1', distribution }))
  await put('resources/app/eduwork.desktop.json', JSON.stringify({ schemaVersion: 1, shell: 'electron', distribution, productVersion: '0.4.13' }))
  const internalPath = join(source, 'sample-workspace-internal')
  const externalPath = join(base, 'sample-workspace-external')
  const registry = {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-internal', 'ws-external'], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: 'ws-external' },
    tables: { workspaces: {
      'ws-internal': { path: internalPath, title: 'internal', sessionIds: ['session-internal'], createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z' },
      'ws-external': { path: externalPath, title: 'external', sessionIds: ['session-external'], createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z' }
    } }
  }
  await put('data/eduwork-electron/dsh/storages/workspace.json', JSON.stringify(registry, null, 2))
  const projcache = sessionId => JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, cwd: sessionId === 'session-internal' ? internalPath : externalPath }, rows: { workingDirectory: { ver: 1, seq: 1, val: sessionId === 'session-internal' ? internalPath : externalPath } } } }, null, 2)
  await put('data/eduwork-electron/dsh/storages/session_projcache/sessions/session-internal.json', projcache('session-internal'))
  await put('data/eduwork-electron/dsh/storages/session_projcache/sessions/session-external.json', projcache('session-external'))
  await put(`data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}/session-internal/session.v4.jsonl.zstd`, 'internal-session-bytes')
  await put(`data/eduwork-electron/dsh/sessions/${sessionProjectKey(externalPath)}/session-external/session.v4.jsonl.zstd`, 'external-session-bytes')
  await put('data/eduwork-electron/dsh/memory.sqlite3', 'memory-db')
  await put('data/eduwork-electron/dsh/attachments/v1/ab/cd/abcd', 'attachment-bytes')
  await put('data/eduwork-electron/dsh/profiles/desktop-017/cordis.patch.yml', 'ui-theme:\n  fontSize: 15\n')
  for (const path of ['cordis.patch.yml', '.agent-presets/custom.json', 'settings.yaml.eduwork-migration', 'settings.yaml.imported', '.eduwork-settings-migration.json']) {
    await put(`data/eduwork-electron/dsh/${path}`, `retained ${path}`)
  }
  await put('data/eduwork-electron/dsh/profiles/desktop-017/cordis.yml', 'generated-runtime: true\n')
  await put('data/eduwork-electron/dsh/profiles/desktop-017/package.json', '{"name":"eduwork-desktop-profile","dependencies":{"user-plugin":"link:D:/old/location/user-plugin"}}')
  await put('data/eduwork-electron/dsh/profiles/desktop-017/pnpm-workspace.yaml', 'packages: []\n')
  await put('data/eduwork-electron/dsh/profiles/desktop-017/pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      user-plugin:\n        specifier: link:D:/old/location/user-plugin\n        version: link:../../../old/location/user-plugin\n")
  await put('data/eduwork-electron/dsh/logs/desktop.log', 'log-line')
  await put('data/eduwork-electron/browser/credentials.encrypted', 'v10-encrypted-bytes')
  await put('data/eduwork-electron/browser/Local Storage/leveldb/000001.log', 'local-storage')
  await put('data/eduwork-electron/browser/Cache/index', 'regenerable')
  await put('data/eduwork-electron/browser/GPUCache/index', 'regenerable')
  await put('config/eduwork.jsonc', '{\n  "schemaVersion": 1\n}\n')
  await put('data/configuration/state.json', '{"initialized":true}')
  await put('data/state/update-preferences.json', '{"automaticUpdates":false}')
  await put('data/state/update-channel-040.json', '{}')
  await put('data/state/software-update-preferences.json', '{"schemaVersion":1,"enabled":false}\n')
  await put('data/state/updates/transactions/0.4.13/health.ok', 'ok\n')
  await put('sample-workspace-internal/README.md', '# internal workspace\n')
  await mkdir(externalPath, { recursive: true })
  await writeFile(join(externalPath, 'hello.md'), '# external workspace\n')
  return { base, source, target, home, internalPath, externalPath, registry }
}

async function treeSnapshot(root) {
  const entries = []
  async function walk(dir, rel) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name), info = await lstat(path)
      if (info.isDirectory()) await walk(path, `${rel}/${name}`)
      else entries.push({ path: `${rel}/${name}`, sha256: sha256(await readFile(path)) })
    }
  }
  await walk(root, '')
  return entries
}

const noProcesses = async () => []
const ampleSpace = async () => ({ bavail: 2 ** 30, bsize: 4096 })
const run = (options, extra = {}) => importPortableData({ distribution, listProcesses: noProcesses, freeSpace: ampleSpace, ...options, ...extra })

function mockFs(t, name, replacement) {
  const mocked = t.mock.method(fs, name, replacement)
  syncBuiltinESMExports()
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports() })
}

test('an intent is recorded only after both source stops and a verified copy', async t => {
  const { base, source, target } = await fixture()
  t.after(() => rm(base, { recursive: true, force: true }))
  const options = { sourceRoot: source, targetRoot: target, intentId: 'synthetic-intent', sourceVersion: '0.4.13' }
  let inspections = 0
  await assert.rejects(run(options, { listProcesses: async () => ++inspections === 1 ? [] : [{ pid: 7, name: 'Host' }] }), /仍在运行/)
  await assert.rejects(lstat(target), { code: 'ENOENT' })
  const receipt = await run(options)
  assert.equal(receipt.intentId, options.intentId)
  assert.deepEqual(JSON.parse(await readFile(join(target, '.eduwork-migration.json'), 'utf8')), receipt)
  await assert.rejects(run({ ...options, intentId: 'different-intent' }), /目标用户目录已有数据/)
})

test('projectKey matches the runtime encoding observed in the shipped sample', () => {
  assert.equal(sessionProjectKey('D:\\Workspace\\EduWork\\wm13\\EduWork\\sample-workspace-internal'), '--D-Workspace-EduWork-wm13-EduWork-sample-workspace-internal--')
  assert.equal(sessionProjectKey('C:\\Users\\测试\\proj'), '--C-Users-~6D4B~8BD5-proj--')
  assert.equal(sessionProjectKey('D:\\a//b\\\\c'), '--D-a-b-c--')
  assert.throws(() => sessionProjectKey(''))
})

test('normal import copies the allowlist, remaps the internal workspace and never touches the source', async () => {
  const { base, source, target, internalPath, externalPath } = await fixture()
  try {
    const pendingUpdate = 'data/state/updates/pending-update.json'
    await writeFile(join(source, pendingUpdate), JSON.stringify({ installDir: source }))
    const before = await treeSnapshot(source)
    const progress = []
    const receipt = await run({ sourceRoot: source, targetRoot: target, onProgress: update => progress.push(update) })
    assert.equal(receipt.state, 'imported')
    assert.equal(receipt.sourceRoot, source)
    assert.ok(progress.length >= 1 && progress.at(-1).copied === receipt.files)
    const read = rel => readFile(join(target, rel), 'utf8')
    assert.equal(await read('data/eduwork-electron/dsh/memory.sqlite3'), 'memory-db')
    assert.equal(await read('data/eduwork-electron/dsh/profiles/desktop-017/cordis.patch.yml'), 'ui-theme:\n  fontSize: 15\n')
    for (const path of ['cordis.patch.yml', '.agent-presets/custom.json', 'settings.yaml.eduwork-migration', 'settings.yaml.imported', '.eduwork-settings-migration.json']) {
      assert.equal(await read(`data/eduwork-electron/dsh/${path}`), `retained ${path}`)
    }
    assert.equal(await read('data/eduwork-electron/dsh/profiles/desktop-017/package.json'), '{"name":"eduwork-desktop-profile","dependencies":{"user-plugin":"link:D:/old/location/user-plugin"}}')
    assert.equal(await read('data/eduwork-electron/dsh/profiles/desktop-017/pnpm-workspace.yaml'), 'packages: []\n')
    assert.equal(await read('data/eduwork-electron/browser/credentials.encrypted'), 'v10-encrypted-bytes')
    assert.equal(await read('config/eduwork.jsonc'), '{\n  "schemaVersion": 1\n}\n')
    assert.equal(await read('data/state/update-preferences.json'), '{"automaticUpdates":false}')
    assert.equal(await read('data/state/update-channel-040.json'), '{}')
    assert.equal(await read('data/state/software-update-preferences.json'), '{"schemaVersion":1,"enabled":false}\n')
    await assert.rejects(lstat(join(target, pendingUpdate)), { code: 'ENOENT' })
    await assert.rejects(lstat(join(target, 'data/state/updates')), { code: 'ENOENT' })
    assert.equal(await read('data/configuration/state.json'), '{"initialized":true}')
    assert.equal(await read('workspaces/sample-workspace-internal/README.md'), '# internal workspace\n')
    for (const absent of ['data/eduwork-electron/dsh/logs', 'data/eduwork-electron/dsh/profiles/desktop-017/cordis.yml', 'data/eduwork-electron/dsh/profiles/desktop-017/pnpm-lock.yaml', 'data/eduwork-electron/browser/Cache', 'data/eduwork-electron/browser/GPUCache']) {
      await assert.rejects(lstat(join(target, absent)), { code: 'ENOENT' })
    }
    const registry = JSON.parse(await read('data/eduwork-electron/dsh/storages/workspace.json'))
    const newPath = join(target, 'workspaces', 'sample-workspace-internal')
    assert.equal(registry.tables.workspaces['ws-internal'].path, newPath)
    assert.equal(registry.tables.workspaces['ws-external'].path, externalPath)
    const sessions = await readdir(join(target, 'data/eduwork-electron/dsh/sessions'))
    assert.ok(sessions.includes(sessionProjectKey(newPath)))
    assert.ok(sessions.includes(sessionProjectKey(externalPath)))
    assert.ok(!sessions.includes(sessionProjectKey(internalPath)))
    const cache = JSON.parse(await read('data/eduwork-electron/dsh/storages/session_projcache/sessions/session-internal.json'))
    assert.equal(cache.record.identity.cwd, newPath)
    assert.equal(cache.record.rows.workingDirectory.val, newPath)
    const externalCache = JSON.parse(await read('data/eduwork-electron/dsh/storages/session_projcache/sessions/session-external.json'))
    assert.equal(externalCache.record.identity.cwd, externalPath)
    assert.deepEqual(receipt.workspacesMoved, [{ id: 'ws-internal', from: internalPath, to: newPath }])
    assert.deepEqual(await treeSnapshot(source), before)
    assert.equal(await readFile(join(source, 'sample-workspace-internal/README.md'), 'utf8'), '# internal workspace\n')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('portable import shares environment directories without merging workspace identities', async () => {
  const { base, source, target, registry, internalPath, externalPath } = await fixture()
  try {
    const path = 'data/eduwork-electron/dsh/storages/workspace.json'
    const other = join(source, 'other', basename(internalPath)), missing = join(source, 'missing')
    await mkdir(other, { recursive: true })
    await writeFile(join(other, 'README.md'), 'other')
    const env = (...paths) => ({ resources: paths.map(path => ({ kind: 'dir', path })) })
    registry.unit.version = 3
    registry.tables.environments = { a: env(internalPath, externalPath), b: env(internalPath, other, missing) }
    for (const [i, ws] of Object.values(registry.tables.workspaces).entries()) {
      delete ws.path
      ws.defaultEnvironmentId = i ? 'b' : 'a'
    }
    await writeFile(join(source, path), JSON.stringify(registry))
    const options = { sourceRoot: source, targetRoot: target }
    const receipt = await run(options)
    assert.deepEqual(await run(options), receipt)
    assert.deepEqual(receipt.workspacesMissing, [{ id: 'ws-external', path: missing }])
    assert.equal(receipt.workspacesMoved.length, 2)
    await rename(source, join(base, 'offline'))
    const shared = join(target, 'workspaces', basename(internalPath))
    const extra = shared + '-2'
    assert.equal(await readFile(join(shared, 'README.md'), 'utf8'), '# internal workspace\n')
    assert.equal(await readFile(join(extra, 'README.md'), 'utf8'), 'other')
    registry.tables.environments = { a: env(shared, externalPath), b: env(shared, extra, missing) }
    assert.deepEqual(JSON.parse(await readFile(join(target, path), 'utf8')), registry)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('an interrupted workspace upgrade keeps aliases together and ignores unowned environments', async () => {
  const { base, source, target, home, registry, internalPath, externalPath } = await fixture()
  try {
    const alias = join(source, 'alias')
    await symlink(internalPath, alias, 'junction')
    registry.unit.version = 3
    registry.tables.workspaces['ws-external'] = { defaultEnvironmentId: 'env', sessionIds: ['session-external'] }
    const path = 'storages/workspace.json'
    await writeFile(join(home, path), JSON.stringify(registry))
    const options = { sourceRoot: source, targetRoot: target }
    await assert.rejects(run(options), /无法核实工作区/)
    registry.tables.environments = {
      env: { resources: [{ kind: 'dir', path: externalPath }, { kind: 'dir', path: alias }] },
      orphan: { resources: [{ kind: 'dir', path: join(source, 'resources') }] },
    }
    await writeFile(join(home, path), JSON.stringify(registry))
    await run(options)
    assert.deepEqual(await readdir(join(target, 'workspaces')), [basename(internalPath)])
    const { tables } = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh', path), 'utf8'))
    assert.equal(tables.workspaces['ws-internal'].path, join(target, 'workspaces', basename(internalPath)))
    assert.equal(tables.environments.env.resources[1].path, tables.workspaces['ws-internal'].path)
    assert.deepEqual(tables.environments.orphan, registry.tables.environments.orphan)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('explicit directory tasks follow a relocated environment resource without becoming workspace tasks', async () => {
  const { base, source, target, home, registry, internalPath, externalPath } = await fixture()
  try {
    registry.unit.version = 3
    registry.tables.workspaces['ws-internal'] = { defaultEnvironmentId: 'env', sessionIds: ['session-internal'] }
    registry.tables.environments = { env: { resources: [externalPath, internalPath].map(path => ({ kind: 'dir', path })) } }
    await writeFile(join(home, 'storages/workspace.json'), JSON.stringify(registry))
    const path = 'data/eduwork-electron/dsh/storages/schedule.json'
    const task = cwd => ({ target: { kind: 'new_once', sessionId: 'reserved', create: { destination: { kind: 'directory', cwd } } } })
    const tasks = { move: task(internalPath), stay: task(externalPath) }
    const schedule = { unit: { name: 'schedule', version: 3 }, tables: { tasks } }
    await writeFile(join(source, path), JSON.stringify(schedule))
    await run({ sourceRoot: source, targetRoot: target })
    tasks.move = task(join(target, 'workspaces', basename(internalPath)))
    assert.deepEqual(JSON.parse(await readFile(join(target, path), 'utf8')), schedule)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('only legacy task creation directories follow a moved workspace, without retargeting deliveries', async () => {
  const { base, source, target, internalPath, externalPath } = await fixture()
  try {
    const path = 'data/eduwork-electron/dsh/storages/schedule.json'
    const tasks = {
      each: { target: { kind: 'new', create: { cwd: internalPath, agentPreset: 'custom' } },
        pendingDelivery: { targetSessionId: 'reserved' }, record: { prompt: internalPath } },
      once: { target: { kind: 'new_once', sessionId: 'first', create: { cwd: internalPath } } },
      bound: { target: { kind: 'session', sessionId: 'session-internal' } },
      external: { target: { kind: 'new', create: { cwd: externalPath } } },
      nested: { target: { kind: 'new', create: { cwd: join(internalPath, 'child') } } },
      directory: { target: { kind: 'new', create: { destination: { kind: 'directory', cwd: internalPath } } } },
      workspace: { target: { kind: 'new', create: { destination: { kind: 'workspace', workspaceId: 'ws-internal' } } } }
    }
    const schedule = { unit: { name: 'schedule', version: 3 }, global: null, tables: { tasks } }
    const original = JSON.stringify(schedule)
    await writeFile(join(source, path), original)
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    tasks.each.target.create.cwd = tasks.once.target.create.cwd = receipt.workspacesMoved[0].to
    assert.deepEqual(JSON.parse(await readFile(join(target, path), 'utf8')), schedule)
    assert.equal(await readFile(join(source, path), 'utf8'), original)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a broken schedule aborts staging and retry leaves ambiguous and missing task paths untouched', async () => {
  const { base, source, target, home, internalPath, registry } = await fixture()
  try {
    const missing = join(source, 'missing')
    registry.tables.workspaces.shared = { path: internalPath }
    registry.tables.workspaces.missing = { path: missing }
    await writeFile(join(home, 'storages/workspace.json'), JSON.stringify(registry))
    const path = 'data/eduwork-electron/dsh/storages/schedule.json'
    await writeFile(join(source, path), '{')
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), SyntaxError)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
    const task = cwd => ({ target: { kind: 'new', create: { cwd } } })
    const original = JSON.stringify({ unit: { name: 'schedule', version: 2 }, global: null,
      tables: { tasks: { shared: task(internalPath), missing: task(missing) } } })
    await writeFile(join(source, path), original)
    await run({ sourceRoot: source, targetRoot: target })
    assert.equal(await readFile(join(target, path), 'utf8'), original)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('import carries the logo the config references', async () => {
  const { base, source, target } = await fixture()
  try {
    const logo = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    await mkdir(join(source, 'config/branding'), { recursive: true })
    await writeFile(join(source, 'config/branding/logo.png'), logo)
    const config = '{\n  "schemaVersion": 1,\n  "product": { "logoFile": "branding/logo.png" }\n}\n'
    await writeFile(join(source, 'config/eduwork.jsonc'), config)
    await run({ sourceRoot: source, targetRoot: target })
    assert.equal(await readFile(join(target, 'config/eduwork.jsonc'), 'utf8'), config)
    assert.deepEqual(await readFile(join(target, 'config/branding/logo.png')), logo)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a logo path outside the config directory is neither copied nor fatal', async () => {
  const { base, source, target } = await fixture()
  try {
    await writeFile(join(source, 'escape.png'), 'outside')
    await writeFile(join(source, 'config/eduwork.jsonc'), '{\n  "schemaVersion": 1,\n  "product": { "logoFile": "../escape.png" }\n}\n')
    const plan = await buildCopyPlan(await inspectPortableSource({ sourceRoot: source, distribution }), target)
    assert.equal(plan.files.some(file => file.target.includes('escape')), false)
    assert.equal((await run({ sourceRoot: source, targetRoot: target })).state, 'imported')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a config the runtime would refuse contributes no logo reference', async () => {
  for (const text of ['', '{\n  "product": { "logoFile": "branding/logo.png" }\n']) {
    const { base, source, target } = await fixture()
    try {
      await mkdir(join(source, 'config/branding'), { recursive: true })
      await writeFile(join(source, 'config/branding/logo.png'), 'logo')
      await writeFile(join(source, 'config/eduwork.jsonc'), text)
      const plan = await buildCopyPlan(await inspectPortableSource({ sourceRoot: source, distribution }), target)
      assert.equal(plan.files.some(file => file.target.includes('branding')), false)
      assert.equal((await run({ sourceRoot: source, targetRoot: target })).state, 'imported')
    } finally { await rm(base, { recursive: true, force: true }) }
  }
})

test('a second import with an unchanged source reuses the receipt', async () => {
  const { base, source, target } = await fixture()
  try {
    const first = await run({ sourceRoot: source, targetRoot: target })
    const second = await run({ sourceRoot: source, targetRoot: target, onProgress: assert.fail })
    assert.deepEqual(second, first)
  } finally { await rm(base, { recursive: true, force: true }) }
})

for (const [description, change, error] of [
  ['an empty child disappears from the target', async ({ target }) => {
    await rm(join(target, 'workspaces/sample-workspace-internal/empty-child'), { recursive: true })
  }, /目标.*目录/],
  ['an empty child appears in the source', async ({ internalPath }) => {
    await mkdir(join(internalPath, 'new-empty-child'))
  }, /发生变化/],
  ['an empty workspace disappears from both sides', async ({ source, target }) => {
    await rm(join(source, 'empty-workspace'), { recursive: true })
    await rm(join(target, 'workspaces/empty-workspace'), { recursive: true })
  }, /发生变化/],
  ['a remapped session directory disappears from the target', async ({ target }) => {
    const remapped = sessionProjectKey(join(target, 'workspaces/sample-workspace-internal'))
    await rm(join(target, 'data/eduwork-electron/dsh/sessions', remapped), { recursive: true })
  }, /目标.*目录/],
]) {
  test(`a retry refuses the old receipt when ${description}`, async () => {
    const input = await fixture()
    const { base, source, target, internalPath, home, registry } = input
    try {
      await mkdir(join(internalPath, 'empty-child'))
      const empty = join(source, 'empty-workspace')
      await mkdir(empty)
      registry.tables.workspaces['ws-empty'] = { path: empty, sessionIds: [] }
      await writeFile(join(home, 'storages/workspace.json'), JSON.stringify(registry))
      const first = await run({ sourceRoot: source, targetRoot: target })
      assert.ok(first.workspacesMoved.some(move => move.id === 'ws-empty'))
      await change(input)
      await assert.rejects(run({ sourceRoot: source, targetRoot: target, onProgress: assert.fail }), error)
      assert.equal(await readFile(join(target, 'data/eduwork-electron/dsh/memory.sqlite3'), 'utf8'), 'memory-db')
    } finally { await rm(base, { recursive: true, force: true }) }
  })
}

test('a file-only legacy receipt cannot prove a prior import matches', async () => {
  const { base, source, target } = await fixture()
  try {
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    const plan = await buildCopyPlan(await inspectPortableSource({ sourceRoot: source, distribution }), target)
    await writeFile(join(target, '.eduwork-migration.json'), JSON.stringify({
      ...receipt, schemaVersion: 1, planDigest: sha256(JSON.stringify(plan.files)),
    }))
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, onProgress: assert.fail }), /已有数据/)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('workspace directories survive import even when they contain no files', async () => {
  const { base, source, target, internalPath, registry, home } = await fixture()
  try {
    const empty = join(source, 'empty-workspace')
    await mkdir(empty)
    await mkdir(join(internalPath, 'empty-child'))
    registry.tables.workspaces['ws-empty'] = { path: empty, sessionIds: [] }
    const registryPath = 'storages/workspace.json'
    await writeFile(join(home, registryPath), JSON.stringify(registry))
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    const imported = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh', registryPath), 'utf8'))
    const emptyTarget = join(target, 'workspaces', 'empty-workspace')
    const nonEmptyTarget = join(target, 'workspaces', 'sample-workspace-internal')
    assert.deepEqual(await readdir(emptyTarget), [])
    assert.deepEqual(await readdir(join(nonEmptyTarget, 'empty-child')), [])
    assert.deepEqual(receipt.workspacesMoved, [
      { id: 'ws-internal', from: internalPath, to: nonEmptyTarget },
      { id: 'ws-empty', from: empty, to: emptyTarget },
    ])
    assert.deepEqual(receipt.workspacesMissing, [])
    for (const move of receipt.workspacesMoved) assert.equal(imported.tables.workspaces[move.id].path, move.to)
    await rm(emptyTarget, { recursive: true })
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /工作区目录/)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('changes to empty workspace directories invalidate the staged copy', async () => {
  const { base, source, target, internalPath } = await fixture()
  try {
    const emptyChild = join(internalPath, 'empty-child')
    await mkdir(emptyChild)
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, onProgress: async ({ copied }) => {
      if (copied === 1) await rm(emptyChild, { recursive: true })
    } }), /仍在被写入/)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('an existing target with other data is refused, and a changed source invalidates the receipt', async () => {
  const { base, source, target } = await fixture()
  try {
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'existing.txt'), 'user data')
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /已有数据/)
    assert.equal(await readFile(join(target, 'existing.txt'), 'utf8'), 'user data')
    await rm(target, { recursive: true, force: true })
    await run({ sourceRoot: source, targetRoot: target })
    await writeFile(join(source, 'data/eduwork-electron/dsh/memory.sqlite3'), 'changed-after-import')
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /发生变化/)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('identity mismatch, non-Electron shells and installed-layout sources are refused', async () => {
  const { base, source, target } = await fixture()
  try {
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, distribution: 'other-edition' }), /发行标识不符/)
    const releasePath = join(source, 'release.json')
    const release = JSON.parse(await readFile(releasePath, 'utf8'))
    await writeFile(releasePath, JSON.stringify({ ...release, shell: 'wails' }))
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /Wails/)
    await writeFile(releasePath, JSON.stringify(release))
    const desktopPath = join(source, 'resources/app/eduwork.desktop.json')
    const desktop = JSON.parse(await readFile(desktopPath, 'utf8'))
    await writeFile(desktopPath, JSON.stringify({ ...desktop, dataLayout: 'installed' }))
    await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /安装形态/)
    await writeFile(desktopPath, JSON.stringify(desktop))
    await assert.rejects(run({ sourceRoot: join(base, 'does-not-exist'), targetRoot: target }), /release\.json/)
    await assert.rejects(run({ sourceRoot: 'relative/path', targetRoot: target }), /绝对路径/)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('source and target must be separate, and link paths are refused', async t => {
  const { base, source, target } = await fixture()
  try {
    await assert.rejects(run({ sourceRoot: source, targetRoot: source }), /separate/)
    await assert.rejects(run({ sourceRoot: source, targetRoot: join(source, 'data/nested-target') }), /separate/)
    await assert.rejects(run({ sourceRoot: source, targetRoot: join(base, 'wrapper', '..') }), /越界|链接|separate/)
    let linked = true
    const linkPath = join(base, 'source-link')
    try { await symlink(source, linkPath, 'junction') } catch { linked = false }
    if (linked) {
      await assert.rejects(run({ sourceRoot: linkPath, targetRoot: target }), /链接/)
      const ancestorAlias = join(base, 'ancestor-alias')
      await symlink(base, ancestorAlias, 'junction')
      await assert.rejects(run({ sourceRoot: join(ancestorAlias, 'old-app'), targetRoot: target }), /链接/)
      await rm(ancestorAlias, { force: true })
      const dataLink = join(source, 'data/eduwork-electron/dsh/skills')
      await symlink(join(base, 'elsewhere'), dataLink, 'junction')
      await mkdir(join(base, 'elsewhere'), { recursive: true })
      await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /链接/)
      await rm(dataLink, { force: true })
    } else t.skip('symlink creation unavailable')
  } finally { await rm(base, { recursive: true, force: true }) }
})

for (const relativeDir of ['data/eduwork-electron', 'data/eduwork-electron/dsh/profiles/desktop-017', 'config', 'resources/app']) {
  test(`an intermediate junction at ${relativeDir} prevents activation`, async () => {
    const { base, source, target } = await fixture()
    try {
      const path = join(source, relativeDir), outside = join(base, 'outside')
      await rename(path, outside)
      await symlink(outside, path, 'junction')
      await assert.rejects(run({ sourceRoot: source, targetRoot: target }), /链接|越界/)
      await assert.rejects(lstat(target), { code: 'ENOENT' })
    } finally { await rm(base, { recursive: true, force: true }) }
  })
}

test('a source still being written aborts before activation and keeps the source intact', async () => {
  const { base, source, target } = await fixture()
  try {
    const memoryPath = join(source, 'data/eduwork-electron/dsh/memory.sqlite3')
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, onProgress: async update => {
      if (update.copied === 1) await writeFile(memoryPath, 'written-during-import')
    } }), /仍在被写入|校验失败/)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
    const leftovers = (await readdir(base)).filter(name => name.startsWith('.eduwork-import-'))
    assert.deepEqual(leftovers, [])
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('insufficient disk space refuses before any copy', async () => {
  const { base, source, target } = await fixture()
  try {
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, freeSpace: async () => ({ bavail: 1, bsize: 512 }) }), /空间不足/)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a copy failure cleans the stage and a retry succeeds', async () => {
  const { base, source, target } = await fixture()
  try {
    const memoryPath = join(source, 'data/eduwork-electron/dsh/memory.sqlite3')
    const original = await readFile(memoryPath)
    let failed = false
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, onProgress: async update => {
      if (!failed && update.copied === 1) { failed = true; await rm(memoryPath, { force: true }) }
    } }), /ENOENT|校验失败|仍在被写入/)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
    assert.deepEqual((await readdir(base)).filter(name => name.startsWith('.eduwork-import-')), [])
    await writeFile(memoryPath, original)
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.equal(receipt.state, 'imported')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('running source processes block the import', async () => {
  const { base, source, target } = await fixture()
  try {
    await assert.rejects(run({ sourceRoot: source, targetRoot: target, listProcesses: async () => [{ pid: 4242, name: 'EduWork-Electron.exe' }] }), /仍在运行/)
    await assert.rejects(lstat(target), { code: 'ENOENT' })
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a source relaunched during manual import prevents activation even without source writes', async t => {
  const { base, source, target } = await fixture()
  t.after(() => rm(base, { recursive: true, force: true }))
  let running = false
  await assert.rejects(run({ sourceRoot: source, targetRoot: target,
    listProcesses: async () => running ? [{ pid: process.pid, name: 'EduWork.exe' }] : [],
    onProgress: () => { running = true },
  }), /仍在运行/)
  assert.equal(running, true)
  await assert.rejects(lstat(target), { code: 'ENOENT' })
  assert.deepEqual((await readdir(base)).filter(name => name.startsWith('.eduwork-import-')), [])
})

test('large workspace details stay outside the activation receipt and preserve redirect and directory actions', async t => {
  const { base, source, home, registry } = await fixture()
  t.after(() => rm(base, { recursive: true, force: true }))
  for (let i = 0; i < 4200; i++) {
    const id = `missing-${i}`
    registry.global.workspaceIds.push(id)
    registry.tables.workspaces[id] = { ...registry.tables.workspaces['ws-internal'], sessionIds: [], path: join(source, id) }
  }
  await writeFile(join(home, 'storages/workspace.json'), JSON.stringify(registry))
  const target = join(base, 'EduWork', distribution)
  const receipt = await run({ sourceRoot: source, targetRoot: target })
  assert.ok((await lstat(join(target, '.eduwork-migration.json'))).size < 8192)
  const workspaceFile = join(target, '.eduwork-migration-workspaces.json')
  assert.equal(JSON.parse(await readFile(workspaceFile, 'utf8')).workspacesMissing.length, 4200)
  assert.equal(receipt.workspacesMissingCount, 4200)
  assert.deepEqual(readPortableMigrationReceipt(target, { distribution, sourceRoot: source, strict: true }), receipt)
  const settings = { distribution, portableMigration: true, dataLayout: 'portable' }
  assert.deepEqual(portableRedirectGate({ root: source, localAppData: base, settings, platform: 'win32' }), { receipt })
  const opened = []
  const notice = migrationNotice({ dataLayout: 'installed', distribution, programDir: base, dataDir: target, openPath: path => opened.push(path) && '' })
  const status = await notice('migration-notice-status')
  assert.equal(status.available, true)
  assert.equal(status.workspacesMissing.length, 100)
  await writeFile(workspaceFile, '{')
  const degraded = await notice('migration-notice-status')
  assert.equal(degraded.available, true)
  assert.deepEqual(degraded.workspacesMissing, [])
  for (const action of ['program', 'data', 'legacy']) await notice('open-migration-directory', action)
  assert.deepEqual(opened, [base, target, source])
})

test('retry reclaims only confirmed interrupted stages before checking disk space', async () => {
  const { base, source, target } = await fixture()
  try {
    const child = spawn(process.execPath, ['-e', ''])
    await once(child, 'close')
    const stage = async (root, edition, ownerPid, suffix, marker = {}, tag = '') => {
      const key = sha256(JSON.stringify([edition, root])).slice(0, 16)
      const name = `.eduwork-import-${tag}${key}-00000000-0000-4000-8000-00000000000${suffix}`
      const path = join(base, name)
      await mkdir(path)
      await writeFile(join(path, '.eduwork-import-progress.json'), JSON.stringify({ schemaVersion: 1, state: 'copying',
        target: root, distribution: edition, ownerPid, stage: name, ...marker }))
      await writeFile(join(path, 'partial.txt'), 'partial')
      return path
    }
    const orphan = await stage(target, distribution, child.pid, 1)
    const otherEdition = await stage(join(base, 'other-edition'), 'other-edition', child.pid, 2)
    const otherActive = await stage(join(base, 'other-target'), distribution, process.pid, 3)
    const active = await stage(target, distribution, process.pid, 4)
    const wrongOwner = await stage(target, distribution, child.pid, 5, { target: join(base, 'other-target') })
    const taggedOrphan = await stage(target, distribution, child.pid, 6, {}, 'eduwork-')
    const prefixCollision = await stage(target, distribution, child.pid, 7, {}, 'eduwork-beta-')
    const legacy = join(base, '.eduwork-import-legacy')
    await mkdir(legacy)
    await writeFile(join(legacy, '.eduwork-import-progress.json'), '{"state":"copying"}')
    await writeFile(join(legacy, 'partial.txt'), 'partial')
    const preserved = [otherEdition, otherActive, active, wrongOwner, prefixCollision, legacy]
    const before = await Promise.all(preserved.map(treeSnapshot))
    const receipt = await run({ sourceRoot: source, targetRoot: target, freeSpace: async () => {
      return (await readdir(base)).includes(basename(orphan)) ? { bavail: 0, bsize: 4096 } : ampleSpace()
    } })
    assert.equal(receipt.state, 'imported')
    await assert.rejects(lstat(orphan), { code: 'ENOENT' })
    await assert.rejects(lstat(taggedOrphan), { code: 'ENOENT' })
    assert.deepEqual(await Promise.all(preserved.map(treeSnapshot)), before)
  } finally { await rm(base, { recursive: true, force: true }) }
})

for (const canCreateStage of [true, false]) {
  test(`an unlistable target parent ${canCreateStage ? 'permits import' : 'reports the stage creation error'}`, async t => {
    const { base, source, target } = await fixture()
    try {
      const leftover = join(base, '.eduwork-import-leftover')
      await mkdir(leftover)
      const readDir = fs.readdir
      const deniedList = Object.assign(Error('cannot list target parent'), { code: 'EACCES', syscall: 'scandir' })
      mockFs(t, 'readdir', (path, options) => path === base ? Promise.reject(deniedList) : readDir(path, options))
      if (canCreateStage) {
        assert.equal((await run({ sourceRoot: source, targetRoot: target })).state, 'imported')
      } else {
        const makeDir = fs.mkdir
        const deniedCreate = Object.assign(Error('cannot create import stage'), { code: 'EACCES', syscall: 'mkdir' })
        mockFs(t, 'mkdir', (path, options) => dirname(path) === base && basename(path).startsWith('.eduwork-import-')
          ? Promise.reject(deniedCreate) : makeDir(path, options))
        await assert.rejects(run({ sourceRoot: source, targetRoot: target }), error => error === deniedCreate)
        await assert.rejects(lstat(target), { code: 'ENOENT' })
      }
      assert.ok((await lstat(leftover)).isDirectory())
    } finally { await rm(base, { recursive: true, force: true }) }
  })
}

test('targets that differ only by case have distinct stage prefixes and cannot reclaim each other', async () => {
  const { base, source, target } = await fixture()
  try {
    const alternate = join(base, 'USER-ROOT')
    const hold = Error('stop after observing the stage')
    const child = spawn(process.execPath, ['-e', ''])
    await once(child, 'close')
    const observe = async targetRoot => {
      let marker
      await assert.rejects(run({ sourceRoot: source, targetRoot, onProgress: async () => {
        for (const name of (await readdir(base)).filter(name => name.startsWith('.eduwork-import-'))) {
          const candidate = JSON.parse(await readFile(join(base, name, '.eduwork-import-progress.json'), 'utf8'))
          if (candidate.ownerPid === process.pid) marker = candidate
        }
        throw hold
      } }), hold)
      return marker
    }
    const first = await observe(target)
    const firstStage = join(base, first.stage)
    await mkdir(firstStage)
    await writeFile(join(firstStage, '.eduwork-import-progress.json'), JSON.stringify({ ...first, ownerPid: child.pid }))
    const second = await observe(alternate)
    assert.notEqual(first.stage.slice(0, -36), second.stage.slice(0, -36))
    assert.ok((await lstat(firstStage)).isDirectory())

    const mismatched = join(base, first.stage)
    await writeFile(join(mismatched, '.eduwork-import-progress.json'), JSON.stringify({ ...first, target: alternate, ownerPid: child.pid }))
    assert.equal((await run({ sourceRoot: source, targetRoot: target })).state, 'imported')
    assert.ok((await lstat(mismatched)).isDirectory())
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('an existing workspace in a case-distinct sibling is external', async t => {
  const { base, source, target, home, registry, externalPath } = await fixture()
  try {
    const sibling = join(base, 'OLD-APP', 'empty-workspace')
    const { realpath } = fs
    mockFs(t, 'realpath', path => path === sibling ? realpath(externalPath).then(() => sibling) : realpath(path))
    registry.tables.workspaces['ws-external'].path = sibling
    await writeFile(join(home, 'storages/workspace.json'), JSON.stringify(registry))
    const plan = await buildCopyPlan(await inspectPortableSource({ sourceRoot: source, distribution }), target)
    assert.deepEqual(plan.moves.map(move => move.id), ['ws-internal'])
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the copy plan excludes generated runtime state and keeps external workspaces in place', async () => {
  const { base, source, target, externalPath } = await fixture()
  try {
    const inspected = await inspectPortableSource({ sourceRoot: source, distribution })
    const plan = await buildCopyPlan(inspected, target)
    const targets = plan.files.map(file => file.target.replaceAll('\\', '/'))
    assert.ok(targets.includes('data/eduwork-electron/dsh/memory.sqlite3'))
    assert.ok(targets.includes('data/eduwork-electron/browser/Local Storage/leveldb/000001.log'))
    assert.ok(targets.includes('data/eduwork-electron/dsh/profiles/desktop-017/package.json'))
    assert.ok(!targets.some(path => path.includes('logs/') || path.includes('Cache/') || path.endsWith('cordis.yml') || path.includes('node_modules')))
    assert.ok(!targets.some(path => path.startsWith('workspaces/') && path.includes('external')))
    assert.ok(targets.some(path => path.startsWith('workspaces/sample-workspace-internal/')))
    assert.equal(plan.moves.length, 1)
    assert.equal(plan.moves[0].oldPath, join(source, 'sample-workspace-internal'))
    const externalSessions = plan.files.filter(file => file.sourcePath.startsWith(join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(externalPath)}`)))
    assert.equal(externalSessions.length, 1)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the Windows process lister parses real system processes without matching unrelated ones', { skip: process.platform !== 'win32' }, async () => {
  const { base, source } = await fixture()
  try {
    const lister = windowsSourceProcessLister(source)
    assert.deepEqual(await lister(), [])
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the process filter counts executables under the source root and command lines only when the executable path is unreadable', { skip: process.platform !== 'win32' }, async () => {
  const root = 'D:\\Apps\\EduWork'
  const row = (pid, name, executablePath, commandLine) => ({ ProcessId: pid, ParentProcessId: 0, Name: name, ExecutablePath: executablePath, CommandLine: commandLine })
  const found = await windowsSourceProcessLister(root, 999, async () => [
    row(10, 'EduWork.exe', `${root}\\EduWork.exe`, `"${root}\\EduWork.exe"`),
    row(11, 'codex.exe', 'C:\\tools\\codex.exe', `codex "work in ${root}\\data"`),
    row(12, 'notepad.exe', 'C:\\Windows\\notepad.exe', `notepad "${root}\\logs\\main.log"`),
    row(13, 'EduWork.exe', null, `"${root}\\EduWork.exe" --elevated`),
    row(14, 'EduWork.exe', null, `"${root}-backup\\EduWork.exe"`),
    row(15, 'EduWork.exe', null, `"${root}备份\\EduWork.exe"`)
  ])()
  assert.deepEqual(found.map(row => row.pid), [10, 13])
})

test('the Windows process lister detects a running executable under the source root and ignores processes that only mention the path', { skip: process.platform !== 'win32' }, async () => {
  const { base, source } = await fixture()
  const { spawn } = await import('node:child_process')
  const { copyFileSync } = await import('node:fs')
  const chineseRoot = join(base, '中文旧客户端')
  await mkdir(chineseRoot, { recursive: true })
  copyFileSync(process.env.ComSpec, join(chineseRoot, 'cmd.exe'))
  const children = []
  try {
    const referencing = spawn(process.execPath, ['-e', `setTimeout(()=>{},30000) /* ${source} */`], { stdio: 'ignore' })
    const sibling = spawn(process.execPath, ['-e', `setTimeout(()=>{},30000) /* ${source}-backup */`], { stdio: 'ignore' })
    const chinese = spawn(join(chineseRoot, 'cmd.exe'), ['/c', 'ping -n 10 127.0.0.1'], { stdio: 'ignore' })
    children.push(referencing, sibling, chinese)
    const found = await windowsSourceProcessLister(source)()
    assert.ok(!found.some(row => row.pid === referencing.pid), 'a process that only names the folder must not block the import')
    assert.ok(!found.some(row => row.pid === sibling.pid), 'a sibling directory sharing the prefix must not match')
    const chineseFound = await windowsSourceProcessLister(chineseRoot)()
    assert.ok(chineseFound.some(row => row.pid === chinese.pid), 'an executable under a Chinese source root must survive the PowerShell pipe encoding')
  } finally {
    await Promise.all(children.map(child => new Promise(done => {
      if (child.exitCode !== null || child.signalCode !== null) return done()
      child.once('exit', done)
      child.kill()
    })))
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('projcache entries are remapped by cached cwd even when the registry omits the session', async () => {
  const { base, source, target } = await fixture()
  try {
    const internalPath = join(source, 'sample-workspace-internal')
    const stray = JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, cwd: internalPath }, rows: { workingDirectory: { ver: 1, seq: 1, val: internalPath } } } })
    await writeFile(join(source, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-unlisted.json'), stray)
    await writeFile(join(source, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-corrupt.json'), '{not json')
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    const cache = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-unlisted.json'), 'utf8'))
    const newPath = receipt.workspacesMoved[0].to
    assert.equal(cache.record.identity.cwd, newPath)
    assert.equal(cache.record.rows.workingDirectory.val, newPath)
    assert.equal(await readFile(join(target, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-corrupt.json'), 'utf8'), '{not json')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a disconnected network workspace stays external instead of failing the import', async () => {
  const { base, source, target } = await fixture()
  try {
    const registryPath = join(source, 'data/eduwork-electron/dsh/storages/workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    const disconnected = '\\\\eduwork-invalid-host\\share\\workspace'
    registry.tables.workspaces['ws-disconnected'] = { path: disconnected, title: 'disconnected', sessionIds: [], createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z' }
    registry.global.workspaceIds.push('ws-disconnected')
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.equal(receipt.state, 'imported')
    const after = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/workspace.json'), 'utf8'))
    assert.equal(after.tables.workspaces['ws-disconnected'].path, disconnected)
    assert.ok(!receipt.workspacesMoved.some(move => move.id === 'ws-disconnected'))
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('resume recognizes a Windows case alias in a legacy receipt without a release manifest', { skip: process.platform !== 'win32' }, async t => {
  const { base, source, target, internalPath } = await fixture()
  t.after(() => rm(base, { recursive: true, force: true }))
  const sourceRoot = join(base, 'OLD-APP')
  await rename(source, join(base, 'staging'))
  await rename(join(base, 'staging'), sourceRoot)
  const receipt = await run({ sourceRoot, targetRoot: target })
  assert.equal(receipt.legacyProgram, undefined)
  const [{ to, originalRoot }] = receipt.workspacesMoved
  assert.equal(originalRoot, await realpath(internalPath))
  const notice = migrationNotice({ dataLayout: 'installed', distribution, programDir: join(base, 'program'), dataDir: target })
  delete receipt.workspacesMoved[0].originalRoot
  await writeFile(join(target, '.eduwork-migration.json'), JSON.stringify(receipt))
  assert.deepEqual((await notice('migration-workspaces')).moves, [{ from: internalPath, to }])
})

test('a workspace registered through a junction spelling inside the source is still internal', async t => {
  const { base, source, target, internalPath } = await fixture()
  try {
    const alias = join(source, 'ws-alias')
    try { await symlink(internalPath, alias, 'junction') } catch { return t.skip('symlink creation unavailable') }
    const registryPath = join(source, 'data/eduwork-electron/dsh/storages/workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    registry.tables.workspaces['ws-internal'].path = alias
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    const sessionsRoot = join(source, 'data/eduwork-electron/dsh/sessions')
    await rename(join(sessionsRoot, sessionProjectKey(internalPath)), join(sessionsRoot, sessionProjectKey(alias)))
    const cachePath = join(source, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-internal.json')
    const cache = JSON.parse(await readFile(cachePath, 'utf8'))
    cache.record.identity.cwd = alias
    cache.record.rows.workingDirectory.val = alias
    await writeFile(cachePath, JSON.stringify(cache, null, 2))
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.equal(receipt.workspacesMoved.length, 1)
    assert.equal(receipt.workspacesMoved[0].from, alias)
    assert.equal(receipt.workspacesMoved[0].originalRoot, internalPath)
    const newPath = receipt.workspacesMoved[0].to
    assert.equal(newPath, join(target, 'workspaces', 'sample-workspace-internal'))
    const sessions = await readdir(join(target, 'data/eduwork-electron/dsh/sessions'))
    assert.ok(sessions.includes(sessionProjectKey(newPath)))
    assert.ok(!sessions.includes(sessionProjectKey(alias)))
    const movedCache = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-internal.json'), 'utf8'))
    assert.equal(movedCache.record.identity.cwd, newPath)
    assert.equal(await readFile(join(target, 'workspaces/sample-workspace-internal/README.md'), 'utf8'), '# internal workspace\n')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the imported session header cwd is remapped so the runtime identity check passes', async () => {
  const { base, source, target, internalPath } = await fixture()
  try {
    const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
    const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), checksum)
    const headerLine = cwd => JSON.stringify({ type: 'session', version: 4, id: 'session-internal', createdAt: 1794645447166, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
    const eventFrame = frame('{"type":"event","seq":1,"kind":"message"}\n')
    const sessionRel = `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}/session-internal/session.v4.jsonl.zstd`
    await writeFile(join(source, sessionRel), Buffer.concat([frame(headerLine(internalPath)), eventFrame]))
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    const newPath = receipt.workspacesMoved[0].to
    const imported = await readFile(join(target, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(newPath)}/session-internal/session.v4.jsonl.zstd`))
    const headerFrame = frame(headerLine(newPath))
    // Header frame now names the new workspace; the event frame is untouched.
    assert.equal(zstdDecompressSync(imported.subarray(0, headerFrame.length)).toString('utf8'), headerLine(newPath))
    assert.deepEqual(imported.subarray(headerFrame.length), eventFrame)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('colliding project keys split sessions by header cwd instead of giving all to the first workspace', async () => {
  const { base, source, target, internalPath } = await fixture()
  try {
    // The upstream encoding collapses separator runs, so these two distinct
    // internal workspaces share one session directory key.
    const pathA = join(source, 'Projects/Team/Code'), pathB = join(source, 'Projects/Team-Code')
    assert.equal(sessionProjectKey(pathA), sessionProjectKey(pathB))
    for (const [path, title] of [[pathA, 'A'], [pathB, 'B']]) {
      await mkdir(path, { recursive: true })
      await writeFile(join(path, 'README.md'), `# ${title}\n`)
    }
    const registryPath = join(source, 'data/eduwork-electron/dsh/storages/workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    delete registry.tables.workspaces['ws-internal']
    const stamp = '2026-11-14T00:00:00.000Z'
    registry.tables.workspaces['ws-a'] = { path: pathA, title: 'A', sessionIds: ['session-a'], createdAt: stamp, updatedAt: stamp }
    registry.tables.workspaces['ws-b'] = { path: pathB, title: 'B', sessionIds: ['session-b'], createdAt: stamp, updatedAt: stamp }
    registry.global.workspaceIds = ['ws-a', 'ws-b', 'ws-external']
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    await rm(join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`), { recursive: true, force: true })
    const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
    const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), checksum)
    const headerLine = (id, cwd) => JSON.stringify({ type: 'session', version: 4, id, createdAt: 1794645447166, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
    const eventA = frame('{"type":"event","seq":1,"kind":"message","payload":"a"}\n')
    const eventB = frame('{"type":"event","seq":1,"kind":"message","payload":"b"}\n')
    const shared = join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(pathA)}`)
    await mkdir(join(shared, 'session-a'), { recursive: true })
    await writeFile(join(shared, 'session-a/session.v4.jsonl.zstd'), Buffer.concat([frame(headerLine('session-a', pathA)), eventA]))
    await mkdir(join(shared, 'session-b'), { recursive: true })
    await writeFile(join(shared, 'session-b/session.v4.jsonl.zstd'), Buffer.concat([frame(headerLine('session-b', pathB)), eventB]))
    // A torn session cannot be classified; it must survive in place, not vanish.
    await mkdir(join(shared, 'session-corrupt'), { recursive: true })
    await writeFile(join(shared, 'session-corrupt/session.v4.jsonl.zstd'), 'torn bytes')
    const projcache = (id, cwd) => JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, cwd }, rows: { workingDirectory: { ver: 1, seq: 1, val: cwd } } } }, null, 2)
    const cacheDir = join(source, 'data/eduwork-electron/dsh/storages/session_projcache/sessions')
    await writeFile(join(cacheDir, 'session-a.json'), projcache('session-a', pathA))
    await writeFile(join(cacheDir, 'session-b.json'), projcache('session-b', pathB))
    const before = await treeSnapshot(source)
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.deepEqual(receipt.workspacesMoved.map(move => move.id).sort(), ['ws-a', 'ws-b'])
    const newA = join(target, 'workspaces', 'Code'), newB = join(target, 'workspaces', 'Team-Code')
    const sessionsRoot = join(target, 'data/eduwork-electron/dsh/sessions')
    const keyA = sessionProjectKey(newA), keyB = sessionProjectKey(newB)
    assert.notEqual(keyA, keyB)
    assert.deepEqual((await readdir(join(sessionsRoot, keyA))).sort(), ['session-a'])
    assert.deepEqual((await readdir(join(sessionsRoot, keyB))).sort(), ['session-b'])
    assert.deepEqual(await readdir(join(sessionsRoot, sessionProjectKey(pathA))), ['session-corrupt'])
    const importedA = await readFile(join(sessionsRoot, keyA, 'session-a/session.v4.jsonl.zstd'))
    const headerA = frame(headerLine('session-a', newA))
    assert.equal(zstdDecompressSync(importedA.subarray(0, headerA.length)).toString('utf8'), headerLine('session-a', newA))
    assert.deepEqual(importedA.subarray(headerA.length), eventA)
    const importedB = await readFile(join(sessionsRoot, keyB, 'session-b/session.v4.jsonl.zstd'))
    const headerB = frame(headerLine('session-b', newB))
    assert.equal(zstdDecompressSync(importedB.subarray(0, headerB.length)).toString('utf8'), headerLine('session-b', newB))
    assert.deepEqual(importedB.subarray(headerB.length), eventB)
    assert.equal(await readFile(join(sessionsRoot, sessionProjectKey(pathA), 'session-corrupt/session.v4.jsonl.zstd'), 'utf8'), 'torn bytes')
    const after = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/workspace.json'), 'utf8'))
    assert.equal(after.tables.workspaces['ws-a'].path, newA)
    assert.equal(after.tables.workspaces['ws-b'].path, newB)
    for (const [id, newPath] of [['session-a', newA], ['session-b', newB]]) {
      const cache = JSON.parse(await readFile(join(target, `data/eduwork-electron/dsh/storages/session_projcache/sessions/${id}.json`), 'utf8'))
      assert.equal(cache.record.identity.cwd, newPath)
      assert.equal(cache.record.rows.workingDirectory.val, newPath)
    }
    assert.deepEqual(await treeSnapshot(source), before)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the migrated software-update choice keeps the backend off even when defaults enable it', async () => {
  const { base, source, target } = await fixture()
  try {
    await run({ sourceRoot: source, targetRoot: target })
    // The channel preference alone must not stand in for the user's switch.
    const prefs = join(target, 'data/state/software-update-preferences.json')
    const before = await readFile(prefs, 'utf8')
    const starts = []
    const control = await softwareUpdateControl({ dataRoot: join(target, 'data'), version: '0.4.13', defaultEnabled: true, supported: true,
      start: async options => { starts.push(options); return {
        action: async () => ({ shell: 'electron', version: '0.4.13', phase: 'ready', update: { enabled: true, state: 'up_to_date' } }),
        close: async () => {},
      } } })
    assert.equal(starts.length, 0)
    const status = await control.action('status')
    assert.equal(status.update.userEnabled, false)
    assert.equal(status.phase, 'disabled')
    await assert.rejects(control.action('download-update'), /已关闭/)
    await control.close()
    assert.equal(await readFile(prefs, 'utf8'), before)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('an internal workspace sharing a key with an external workspace leaves the external sessions in place', async () => {
  const { base, source, target, internalPath, externalPath } = await fixture()
  try {
    // <base>/old-app/sample-workspace-internal and the sibling directory
    // <base>/old-app-sample-workspace-internal encode to the same project key.
    const externalCollide = join(base, 'old-app-sample-workspace-internal')
    assert.equal(sessionProjectKey(internalPath), sessionProjectKey(externalCollide))
    await mkdir(externalCollide, { recursive: true })
    await writeFile(join(externalCollide, 'hello.md'), '# external collide\n')
    const registryPath = join(source, 'data/eduwork-electron/dsh/storages/workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    registry.tables.workspaces['ws-external'].path = externalCollide
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    await rm(join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(externalPath)}`), { recursive: true, force: true })
    const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
    const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), checksum)
    const headerLine = (id, cwd) => JSON.stringify({ type: 'session', version: 4, id, createdAt: 1794645447166, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
    const eventInternal = frame('{"type":"event","seq":1,"kind":"message","payload":"internal"}\n')
    const eventExternal = frame('{"type":"event","seq":1,"kind":"message","payload":"external"}\n')
    const shared = join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`)
    await writeFile(join(shared, 'session-internal/session.v4.jsonl.zstd'), Buffer.concat([frame(headerLine('session-internal', internalPath)), eventInternal]))
    await mkdir(join(shared, 'session-external'), { recursive: true })
    await writeFile(join(shared, 'session-external/session.v4.jsonl.zstd'), Buffer.concat([frame(headerLine('session-external', externalCollide)), eventExternal]))
    const cacheDir = join(source, 'data/eduwork-electron/dsh/storages/session_projcache/sessions')
    await writeFile(join(cacheDir, 'session-external.json'), JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, cwd: externalCollide }, rows: { workingDirectory: { ver: 1, seq: 1, val: externalCollide } } } }, null, 2))
    const before = await treeSnapshot(source)
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.deepEqual(receipt.workspacesMoved.map(move => move.id), ['ws-internal'])
    const newPath = join(target, 'workspaces', 'sample-workspace-internal')
    const sessionsRoot = join(target, 'data/eduwork-electron/dsh/sessions')
    assert.deepEqual(await readdir(join(sessionsRoot, sessionProjectKey(newPath))), ['session-internal'])
    const importedInternal = await readFile(join(sessionsRoot, sessionProjectKey(newPath), 'session-internal/session.v4.jsonl.zstd'))
    const headerInternal = frame(headerLine('session-internal', newPath))
    assert.equal(zstdDecompressSync(importedInternal.subarray(0, headerInternal.length)).toString('utf8'), headerLine('session-internal', newPath))
    assert.deepEqual(importedInternal.subarray(headerInternal.length), eventInternal)
    // The external workspace keeps its path, its key directory and its bytes.
    const externalKeyDir = join(sessionsRoot, sessionProjectKey(externalCollide))
    assert.deepEqual(await readdir(externalKeyDir), ['session-external'])
    assert.deepEqual(await readFile(join(externalKeyDir, 'session-external/session.v4.jsonl.zstd')), Buffer.concat([frame(headerLine('session-external', externalCollide)), eventExternal]))
    const after = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/workspace.json'), 'utf8'))
    assert.equal(after.tables.workspaces['ws-external'].path, externalCollide)
    const cache = JSON.parse(await readFile(join(target, 'data/eduwork-electron/dsh/storages/session_projcache/sessions/session-external.json'), 'utf8'))
    assert.equal(cache.record.identity.cwd, externalCollide)
    assert.equal(cache.record.rows.workingDirectory.val, externalCollide)
    assert.deepEqual(await treeSnapshot(source), before)
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('abrupt exit mid-copy keeps the ownership marker intact so retry reclaims copied sessions while preserving unconfirmed stages', async () => {
  const { base, source, target, internalPath } = await fixture()
  try {
    const sessionsDir = join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`)
    for (let i = 0; i < 40; i++) {
      const dir = join(sessionsDir, `synthetic-session-${String(i).padStart(2, '0')}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), `synthetic-session-payload-${i}`)
    }
    const moduleUrl = new URL('../src/portable-import.mjs', import.meta.url).href
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { importPortableData } from ${JSON.stringify(moduleUrl)}
      let callbacks = 0
      await importPortableData({
        sourceRoot: ${JSON.stringify(source)},
        targetRoot: ${JSON.stringify(target)},
        distribution: ${JSON.stringify(distribution)},
        listProcesses: async () => [],
        freeSpace: async () => ({ bavail: 1024 * 1024, bsize: 4096 }),
        onProgress: async () => { if (++callbacks === 2) process.exit(99) },
      })
    `], { stdio: ['ignore', 'pipe', 'pipe'] })
    const stderr = []
    child.stderr.on('data', chunk => stderr.push(chunk))
    const [code] = await once(child, 'close')
    assert.equal(code, 99, Buffer.concat(stderr).toString('utf8'))
    await assert.rejects(lstat(target), { code: 'ENOENT' })

    const stages = (await readdir(base)).filter(name => name.startsWith(`.eduwork-import-${distribution}-`))
    assert.equal(stages.length, 1)
    const stageName = stages[0], stageDir = join(base, stageName)
    const stageEntries = await readdir(stageDir)
    assert.equal(stageEntries.some(name => name.endsWith('.tmp')), false)
    const copiedSessions = await readdir(join(stageDir, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`))
    assert.ok(copiedSessions.length > 0, 'interrupted stage should already contain copied sessions')

    const rawMarker = await readFile(join(stageDir, '.eduwork-import-progress.json'), 'utf8')
    const marker = JSON.parse(rawMarker)
    assert.equal(rawMarker, JSON.stringify({
      schemaVersion: 1, state: 'copying', target, distribution, stage: stageName,
      ownerPid: child.pid, total: marker.total, bytes: marker.bytes, copied: 0,
    }) + '\n')

    // Keep "unconfirmed ownership is not deleted" intact for a 0-byte marker.
    const key = sha256(JSON.stringify([distribution, target])).slice(0, 16)
    const truncatedStage = join(base, `.eduwork-import-${distribution}-${key}-00000000-0000-4000-8000-000000000099`)
    await mkdir(truncatedStage)
    await writeFile(join(truncatedStage, '.eduwork-import-progress.json'), '')
    await writeFile(join(truncatedStage, 'keep.txt'), 'unconfirmed')

    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.equal(receipt.state, 'imported')
    await assert.rejects(lstat(stageDir), { code: 'ENOENT' })
    assert.equal(await readFile(join(truncatedStage, 'keep.txt'), 'utf8'), 'unconfirmed')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('the ownership marker is published atomically once before any file copy and never rewritten in place', async t => {
  const { base, source, target, internalPath } = await fixture()
  try {
    const sessionsDir = join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`)
    for (let i = 0; i < 40; i++) {
      const dir = join(sessionsDir, `order-session-${String(i).padStart(2, '0')}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'session.v4.jsonl.zstd'), `order-session-payload-${i}`)
    }
    const events = []
    const origWrite = fs.writeFile, origRename = fs.rename, origCopy = fs.copyFile
    mockFs(t, 'writeFile', (path, data, options) => {
      const name = basename(String(path))
      if (name === '.eduwork-import-progress.json') events.push(['write-direct', name])
      else if (name.startsWith('.eduwork-import-progress.') && name.endsWith('.tmp')) events.push(['write-tmp', name])
      return origWrite(path, data, options)
    })
    mockFs(t, 'rename', (from, to) => {
      if (basename(String(to)) === '.eduwork-import-progress.json') events.push(['publish-marker', basename(String(from))])
      return origRename(from, to)
    })
    mockFs(t, 'copyFile', (from, to, mode) => {
      if (!events.some(([kind]) => kind === 'first-copy')) events.push(['first-copy'])
      return origCopy(from, to, mode)
    })
    const receipt = await run({ sourceRoot: source, targetRoot: target })
    assert.equal(receipt.state, 'imported')
    assert.deepEqual(events.map(([kind]) => kind), ['write-tmp', 'publish-marker', 'first-copy'])
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('Windows case-colliding external project key keeps external sessions in place during portable import', { skip: process.platform !== 'win32' }, async () => {
  const { base, source, target, internalPath, externalPath } = await fixture()
  try {
    const externalCollide = join(base, 'OLD-APP-SAMPLE-WORKSPACE-INTERNAL')
    assert.notEqual(sessionProjectKey(internalPath), sessionProjectKey(externalCollide))
    assert.equal(sessionProjectKey(internalPath).toLowerCase(), sessionProjectKey(externalCollide).toLowerCase())
    await mkdir(externalCollide, { recursive: true })
    const registryPath = join(source, 'data/eduwork-electron/dsh/storages/workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    registry.tables.workspaces['ws-external'].path = externalCollide
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    await rm(join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(externalPath)}`), { recursive: true, force: true })
    const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
    const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), checksum)
    const headerLine = (id, cwd) => JSON.stringify({ type: 'session', version: 4, id, createdAt: 1794645447166, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }) + '\n'
    const shared = join(source, `data/eduwork-electron/dsh/sessions/${sessionProjectKey(internalPath)}`)
    await writeFile(join(shared, 'session-internal/session.v4.jsonl.zstd'), frame(headerLine('session-internal', internalPath)))
    await mkdir(join(shared, 'session-external'), { recursive: true })
    await writeFile(join(shared, 'session-external/session.v4.jsonl.zstd'), frame(headerLine('session-external', externalCollide)))
    await run({ sourceRoot: source, targetRoot: target })
    const newPath = join(target, 'workspaces', 'sample-workspace-internal')
    const sessionsRoot = join(target, 'data/eduwork-electron/dsh/sessions')
    assert.deepEqual(await readdir(join(sessionsRoot, sessionProjectKey(newPath))), ['session-internal'])
    assert.deepEqual(await readdir(join(sessionsRoot, sessionProjectKey(externalCollide))), ['session-external'])
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('portable import preserves intra-tree hard links under dsh/attachments', async () => {
  const { base, source, target } = await fixture()
  try {
    const att = join(source, 'data/eduwork-electron/dsh/attachments/v1')
    const obj = join(att, 'file-objects/aa/hash'), alias = join(att, 'files/demo.bin')
    await mkdir(dirname(obj), { recursive: true }); await mkdir(dirname(alias), { recursive: true })
    await writeFile(obj, Buffer.alloc(64 * 1024, 7))
    await link(obj, alias)
    await run({ sourceRoot: source, targetRoot: target })
    const dstAtt = join(target, 'data/eduwork-electron/dsh/attachments/v1')
    assert.equal((await stat(join(dstAtt, 'file-objects/aa/hash'), { bigint: true })).ino,
      (await stat(join(dstAtt, 'files/demo.bin'), { bigint: true })).ino)
  } finally { await rm(base, { recursive: true, force: true }) }
})
