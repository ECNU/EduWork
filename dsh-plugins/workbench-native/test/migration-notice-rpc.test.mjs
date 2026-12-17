import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const runtime = process.env.EDUWORK_TEST_RUNTIME
const endpoint = 'workbench/migrationNotice'
const status = { available: true, dismissed: false, showOnStartup: true, createdAt: '2026-12-05T00:00:00.000Z',
  sourceVersion: '0.4.15', programDir: '/program', dataDir: '/data', legacyDir: '/legacy', legacyExists: true,
  workspacesMoved: [], workspacesMissing: [{ id: 'sample', path: '/legacy/workspaces/sample' }],
  workspacesMovedTotal: 0, workspacesMissingTotal: 4200,
  workspacesDetailFile: '/data/.eduwork-migration-workspaces.json', workspacesDetailUnavailable: false }

test('the real Typert gateway and result codec round-trip migration notice requests', { skip: !runtime }, async t => {
  const manifest = join(runtime, 'package.json')
  const require = createRequire(manifest)
  const load = name => import(pathToFileURL(require.resolve(name)))
  const [{ Context, Service }, { default: Registry }, { default: Gateway }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-typert-registry'), load('@deepseek-ai/dsh-api-gateway'),
  ])
  const aliases = {
    '@chatecnu-work/dsh-skill-control-native/core': new URL('../../skill-control-native/lib/core.js', import.meta.url).href,
    '@chatecnu-work/dsh-skill-settings-native/policy': new URL('../../skill-settings-native/lib/policy.js', import.meta.url).href,
  }
  const hook = registerHooks({ resolve(name, context, next) {
    if (Object.hasOwn(aliases, name)) return next(aliases[name], context)
    return next(name, name.startsWith('@deepseek-ai/') || ['zod', 'yaml'].includes(name)
      ? { ...context, parentURL: pathToFileURL(manifest).href } : context)
  } })
  t.after(() => hook.deregister())
  const { default: Workbench } = await import('../lib/index.js')
  const { default: host } = await import('../lib/typert.host.js')
  const { default: remote } = await import('../lib/typert.remote-client.js')
  const descriptor = remote.descriptors.find(row => `${row.namespace}/${row.method}` === endpoint)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  new Registry(ctx).register(host)
  new Workbench(ctx)
  const gateway = new Gateway(ctx, {})
  const signal = new AbortController().signal
  const invoke = args => gateway.invokeRpc(endpoint, JSON.parse(JSON.stringify({ args })), signal, { principal: { kind: 'owner' }, signal })
  const result = descriptor.result.create()
  const send = async request => {
    const reply = await invoke({ [descriptor.parameters[0].wire]: request })
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return result.parse(JSON.parse(JSON.stringify(reply.value)))
  }

  const read = { action: 'migration-notice-status' }
  const dismiss = { action: 'dismiss-migration-notice' }
  const open = target => ({ action: 'open-migration-directory', target })
  const unavailable = { available: false, dismissed: false, showOnStartup: false }
  assert.deepEqual(await send(read), unavailable)

  const desktop = new Service(ctx, 'desktopServices')
  for (const dataLayout of ['portable', 'installed']) {
    const location = { ...unavailable, dataLayout, programDir: '/program', dataDir: '/data' }
    desktop.migrationNotice = () => location
    assert.deepEqual(await send(read), location)
    assert.deepEqual(await send(open('data')), location)
    assert.equal(result.safeParse({ ...location, legacyDir: '/untrusted' }).success, false)
  }
  const migrated = { ...status, sameVersion: true, dataLayout: 'installed' }
  desktop.migrationNotice = () => migrated
  assert.deepEqual(await send(read), migrated)
  const preview = { action: 'preview-legacy-cleanup' }
  const confirm = { action: 'confirm-legacy-cleanup' }
  const eligible = { ...migrated, workspacesMissing: [], workspacesMissingTotal: 0, canCleanLegacy: true }
  const count = { files: 10, bytes: 31300000 }
  for (const [request, value] of [
    [read, eligible],
    [preview, { ...eligible, cleanup: count }],
    [confirm, { ...eligible, cleanup: { ...count, cancelled: true } }],
    [confirm, { ...eligible, canCleanLegacy: false, cleanup: { ...count, completed: true } }],
    [confirm, { ...eligible, error: '检查结果已过期' }],
  ]) {
    desktop.migrationNotice = (action, target) => {
      assert.equal(action, request.action)
      assert.equal(target, undefined)
      return value
    }
    assert.deepEqual(await send(request), value)
  }
  for (const invalid of [{ files: -1 }, { bytes: 1.5 }, { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { completed: true, cancelled: true }, { files: '10' }, { path: '/untrusted' }]) {
    assert.equal(result.safeParse({ ...eligible, cleanup: { ...count, ...invalid } }).success, false)
  }
  assert.equal(result.safeParse({ ...unavailable, canCleanLegacy: true }).success, false)
  const desktopResult = remote.descriptors.find(row => row.method === 'desktop').result.create()
  const base = { shell: 'electron', phase: 'ready', message: '' }
  for (const portableMigrationHint of ['check', 'restart', 'offline', 'unavailable']) {
    const value = { ...base, portableMigrationHint }
    assert.deepEqual(desktopResult.parse(value), value)
  }
  assert.equal(desktopResult.safeParse({ ...base, portableMigrationHint: 'install' }).success, false)
  const calls = []
  desktop.migrationNotice = (action, target) => {
    calls.push([action, target])
    return action === dismiss.action ? { ...status, dismissed: true, showOnStartup: false } : status
  }
  assert.deepEqual(await send(read), status)
  assert.deepEqual(await send(dismiss), { ...status, dismissed: true, showOnStartup: false })
  for (const target of ['program', 'data', 'legacy']) assert.deepEqual(await send(open(target)), status)
  assert.deepEqual(calls, [[read.action, undefined], [dismiss.action, undefined],
    ...['program', 'data', 'legacy'].map(target => [open(target).action, target])])

  for (const [args, code] of [
    [{ action: read.action }, 'gateway/arguments-invalid'],
    [{ request: open(undefined) }, 'gateway/input-invalid'],
    [{ request: open('/arbitrary/path') }, 'gateway/input-invalid'],
    [{ request: { ...read, target: 'legacy' } }, 'gateway/input-invalid'],
    [{ request: { ...dismiss, extra: true } }, 'gateway/input-invalid'],
    [{ request: { ...preview, path: '/untrusted' } }, 'gateway/input-invalid'],
    [{ request: { ...confirm, target: 'legacy' } }, 'gateway/input-invalid'],
    [{ request: { ...confirm, confirmed: true } }, 'gateway/input-invalid'],
    [{ request: { action: 'other' } }, 'gateway/input-invalid'],
  ]) {
    const reply = await invoke(args)
    assert.equal(reply.ok, false)
    assert.equal(reply.error.code, code)
  }
  assert.equal(calls.length, 5)
  for (const value of [unavailable, status]) {
    const { showOnStartup, ...withoutStartup } = value
    assert.equal(result.safeParse(withoutStartup).success, false)
    assert.equal(result.safeParse({ ...value, showOnStartup: String(showOnStartup) }).success, false)
    assert.equal(result.safeParse({ ...value, extra: true }).success, false)
  }
  const unreadable = { ...status, workspacesMissing: [], workspacesDetailUnavailable: true }
  desktop.migrationNotice = () => unreadable
  assert.deepEqual(await send(read), unreadable)
  for (const field of ['workspacesMovedTotal', 'workspacesMissingTotal', 'workspacesDetailFile', 'workspacesDetailUnavailable']) {
    const { [field]: value, ...incomplete } = status
    assert.equal(result.safeParse(incomplete).success, false)
    assert.equal(result.safeParse({ ...status, [field]: typeof value === 'string' ? 4200 : String(value) }).success, false)
  }
})
