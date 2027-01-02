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
  const aliases = {
    '@chatecnu-work/dsh-skill-control-native/core': new URL('../../skill-control-native/lib/core.js', import.meta.url).href,
    '@chatecnu-work/dsh-skill-settings-native/policy': new URL('../../skill-settings-native/lib/policy.js', import.meta.url).href,
  }
  const hook = registerHooks({ resolve(name, context, next) {
    if (Object.hasOwn(aliases, name)) return next(aliases[name], context)
    return next(name, name.startsWith('@deepseek-ai/') || ['zod', 'yaml'].includes(name) ? { ...context, parentURL } : context)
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

async function runHistory({ home, source, persistence, registry }) {
  const importer = new DataImporter({ home, persistence, registry })
  try {
    importer.preview(source); await importer.running
    importer.start(importer.status().id); await importer.running
    const job = importer.status()
    assert.equal(job.state, 'complete', job.message)
    return job
  } finally { await importer.close() }
}

async function importHistory(f) {
  const job = await runHistory(f)
  assert.deepEqual(job.warnings, [])
  return [job.imported, job.skipped, job.conflicts]
}

async function sourceProject({ legacy, shared, store }, version, sessionIds, global = {}, owner = 'original') {
  const times = { createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }
  const project = { ...times, title: 'same', sessionIds }
  const tables = { workspaces: { [owner]: project } }
  if (version === 2) project.path = shared
  else {
    project.defaultEnvironmentId = 'env'
    tables.environments = { env: { ...times, resources: [{ kind: 'dir', path: shared }] } }
  }
  await writeFile(join(legacy, 'storages/workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version }, tables,
    global: { initialized: true, workspaceIds: [owner], ...global },
  }))
  for (const id of sessionIds) await writeSession(store.persistence, shared, id)
}

test('a v2 project gets a stable owner when multiple projects share its directory', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, shared, home } = f
    if (!registry.environments) return t.skip('shared directories require DSH 0.4')
    const a = await registry.create(shared, 'same'), b = await registry.create(home, 'same')
    await registry.environments.setResources(b.defaultEnvironmentId, [{ kind: 'dir', path: shared }])
    await sourceProject(f, 2, ['first', 'second'])
    assert.deepEqual(await importHistory(f), [2, 0, 0])
    const owner = registry.resolveBySession('first')
    assert.deepEqual([a.sessionIds, b.sessionIds], [[], []])
    assert.deepEqual(owner.sessionIds, ['first', 'second'])
    assert.deepEqual(await importHistory(f), [0, 2, 0])
    assert.equal(registry.resolveBySession('second'), owner)
    assert.equal(registry.list().length, 3)
  })
})

test('archive, pin and display order follow imported ids without changing local sessions', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, shared, persistence } = f
    await writeSession(persistence, shared, 'hidden', {}, 'Local')
    await registry.pinSession('hidden')
    await sourceProject(f, registry.environments ? 3 : 2, ['hidden', 'pin', 'reader'], {
      archivedSessionIds: ['hidden'], pinnedSessionIds: ['reader', 'pin'],
    })
    for (const counts of [[3, 0, 1], [0, 3, 0]]) {
      assert.deepEqual(await importHistory(f), counts)
      const [hidden] = registry.archivedSessionIds
      assert.match(hidden, /^session-import-/)
      assert.deepEqual(registry.pinnedSessionIds, ['reader', 'pin', 'hidden'])
      assert.deepEqual(registry.list().find(p => p.sessionIds.includes('reader')).sessionIds, [hidden, 'pin', 'reader'])
    }
    // A repeat import must not undo later user choices.
    await registry.unarchiveSession(registry.archivedSessionIds[0])
    await registry.unpinSession('pin')
    assert.deepEqual(await importHistory(f), [0, 3, 0])
    assert.deepEqual(registry.archivedSessionIds, [])
    assert.deepEqual(registry.pinnedSessionIds, ['reader', 'hidden'])
  })
})

for (const action of ['remove', 'detach', 'move']) test(`reimport respects a user's ${action} operation and local archive and pin choices`, { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, home } = f
    if (action === 'move' && !registry.environments) return t.skip('cross-directory moves require DSH 0.4')
    await sourceProject(f, 2, ['hidden', 'pin'], { archivedSessionIds: ['hidden'], pinnedSessionIds: ['pin'] })
    assert.deepEqual(await importHistory(f), [2, 0, 0])
    const [project] = registry.list()
    await registry.unarchiveSession('hidden')
    await registry.unpinSession('pin')
    if (action === 'remove') await registry.delete(project.id)
    else for (const id of ['hidden', 'pin']) await project.detachSession(id)
    const moved = action === 'move' && await registry.create(home)
    if (moved) for (const id of ['hidden', 'pin']) await moved.attachSession(id)

    assert.deepEqual(await importHistory(f), moved ? [2, 0, 2] : [0, 2, 0])
    assert.deepEqual(await importHistory(f), [0, 2, 0])
    assert.equal(registry.list().length, moved ? 2 : action === 'remove' ? 0 : 1)
    for (const id of ['hidden', 'pin']) {
      assert.deepEqual(registry.list().filter(p => p.sessionIds.includes(id)).map(p => p.id), moved ? [moved.id] : [])
      assert.ok(await f.persistence.stat(id))
    }
    const copies = moved ? project.sessionIds : []
    if (moved) assert.equal(copies.length, 2)
    assert.deepEqual(registry.archivedSessionIds, copies.slice(0, 1))
    assert.deepEqual(registry.pinnedSessionIds, copies.slice(1))
  })
})

