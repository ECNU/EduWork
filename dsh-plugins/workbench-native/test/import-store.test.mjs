import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { pathToFileURL } from 'node:url'
import { DataImporter, openImportStore } from '../lib/data-import.js'

const runtime = process.env.EDUWORK_TEST_RUNTIME
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-import-backend-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const parentURL = pathToFileURL(join(runtime, 'package.json')).href
  const hook = registerHooks({ resolve(name, context, next) {
    return next(name, name.startsWith('@deepseek-ai/') ? { ...context, parentURL } : context)
  } })
  t.after(() => hook.deregister())
  return root
}

test('the actual import store opens the selected official JSONL backend', { skip: !runtime }, async t => {
  const store = await openImportStore(await fixture(t))
  try { assert.equal(typeof store.persistence?.open, 'function') }
  finally { await store.close() }
})

async function withRegistry(t, run) {
  const root = await fixture(t), home = join(root, 'new'), source = join(root, 'old')
  const legacy = join(source, 'data/dsh'), shared = join(root, 'shared')
  const { Context } = await import('@deepseek-ai/cordis')
  const { DomainFacility } = await import('@deepseek-ai/dsh-storage-domain')
  const { JsonStorageBackend } = await import('@deepseek-ai/dsh-storage-json')
  const ctx = new Context()
  const store = await openImportStore(join(legacy, 'sessions'))
  try {
    await mkdir(shared); await mkdir(home); await mkdir(join(legacy, 'storages'), { recursive: true })
    await ctx.plugin((await import('@deepseek-ai/dsh-storage')).default)
    ctx.storage.backend.register('json', new JsonStorageBackend(join(home, 'storages')))
    const domain = new DomainFacility(ctx, { backend: 'json', routes: {} })
    ctx.storage.mount('domain', domain); ctx.provide('storageDomain', domain)
    await ctx.plugin(await import('@deepseek-ai/dsh-session-persistence-jsonl'), { root: join(home, 'sessions'), compression: 'zstd' })
    await ctx.plugin((await import('@deepseek-ai/dsh-workspace')).default)
    const registry = ctx.workspaceRegistry, persistence = ctx.sessionPersistence
    await run({ ctx, home, source, legacy, shared, store, registry, persistence })
  } finally { await store.close(); await ctx.fiber.dispose() }
}

for (const location of ['external', 'inside-program']) test(`missing ${location} workspace preserves and registers the conversation in a new empty directory`, { skip: !runtime }, async t => {
  await withRegistry(t, async ({ home, source, store, registry, persistence }) => {
    const missing = join(location === 'external' ? dirname(source) : source, 'not-on-this-machine', 'project')
    const id = 'cross-machine-fixture'
    const { sessionFormatCatalog } = await import('@deepseek-ai/dsh-session-format-catalog')
    await writeSession(store.persistence, missing, id, { version: sessionFormatCatalog.currentVersion, delegationDepth: 0, agentPreset: 'standard' }, 'Retained history')
    const importer = new DataImporter({ home, persistence, registry })
    try {
      importer.preview(source); await importer.running
      assert.equal(importer.status().total, 1)
      importer.start(importer.status().id); await importer.running
      assert.equal(importer.status().imported, 1, JSON.stringify(importer.status()))
      assert.ok(importer.status().warnings.some(w => w.includes('原工作区不在此机器上')))
      const log = await persistence.open(id, 'read')
      try {
        const { cwd } = log.header
        assert.notEqual(cwd, missing)
        assert.equal((await fs.stat(cwd)).isDirectory(), true)
        assert.deepEqual(await fs.readdir(cwd), [])
        assert.equal((await log.read()).events[0].data.title, 'Retained history')
        const projects = registry.list()
        assert.equal(projects.length, 1)
        const [project] = projects
        assert.deepEqual(project.sessionIds, [id])
        assert.equal(registry.environments ? registry.environments.get(project.defaultEnvironmentId).resources[0].path : project.path, cwd)
      } finally { await log.close() }
    } finally { await importer.close() }
  })
})

