import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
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

test('import keeps distinct workspace environments even with identical titles and main directories', { skip: !runtime }, async t => {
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
  } finally { await store.close(); await ctx.fiber.dispose() }
})