test('reimport finishes an interrupted registration once, without exposing archived history', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, ctx } = f
    await sourceProject(f, 2, ['hidden'], { archivedSessionIds: ['hidden'] })
    const release = ctx.on('workspace/session-activity', () => [{ kind: 'busy' }])
    const job = await runHistory(f)
    release()
    assert.equal(job.imported, 1)
    assert.match(job.warnings[0], /登记未完成/)
    assert.ok(await f.persistence.stat('hidden'))
    assert.ok(!registry.list().some(p => p.sessionIds.includes('hidden')))
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    const [project] = registry.list()
    assert.deepEqual(project.sessionIds, ['hidden'])
    assert.deepEqual(registry.archivedSessionIds, ['hidden'])
    await registry.unarchiveSession('hidden')
    await project.detachSession('hidden')
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.deepEqual(project.sessionIds, [])
    assert.deepEqual(registry.archivedSessionIds, [])
  })
})

test('reimport retries an interrupted pin after attachment, but never a later unpin', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    await sourceProject(f, 2, ['pin'], { pinnedSessionIds: ['pin'] })
    const rename = fs.rename
    const busy = t.mock.method(fs, 'rename', async (from, to) => {
      if (basename(to) === 'workspace.json' && JSON.parse(await readFile(from, 'utf8')).global?.pinnedSessionIds?.includes('pin'))
        throw Object.assign(Error('busy'), { code: 'EBUSY' })
      return rename(from, to)
    })
    syncBuiltinESMExports()
    try { assert.match((await runHistory(f)).warnings[0], /未能置顶/) }
    finally { busy.mock.restore(); syncBuiltinESMExports() }
    assert.deepEqual(f.registry.list()[0].sessionIds, ['pin'])
    assert.deepEqual(f.registry.pinnedSessionIds, [])
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.deepEqual(f.registry.pinnedSessionIds, ['pin'])
    await f.registry.unpinSession('pin')
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.deepEqual(f.registry.pinnedSessionIds, [])
  })
})

test('identical logs owned by different projects remain independent across imports', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, shared, persistence } = f
    if (!registry.environments) return t.skip('shared directories require DSH 0.4')
    const local = await registry.create(shared, 'same')
    await writeSession(persistence, shared, 'same')
    await local.attachSession('same')
    await sourceProject(f, 3, ['same'])
    assert.deepEqual(await importHistory(f), [1, 0, 1])
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.deepEqual(local.sessionIds, ['same'])
    const [copy] = registry.list().find(p => p !== local).sessionIds
    assert.match(copy, /^session-import-/)
    assert.equal(registry.list().length, 2)
  })
})

test('reimport repairs a missing legacy attachment without rewriting the log', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const source = process.platform === 'win32' ? f.source.toLowerCase() : f.source
    const path = join(source, 'data/dsh/attachments/missing.txt')
    await writeSession(f.store.persistence, f.shared, 'text', {}, path)
    assert.deepEqual(await importHistory({ ...f, source }), [1, 0, 0])
    const log = await f.persistence.open('text', 'read')
    let target
    try { target = (await log.read()).events[0].data.title } finally { await log.close() }
    assert.equal(dirname(dirname(target)), join(await fs.realpath(f.home), 'attachments', 'imports'))
    assert.equal(basename(target), 'missing.txt')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'repaired')
    await writeFile(join(dirname(path), 'unrelated'), 'not requested')
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.equal(await readFile(target, 'utf8'), 'repaired')
    assert.deepEqual(await fs.readdir(dirname(target)), ['missing.txt'])
    await writeFile(target, 'local')
    assert.deepEqual(await importHistory(f), [0, 1, 0])
    assert.equal(await readFile(target, 'utf8'), 'local')
  })
})