test('import keeps distinct workspace environments even with identical titles and main directories', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ home, source, legacy, shared, store, registry, persistence }) => {
    const existing = await registry.create(shared, 'project')
    const tables = { workspaces: {}, environments: {} }, now = new Date().toISOString()
    for (const id of ['a', 'b']) {
      const extra = join(source, id)
      await mkdir(extra); await writeFile(join(extra, 'marker'), id)
      tables.workspaces[id] = { title: 'project', defaultEnvironmentId: id, sessionIds: [id], createdAt: now, updatedAt: now }
      tables.environments[id] = { resources: [shared, extra].map(path => ({ kind: 'dir', path })), createdAt: now, updatedAt: now }
      const log = await store.persistence.create({ id, version: 4, isSeeded: false, cwd: shared, createdAt: Date.now() })
      try {
        await log.append([{ type: 'environment/change', seq: 0, time: Date.now(), data: { id } }])
        await log.flush()
      } finally { await log.close() }
    }
    const file = join(legacy, 'storages/workspace.json')
    const snapshot = JSON.stringify({ unit: { name: 'workspace', version: 3 }, tables })
    await writeFile(file, snapshot)
    const importer = new DataImporter({ home, persistence, registry })
    try {
      for (const pass of [1, 2]) {
        importer.preview(source); await importer.running
        if (!registry.environments) {
          assert.match(importer.status().message, /支持多目录工作区/)
          assert.equal(await persistence.stat('a'), undefined)
          return
        }
        importer.start(importer.status().id); await importer.running
        assert.deepEqual(importer.status().warnings, [])
        assert.equal(importer.status().imported, pass === 1 ? 2 : 0)
        assert.equal(importer.status().skipped, pass === 1 ? 0 : 2)
      }
    } finally { await importer.close() }
    assert.equal(await readFile(file, 'utf8'), snapshot)
    assert.equal(registry.list().length, 3)
    assert.deepEqual(existing.sessionIds, [])
    for (const id of ['a', 'b']) {
      const project = registry.resolveBySession(id)
      assert.deepEqual(project.sessionIds, [id])
      const env = registry.environments.get(project.defaultEnvironmentId)
      assert.equal(env.resources[0].path, shared)
      assert.equal(await readFile(join(env.resources[1].path, 'marker'), 'utf8'), id)
      const log = await persistence.open(id, 'read')
      try { assert.equal((await log.read()).events[0].data.id, env.id) }
      finally { await log.close() }
    }
  })
})

async function writeSession(persistence, cwd, id, data = {}, title = id) {
  const log = await persistence.create({ id, version: 4, createdAt: 100, isSeeded: false, cwd, ...data })
  try {
    await log.append([{ type: 'session/title', seq: 0, time: 100, data: { title, messageSeqs: [], source: { kind: 'user' } } }])
    await log.flush()
  } finally { await log.close() }
}

test('deleting a local parent never deletes the imported branch with a conflicting parent id', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ home, source, store, shared, registry, persistence }) => {
    await writeSession(persistence, shared, 'parent', {}, 'Local')
    await writeSession(store.persistence, shared, 'parent', {}, 'Imported')
    // A child may sort ahead of its parent in the source tree.
    await writeSession(store.persistence, shared, 'aside', { parentSession: 'parent', origin: 'side' })
    await writeSession(store.persistence, shared, 'nested', { parentSession: 'aside', origin: 'subagent' })
    await writeSession(store.persistence, shared, 'fork', { parentSession: 'parent' })
    await writeSession(store.persistence, shared, 'rewind', { parentSession: 'parent', origin: 'rewind' })
    const importer = new DataImporter({ home, persistence, registry })
    try {
      importer.preview(source); await importer.running
      importer.start(importer.status().id); await importer.running
      assert.equal(importer.status().imported, 5, JSON.stringify(importer.status()))
    } finally { await importer.close() }
    const rows = (await persistence.list()).map(row => row.header)
    const copy = rows.find(h => h.id.startsWith('session-import-')).id
    if (registry.deleteSession) assert.deepEqual(await registry.deleteSession('parent'), ['parent'])
    for (const id of ['aside', 'fork', 'rewind']) assert.equal((await persistence.stat(id)).header.parentSession, copy)
    if (registry.deleteSession) {
      assert.deepEqual(new Set(await registry.deleteSession(copy)), new Set([copy, 'aside', 'nested']))
      for (const id of ['fork', 'rewind']) assert.ok(await persistence.stat(id))
    }
  })
})

