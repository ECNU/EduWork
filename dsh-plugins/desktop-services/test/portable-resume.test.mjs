import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { migrationNotice } from '../../../dsh-electron/src/migration-notice.mjs'
import { startNativeBridge } from '../../../dsh-electron/src/native-vault.mjs'
import { notificationDefaults } from '../lib/attention.js'

const runtime = process.env.EDUWORK_TEST_RUNTIME
async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'eduwork-resume-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceRoot = join(root, 'portable'), dataDir = join(root, 'installed')
  const from = join(sourceRoot, '项目'), to = join(dataDir, 'workspaces', '项目')
  for (const path of [from, to]) await mkdir(join(path, 'sub'), { recursive: true })
  const bridge = await startNativeBridge({ vault: { flush: async () => {} },
    migrationNotice: migrationNotice({ dataLayout: 'installed', distribution: 'eduwork', programDir: join(root, 'program'), dataDir }) })
  t.after(() => bridge.close())

  const manifest = join(runtime, 'package.json'), require = createRequire(manifest)
  const { Context, Service } = require('@deepseek-ai/cordis')
  const hook = registerHooks({ resolve(name, context, next) {
    return next(name, name.startsWith('@deepseek-ai/') ? { ...context, parentURL: pathToFileURL(manifest).href } : context)
  } })
  t.after(() => hook.deregister())
  const { default: Desktop } = await import('../lib/index.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const config = { 'session-persistence-jsonl': { root: join(root, 'sessions') }, 'fs-local': { cwd: root } }
  for (const name of ['session-persistence-jsonl', 'llm', 'session-store', 'session-data-persisted', 'session-projection',
    'system-prompt', 'fs-local', 'working-directory', 'tools', 'agent', 'agent-loop']) {
    const plugin = require('@deepseek-ai/dsh-' + name)
    await ctx.plugin(plugin.default ?? plugin, config[name] ?? {})
  }
  new Service(ctx, 'desktopBoundary').ready = Promise.resolve(bridge.bootstrap)
  new Service(ctx, 'settings').configure = () => () => {}
  await ctx.plugin(Desktop, notificationDefaults)
  assert.ok(ctx.desktopServices)
  const agentOptions = { provider: 'offline', model: 'offline' }
  const resume = () => ctx.agents.resume({ resumeSessionId: 'sid', agentOptions })
  // The importer changes the header but keeps earlier directory events intact.
  const handle = await ctx.agents.create({ sessionId: 'sid', meta: { cwd: to }, agentOptions })
  const wd = ctx.workingDirectory
  const finish = async (extra = {}) => {
    await handle.dispose()
    await writeFile(join(dataDir, '.eduwork-migration.json'), JSON.stringify({
      schemaVersion: 2, state: 'imported', distribution: 'eduwork', sourceRoot, sourceVersion: '0.5.0',
      createdAt: new Date().toISOString(), workspacesMoved: [{ id: 'project', from, to }], workspacesMissing: [], ...extra,
    }))
  }
  return { wd, agent: handle.agent, from, to, sourceRoot, root, dataDir, finish, resume, ctx, require }
}

for (const child of [false, true]) {
  test(child ? 'resume keeps the migrated subdirectory with the portable copy offline'
    : 'resume uses the installed project even when the original is still accessible', { skip: !runtime }, async t => {
    const { wd, agent, from, to, sourceRoot, root, finish, resume } = await fixture(t)
    await wd.set(agent, join(from, 'sub'))
    if (!child) await wd.set(agent, from)
    await finish()
    if (child) await rename(sourceRoot, join(root, 'offline'))
    const handle = await resume()
    try { assert.equal(await wd.ensure(handle.agent), child ? join(to, 'sub') : to) }
    finally { await handle.dispose() }
  })
}

