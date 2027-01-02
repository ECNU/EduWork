import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Only the argument choice is under test; the provider runtime is not installed here.
const stubs = {
  '@deepseek-ai/dsh-experimental-browser-use-runtime': 'export class SessionResources {}',
  '@deepseek-ai/dsh-mcp-client': 'export const Config = value => value',
  '@deepseek-ai/dsh-scope': 'export const createScope = () => {}',
}
registerHooks({ resolve(specifier, context, next) {
  return stubs[specifier] ? { url: `data:text/javascript,${stubs[specifier]}`, shortCircuit: true } : next(specifier, context)
} })
const { SIDEBAR_BROWSER_ENV, serverLaunch, takeSidebarEndpoint } = await import('../lib/sidebar.js')
const { bindSidebarSettings, desktopWidthSetting, workspaceStorage } = await import('../lib/sidebar-client.js')

const endpoint = 'ws://127.0.0.1:4100/0123456789abcdef0123456789abcdef0123456789abcdef'
const agent = (origin) => ({ session: { id: 'session-0001', header: origin === undefined ? {} : { origin } } })
const browser = { mode: 'launch', headless: true, executablePath: '/synthetic/Electron', toolCallTimeoutMs: 120000 }

test('the desktop endpoint is taken once and leaves the environment', () => {
  const environment = { [SIDEBAR_BROWSER_ENV]: endpoint, PATH: '/bin' }
  assert.equal(takeSidebarEndpoint(environment), endpoint)
  assert.deepEqual(environment, { PATH: '/bin' })
  assert.equal(takeSidebarEndpoint(environment), undefined)
})

test('a conversation\'s own Agent attaches to its Sidebar without exposing the endpoint in arguments', () => {
  const { args, env } = serverLaunch(browser, agent(), endpoint, 'cli.js', { PLAYWRIGHT_MCP_HEADLESS: '1', PATH: '/bin' })
  assert.deepEqual(args, ['cli.js', '--browser', 'chromium', '--snapshot-mode', 'none', '--timeout-settle', '0'])
  assert.deepEqual(env, { PLAYWRIGHT_MCP_HEADLESS: '', PLAYWRIGHT_MCP_CDP_ENDPOINT: `${endpoint}/session-0001` })
})

test('subagents, and every Agent without the desktop app, keep the isolated launched browser', () => {
  const { args, env } = serverLaunch(browser, agent('subagent'), endpoint, 'cli.js', { playwright_mcp_cdp_endpoint: 'ws://elsewhere' })
  const isolated = ['cli.js', '--browser', 'chromium', '--snapshot-mode', 'none', '--timeout-settle', '0', '--isolated', '--headless', '--executable-path', '/synthetic/Electron']
  assert.deepEqual(args, isolated)
  assert.deepEqual(env, { playwright_mcp_cdp_endpoint: '' })
  assert.deepEqual(serverLaunch({ ...browser, headless: false, executablePath: undefined }, agent('subagent'), endpoint, 'cli.js', {}).args,
    ['cli.js', '--browser', 'chromium', '--snapshot-mode', 'none', '--timeout-settle', '0', '--isolated'])
  // Web and CLI have no Sidebar endpoint.
  assert.deepEqual(serverLaunch(browser, agent(), undefined, 'cli.js', {}), { args: isolated, env: {} })
})

test('a background page uses its conversation\'s Sidebar storage once the workspace list arrives', { timeout: 5000 }, async () => {
  const listeners = new Set()
  let snapshot = { phase: 'pending', items: [] }
  const list = { getSnapshot: () => snapshot, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) } }
  const arrive = () => { snapshot = { phase: 'ready', items: [{ path: '/synthetic/project', sessionIds: ['session-0001'] }] }; for (const listener of [...listeners]) listener() }
  const pending = workspaceStorage(list, 'session-0001', new AbortController().signal)
  arrive()
  assert.equal(await pending, 'cwd:/synthetic/project')
  assert.equal(await workspaceStorage(list, 'session-0002', new AbortController().signal), 'session:session-0002')
  assert.equal(listeners.size, 0)
  // An Agent that leaves stops the wait.
  snapshot = { phase: 'pending', items: [] }
  const lifetime = new AbortController()
  const abandoned = workspaceStorage(list, 'session-0001', lifetime.signal)
  lifetime.abort()
  await assert.rejects(abandoned)
  assert.equal(listeners.size, 0)
})