test('reimport avoids missing logs still owned, pinned or archived in the registry', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ home, source, store, shared, registry, persistence }) => {
    if (!registry.deleteSession) return t.skip('permanent deletion requires DSH 0.4')
    // Stop between the two durable steps of deleteSession, before registry cleanup.
    const removeLog = async id => {
      const reservation = await persistence.reserveDeletion(id)
      try { await reservation.delete() } finally { await reservation.release() }
    }
    const old = await registry.create(home)
    const reserved = ['parent', 'pinned', 'archived']
    for (const id of reserved) {
      await writeSession(persistence, home, id)
      if (id === 'parent') await old.attachSession(id)
      if (id === 'pinned') await registry.pinSession(id)
      if (id === 'archived') await registry.archiveSession(id)
      await removeLog(id)
    }
    await writeSession(store.persistence, shared, 'aside', { parentSession: 'parent', origin: 'side' })
    const importer = new DataImporter({ home, persistence, registry })
    const importAll = async () => {
      importer.preview(source); await importer.running
      importer.start(importer.status().id); await importer.running
      return importer.status()
    }
    const run = async (imported, conflicts) => {
      const job = await importAll()
      assert.deepEqual(job.warnings, [])
      assert.deepEqual([job.imported, job.conflicts, job.skipped], [imported, conflicts, 4 - imported])
      for (const id of reserved) assert.equal(await persistence.stat(id), undefined)
      assert.equal(registry.resolveBySession('parent'), old)
      assert.deepEqual(registry.archivedSessionIds, ['archived'])
      const rows = (await persistence.list()).map(row => row.header)
      const pairs = rows.filter(h => rows.some(p => p.id === h.parentSession))
      assert.equal(pairs.length, 1)
      const [{ id, parentSession }] = pairs
      const project = registry.resolveBySession(id)
      assert.ok(project && project !== old)
      assert.equal(registry.resolveBySession(parentSession), project)
      return parentSession
    }
    try {
      assert.equal((await importAll()).failed, 1)
      assert.equal(await persistence.stat('aside'), undefined)
      for (const id of reserved) await writeSession(store.persistence, shared, id)
      const parent = await run(4, 3)
      assert.equal(await run(0, 0), parent)
      await registry.pinSession(parent)
      await removeLog(parent)
      const replacement = await run(2, 2)
      assert.notEqual(replacement, parent)
      assert.equal(await persistence.stat(parent), undefined)
      assert.equal(await run(0, 0), replacement)
      assert.deepEqual(new Set(registry.pinnedSessionIds), new Set(['pinned', parent]))
    } finally { await importer.close() }
  })
})

test('a partial permanent deletion reports only survivors and can be retried from the root', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ ctx, registry, persistence, shared }) => {
    if (!registry.deleteSession) return t.skip('permanent deletion requires DSH 0.4')
    await writeSession(persistence, shared, 'parent')
    await writeSession(persistence, shared, 'aside', { parentSession: 'parent', origin: 'side' })
    await writeSession(persistence, shared, 'nested', { parentSession: 'aside', origin: 'subagent' })
    const gone = []
    ctx.on('workspace/session-deleted', ({ sessionIds }) => { gone.push(...sessionIds) })
    // Fail only the middle directory rename. DSH still locks, deletes and reconciles the real logs.
    const rename = fs.rename
    const busy = t.mock.method(fs, 'rename', async (from, to) => {
      if (basename(from) === 'aside' && to.includes('~deleting-')) throw Object.assign(Error('busy'), { code: 'EBUSY' })
      return rename(from, to)
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(registry.deleteSession('parent'), {
        name: 'WorkspaceSessionDeleteFailedError', remainingSessionIds: ['parent', 'aside'],
      })
    } finally { busy.mock.restore(); syncBuiltinESMExports() }
    assert.deepEqual(gone, ['nested'])
    assert.ok(!await persistence.stat('nested'))
    assert.deepEqual(await registry.deleteSession('parent'), ['parent', 'aside'])
    assert.deepEqual(gone, ['nested', 'parent', 'aside'])
    assert.deepEqual(await persistence.list(), [])
  })
})