test('import preserves DSH attachment references, file aliases and legacy paths after removing the source', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ ctx, home, source, legacy, shared, store, persistence }) => {
    const { LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local')
    const { Context } = await import('@deepseek-ai/cordis')
    const old = new Context()
    t.after(() => old.fiber.dispose())
    const src = new LocalAttachmentStore(old, { dshHome: legacy })
    const dst = new LocalAttachmentStore(ctx, { dshHome: home })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPRmAKABf2A/38FIMyAAAAAElFTkSuQmCC', 'base64')
    const image = await src.saveImage({ data: png, mediaType: 'image/png' })
    const data = Buffer.from('shared bytes')
    const file = await src.saveFile({ data, name: '音频.wav' })
    const existing = await dst.saveFile({ data, name: 'local.wav' })
    // The selected path can differ from realpath (Windows short names, macOS /var).
    const selected = process.platform === 'win32' ? source.toLowerCase() : source
    const path = join(selected, 'data/dsh/attachments/old.txt')
    await writeFile(path, 'old')
    const content = [{ type: 'image', attachment: image }, { type: 'file', attachment: file }, { type: 'text', text: path }]
    const log = await store.persistence.create({ id: 'media', version: 4, createdAt: 100, isSeeded: false, cwd: shared })
    try {
      await log.append([{ type: 'user/message', seq: 0, time: 100, surfaceOp: 'append',
        data: { role: 'user', id: 'history', source: { kind: 'user' }, content } }])
      await log.flush()
    } finally { await log.close() }
    const importer = new DataImporter({ home, persistence })
    t.after(() => importer.close())
    const run = async () => {
      importer.preview(selected); await importer.running
      importer.start(importer.status().id); await importer.running
      return importer.status()
    }
    // An untrusted directory must not redirect a write into another profile.
    const outside = join(shared, 'outside')
    await mkdir(outside)
    const images = join(dst.root, 'objects')
    await fs.symlink(outside, images, 'junction')
    assert.equal((await run()).failed, 1)
    assert.deepEqual(await fs.readdir(outside), [])
    assert.equal(await persistence.stat('media'), undefined)
    await fs.unlink(images)
    const target = dst.imageHostPath(image)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, 'conflict')
    assert.equal((await run()).failed, 1)
    assert.equal(await readFile(target, 'utf8'), 'conflict')
    await fs.unlink(target)
    assert.equal((await run()).imported, 1)
    assert.deepEqual(Buffer.from((await dst.readImage(image)).data), png)
    const copies = await fs.readdir(join(home, 'attachments', 'imports'), { recursive: true })
    assert.ok(!copies.some(path => basename(path) === 'v1'))
    // Simulate a pre-fix receipt with the image missing from the live store.
    await fs.rename(images, join(home, 'old-images'))
    assert.equal((await run()).skipped, 1)
    await fs.rename(src.root, src.root + '-offline')
    const repeat = await run()
    assert.deepEqual([repeat.imported, repeat.skipped, repeat.files], [0, 1, 0])
    await fs.rename(source, source + '-offline')
    const saved = await persistence.open('media', 'read')
    try {
      const [picture, audio, legacyPath] = (await saved.read()).events[0].data.content
      assert.deepEqual([picture, audio], content.slice(0, 2))
      assert.deepEqual(Buffer.from((await dst.readImage(picture.attachment)).data), png)
      assert.deepEqual(Buffer.concat(await Array.fromAsync(dst.readFileStream(audio.attachment))), data)
      assert.equal((await fs.stat(dst.fileHostPath(file))).ino, (await fs.stat(dst.fileHostPath(existing))).ino)
      assert.equal(await readFile(legacyPath.text, 'utf8'), 'old')
    } finally { await saved.close() }
  })
})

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

for (const { label, same, equal, reverse, readers } of [
  { label: 'skips a retained snapshot of the same workspace', same: true },
  { label: 'keeps a prefix log archived in another workspace' },
  { label: 'keeps identical logs independent across workspaces', equal: true },
  { label: 'preserves the newer archive when the older project is active', reverse: true },
  { label: 'attaches each copy alongside its own workspace sessions', readers: true },
]) test(`dual-home import ${label}`, { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, source, shared, persistence } = f
    if (!registry.environments) return t.skip('multi-directory workspaces require DSH 0.4')
    const electron = join(source, 'data/eduwork-electron/dsh')
    const wails = join(source, 'data/eduwork-wails/dsh')
    await mkdir(join(electron, 'storages'), { recursive: true })
    await mkdir(join(wails, 'storages'), { recursive: true })
    const eStore = await openImportStore(join(electron, 'sessions'))
    const wStore = await openImportStore(join(wails, 'sessions'))
    try {
      await sourceProject({ legacy: electron, shared, store: eStore }, 3, readers ? ['snap', 'a'] : ['snap'],
        { archivedSessionIds: reverse ? ['snap'] : [] })
      if (!equal) {
        const log = await eStore.persistence.open('snap', 'append')
        try { await log.append([{ type: 'session/title', seq: 1, time: 200, data: { title: 'newer', messageSeqs: [], source: { kind: 'user' } } }]); await log.flush() }
        finally { await log.close() }
      }
      await sourceProject({ legacy: wails, shared, store: wStore }, 2, readers ? ['snap', 'b'] : ['snap'],
        { archivedSessionIds: reverse ? [] : ['snap'] }, same ? 'original' : 'other')
      const total = readers ? 4 : 2
      assert.deepEqual(await importHistory(f), same ? [1, 1, 0] : [total, 0, 1])
      const first = registry.resolveBySession('snap')
      const second = registry.list().find(p => p !== first)
      const copy = second?.sessionIds[0]
      if (!same) assert.match(copy, /^session-import-/)
      const check = async () => {
        assert.equal(registry.list().length, same ? 1 : 2)
        assert.deepEqual(first.sessionIds, readers ? ['snap', 'a'] : ['snap'])
        if (!same) assert.deepEqual(second.sessionIds, readers ? [copy, 'b'] : [copy])
        const expected = [...first.sessionIds, ...(second?.sessionIds ?? [])]
        assert.deepEqual((await persistence.list()).map(r => r.header.id).sort(), expected.sort())
        assert.deepEqual(registry.archivedSessionIds, same ? [] : [reverse ? 'snap' : copy])
      }
      await check()
      assert.deepEqual(await importHistory(f), [0, total, 0])
      await check()
    } finally { await eStore.close(); await wStore.close() }
  })
})