test('same-directory 0.4 projects have stable independent storage for visible and background pages', async () => {
  const a = { workspaceId: 'A', defaultEnvironmentId: 'env-a', path: '/same', sessionIds: ['one', 'two'] }
  const b = { workspaceId: 'B', defaultEnvironmentId: 'env-b', path: '/same', sessionIds: ['three'] }
  const list = { getSnapshot: () => ({ phase: 'ready', items: [a, b] }) }
  const key = id => workspaceStorage(list, id, new AbortController().signal)
  assert.equal(await key('one'), 'workspace:A')
  assert.equal(await key('two'), 'workspace:A')
  assert.equal(await key('three'), 'workspace:B')
  a.path = '/moved'
  assert.equal(await key('one'), 'workspace:A')
  b.sessionIds.push('one')
  assert.equal(await key('one'), 'session:one')
  b.workspaceId = ''
  assert.equal(await key('three'), 'session:three')
  await assert.rejects(workspaceStorage(list, 'one', AbortSignal.abort()), { name: 'AbortError' })
})

test('pages follow the running entry\'s synced width on DSH 0.3, and the composed entry\'s settings on 0.2', () => {
  const observable = read => {
    const listeners = new Set()
    return { getSnapshot: read, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) }, notify: () => { for (const listener of listeners) listener() } }
  }
  let synced = 'desktop', composed = 'sidebar'
  const ref = observable(() => synced)
  const form = observable(() => ({ value: { sidebarWidth: composed } }))
  const running = desktopWidthSetting({ sidebarWidth: ref }, form)
  const legacy = desktopWidthSetting({}, form)
  const seen = []
  running.subscribe(() => seen.push(['0.3', running.getSnapshot()]))
  legacy.subscribe(() => seen.push(['0.2', legacy.getSnapshot()]))
  assert.deepEqual([running.getSnapshot(), legacy.getSnapshot()], [true, false])
  synced = 'sidebar'
  ref.notify()
  composed = 'desktop'
  form.notify()
  assert.deepEqual(seen, [['0.3', false], ['0.2', true]])
})

function widthForms() {
  const listeners = new Set()
  let namespaces = []
  const writes = []
  const forms = {
    describe: () => ({
      getSnapshot: () => ({ view: { namespaces } }),
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      ensure() {},
    }),
    get: id => ({ set: (key, value) => writes.push([id, key, value]) }),
  }
  function show(...ids) {
    namespaces = ids.map(ns => ({ ns, value: { sidebarWidth: 'sidebar' } }))
    for (const listener of listeners) listener()
  }
  return { forms, show, writes, listeners }
}

const browserEntry = patchId => ({
  moduleName: '@eduwork/dsh-browser-upstream', enabled: true, fiberPhase: 'active',
  patchId, entryId: 'include:' + patchId,
})

test('width row follows the active browser patch and writes the same settings namespace', async () => {
  const { forms, show, writes, listeners } = widthForms()
  let active, reads = 0
  const off = bindSidebarSettings(forms, async () => {
    ++reads
    return [{ ...browserEntry('eduwork-browser'), enabled: false }, browserEntry('browser-two')]
  }, form => { active = form; return () => { active = undefined } })
  show('eduwork-browser')
  active.set('sidebarWidth', 'desktop')
  assert.equal(reads, 0)
  show('browser-two', 'unrelated')
  assert.equal(active, undefined)
  await new Promise(resolve => setImmediate(resolve))
  active.set('sidebarWidth', 'sidebar')
  show('unrelated', 'browser-two')
  assert.equal(reads, 1)
  assert.deepEqual(writes, [['eduwork-browser', 'sidebarWidth', 'desktop'], ['browser-two', 'sidebarWidth', 'sidebar']])
  show()
  assert.equal(active, undefined)
  off()
  assert.equal(listeners.size, 0)
})

test('width row ignores unrelated, stale, ambiguous and disposed lookups', async () => {
  const { forms, show } = widthForms()
  const pending = []
  let mounted = 0
  const off = bindSidebarSettings(forms, () => new Promise(resolve => pending.push(resolve)),
    () => { ++mounted; return () => {} })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  show('one')
  await settle()
  show('two')
  await settle()
  pending.shift()([browserEntry('one')])
  pending.shift()([{ ...browserEntry('two'), moduleName: '@example/other' }])
  await settle()
  show('one', 'two')
  await settle()
  pending.shift()([browserEntry('one'), browserEntry('two')])
  await settle()
  show('three')
  await settle()
  off()
  pending.shift()([browserEntry('three')])
  await settle()
  assert.equal(mounted, 0)
})

test('alternate width binding retries an unavailable plugin inventory on settings refresh', async () => {
  const { forms, show, writes } = widthForms()
  let form, reads = 0
  const off = bindSidebarSettings(forms, async () => {
    if (++reads === 1) throw new Error('disconnected')
    return [browserEntry('alternate')]
  }, value => { form = value; return () => { form = undefined } })
  show('alternate')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(form, undefined)
  show('alternate')
  await new Promise(resolve => setImmediate(resolve))
  form.set('sidebarWidth', 'desktop')
  assert.deepEqual(writes, [['alternate', 'sidebarWidth', 'desktop']])
  off()
  assert.equal(form, undefined)
})