test('resume handles an old receipt whose matching move is outside the notice preview', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume, dataDir, ctx } = await fixture(t)
  await wd.set(agent, from)
  const workspacesFile = '.eduwork-migration-workspaces.json'
  const moves = Array.from({ length: 100 }, (_, i) => ({ id: String(i), from: from + i, to: to + i }))
  moves.push({ id: 'project', from: from + '-alias', originalRoot: from, to })
  await writeFile(join(dataDir, workspacesFile), JSON.stringify({ schemaVersion: 1, workspacesMoved: moves, workspacesMissing: [] }))
  await finish({ workspacesFile, workspacesMovedCount: moves.length, workspacesMissingCount: 0, workspacesMoved: [] })
  assert.equal((await ctx.desktopServices.migrationNotice('dismiss-migration-notice')).workspacesMoved.length, 100)
  await assert.rejects(ctx.desktopServices.migrationNotice('migration-workspaces'), /Unsupported/)
  const next = await resume()
  assert.equal(wd.get(next.agent.session), to)
  await next.dispose()
})

test('an invalid receipt cannot redirect an external working directory', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume, root } = await fixture(t)
  const external = join(root, 'external')
  await rename(from, external)
  await wd.set(agent, external)
  await finish({ workspacesMoved: [{ id: 'project', from: external, to }] })
  const next = await resume()
  try { assert.equal(wd.get(next.agent.session), external) }
  finally { await next.dispose() }
})

test('resume honors an explicit return to the old directory after import', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume } = await fixture(t)
  await wd.set(agent, from)
  await finish()
  const first = await resume()
  assert.equal(wd.get(first.agent.session), to)
  await wd.set(first.agent, join(from, 'sub'))
  await first.dispose()
  const next = await resume()
  assert.equal(await wd.ensure(next.agent), join(from, 'sub'))
  await next.dispose()
})

test('a removed subdirectory falls back to the migrated root, never the surviving portable copy', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume } = await fixture(t)
  await wd.set(agent, join(from, 'sub'))
  await finish()
  await rename(join(to, 'sub'), join(to, 'renamed'))
  const next = await resume()
  assert.equal(wd.get(next.agent.session), to)
  await next.dispose()
})

test('a missing child cannot fall back through a replacement link at the project root', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume, root } = await fixture(t)
  await wd.set(agent, join(from, 'sub'))
  await finish()
  await rename(to, join(root, 'moved'))
  const other = join(root, 'other')
  await mkdir(other)
  await symlink(other, to, 'junction')
  await assert.rejects(resume(), /链接/)
})

test('0.4 keeps the selected remote host and its own directory under a remote-only policy', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume, ctx, require } = await fixture(t)
  if (!wd.setHost) return t.skip('DSH 0.3 has no session host selection')
  await ctx.plugin(require('@deepseek-ai/dsh-exec-host').default, {})
  await ctx.plugin(require('@deepseek-ai/dsh-exec-host-policy'), { style: 'switch' })
  const remote = { kind: 'exec-host', id: 'test-host', cwd: '/remote/project' }
  await wd.set(agent, join(from, 'sub'))
  ctx.execHostPolicy.setAllowedHosts(agent.session, [remote])
  await ctx.execHostPolicy.setCurrentHost(agent, remote)
  await finish()
  const next = await resume()
  assert.equal(await wd.ensure(next.agent), join(to, 'sub'))
  assert.deepEqual(ctx.execHostPolicy.currentHost(next.agent.session), remote)
  await next.dispose()
})

test('a deleted migrated workspace root does not abort session resume', { skip: !runtime }, async t => {
  const { wd, agent, from, to, finish, resume } = await fixture(t)
  await wd.set(agent, join(from, 'sub'))
  await finish()
  await rm(to, { recursive: true, force: true })
  const next = await resume()
  try { assert.ok(next.agent) }
  finally { await next.dispose() }
})

test('resume remaps a pre-import working directory in a secondary migrated workspace folder', { skip: !runtime }, async t => {
  const { wd, agent, from, to, sourceRoot, root, dataDir, finish, resume } = await fixture(t)
  const from2 = join(sourceRoot, '附加目录'), to2 = join(dataDir, 'workspaces', '附加目录')
  for (const path of [from2, to2]) await mkdir(join(path, 'child'), { recursive: true })
  await wd.set(agent, join(from2, 'child'))
  await finish({ workspacesMoved: [{ id: 'project', from, to }, { id: 'project', from: from2, to: to2 }] })
  await rename(sourceRoot, join(root, 'offline'))
  const next = await resume()
  try { assert.equal(await wd.ensure(next.agent), join(to2, 'child')) }
  finally { await next.dispose() }
})