test('reimporting an already-imported child whose parent is missing from source skips cleanly', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { shared, store, legacy } = f
    await writeSession(store.persistence, shared, 'parent')
    await writeSession(store.persistence, shared, 'child', { parentSession: 'parent', origin: 'side' })
    assert.deepEqual(await importHistory(f), [2, 0, 0])
    const sessions = await fs.readdir(join(legacy, 'sessions'), { recursive: true })
    for (const rel of sessions) if (basename(rel) === 'parent') await rm(join(legacy, 'sessions', rel), { recursive: true, force: true })
    const job = await runHistory(f)
    assert.equal(job.failed, 0, JSON.stringify(job))
    assert.equal(job.skipped, 1)
    assert.deepEqual(job.warnings, [])
  })
})

test('attachments/v1 store is never copied raw into legacy imports when sessions have no structured media blocks', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { legacy, shared, store, home } = f
    await mkdir(join(legacy, 'attachments/v1/objects/aa'), { recursive: true })
    await writeFile(join(legacy, 'attachments/v1/objects/aa/blob'), 'raw-v1')
    await writeSession(store.persistence, shared, 'plain-text')
    assert.deepEqual(await importHistory(f), [1, 0, 0])
    const importsRoot = join(home, 'attachments', 'imports')
    const copied = await fs.readdir(importsRoot, { recursive: true }).catch(() => [])
    assert.ok(!copied.some(rel => basename(rel) === 'v1' || rel.includes('blob')), JSON.stringify(copied))
  })
})

test('projectFor does not attach imported sessions to an unrelated local workspace sharing the same id', { skip: !runtime }, async t => {
  await withRegistry(t, async f => {
    const { registry, home, shared, legacy, store, persistence } = f
    if (!registry.environments) return t.skip('multi-directory workspaces require DSH 0.4')
    const unrelated = join(dirname(home), 'other-dir')
    await mkdir(unrelated, { recursive: true })
    const existing = await registry.create(unrelated, 'Local')
    const times = { createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }
    await writeFile(join(legacy, 'storages/workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      tables: {
        workspaces: { [existing.id]: { ...times, title: 'Imported', defaultEnvironmentId: 'env', sessionIds: ['s1'] } },
        environments: { env: { ...times, resources: [{ kind: 'dir', path: shared }] } },
      },
      global: { initialized: true, workspaceIds: [existing.id] },
    }))
    await writeSession(store.persistence, shared, 's1')
    assert.deepEqual(await importHistory({ home, source: f.source, persistence, registry }), [1, 0, 0])
    assert.deepEqual(existing.sessionIds, [])
    const owner = registry.resolveBySession('s1')
    assert.notEqual(owner.id, existing.id)
    assert.equal(registry.environments.get(owner.defaultEnvironmentId).resources[0].path, shared)
  })
})

test('Workbench.importer picks up workspaceRegistry mounted after an initial status check', { skip: !runtime }, async t => {
  await withRegistry(t, async ({ ctx, home, persistence, registry }) => {
    const { default: Workbench } = await import('../lib/index.js')
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      let mounted = undefined
      const fakeCtx = {
        sessionPersistence: persistence,
        get: name => name === 'workspaceRegistry' ? mounted : undefined,
        effect: () => {},
      }
      const wb = Object.create(Workbench.prototype)
      wb.ctx = fakeCtx
      assert.equal(wb.importer().status().state, 'idle')
      mounted = registry
      assert.equal(wb.importer().registry, registry)
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
