import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// Exercise the assembled Runtime's real MCP client and tool registry. Resolve
// the provider through a temporary module so only its stdio child is replaced.
const runtime = process.env.EDUWORK_TEST_RUNTIME
if (!runtime) throw new Error('Set EDUWORK_TEST_RUNTIME to the assembled DSH Runtime')
const root = await mkdtemp(join(tmpdir(), 'browser-startup-'))
after(() => rm(root, { recursive: true, force: true }))
const provider = '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp'
const fromRuntime = pathToFileURL(join(runtime, 'package.json')).href
const core = new URL('../../tool-browser/lib/core.js', import.meta.url).href
const child = join(root, 'node_modules/@playwright/mcp')
await mkdir(child, { recursive: true })
await writeFile(join(child, 'package.json'), '{"type":"commonjs"}')
await writeFile(join(child, 'cli.js'), `
  const fs = require('node:fs')
  const mode = fs.readFileSync('mode', 'utf8')
  if (mode === 'exit') process.exit(37)
  require('node:readline').createInterface({input: process.stdin}).on('line', line => {
    const {id, method, params} = JSON.parse(line)
    if (method === 'initialize') fs.appendFileSync('initializations', 'x')
    if (id === undefined) return
    const send = payload => console.log(JSON.stringify({jsonrpc:'2.0', id, ...payload}))
    if (method === 'initialize') return send({result: {protocolVersion: params.protocolVersion,
      capabilities: {tools:{}}, serverInfo: {name:'fixture', version:'1.0.0'}}})
    if (method === 'tools/list') {
      if (mode === 'sync') return send({error: {code:-32603, message:'synthetic failure'}})
      return send({result:{tools:[{name:'browser_snapshot', inputSchema:{type:'object'}}]}})
    }
    if (method === 'tools/call' && fs.existsSync('disconnect')) process.exit(38)
    send({result:{content:[{type:'text',text:'snapshot'}]}})
  })
`)
const stub = pathToFileURL(join(root, 'provider.mjs'))
const original = pathToFileURL(createRequire(fromRuntime).resolve(provider)).href
await writeFile(stub, 'export { inject } from ' + JSON.stringify(original))
registerHooks({ resolve(specifier, context, next) {
  if (specifier === provider) return { url: stub.href, shortCircuit: true }
  if (specifier === '@chatecnu-work/dsh-tool-browser/core') return { url: core, shortCircuit: true }
  return specifier.startsWith('@deepseek-ai/') ? next(specifier, { ...context, parentURL: fromRuntime }) : next(specifier, context)
} })
const { Context } = await import('@deepseek-ai/cordis')
const { createScope } = await import('@deepseek-ai/dsh-scope')
const { defineTool } = await import('@deepseek-ai/dsh-tools')
const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')
const browser = await import('../lib/index.js')
const raw = 'mcp__playwright-mcp__browser_snapshot'

test('Playwright startup is optional for chat and retry is session-local', async t => {
  const ctx = new Context()
  const agents = new Map()
  t.after(async () => {
    for (const agent of agents.values()) agent.allow()
    await ctx.fiber.dispose()
  })
  const provide = (name, service) => { ctx.provide(name); ctx.set(name, service) }
  provide('sessionProjections', { register: async () => ({}) })
  for (const name of ['dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-browser-use']) {
    const plugin = await import('@deepseek-ai/' + name)
    await ctx.plugin(plugin.default ?? plugin)
  }
  provide('agents', { list: () => [...agents.values()], get: id => agents.get(id) })
  provide('workingDirectory', { ensure: async (agent, signal) => {
    await agent.gate
    signal.throwIfAborted()
    return agent.cwd
  } })
  provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  ctx.tools.register(defineTool({
    name: 'ordinary', description: 'Ordinary tool', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'ok',
  }))
  await ctx.plugin(browser, { headless: true })
  const tools = agent => ToolStep.capture(ctx.tools, agent).declarations.map(t => t.name)
  let call = 0
  async function execute(agent, name) {
    const { results: [{ result }] } = await ctx.tools.execute({
      agent, toolStep: ToolStep.capture(ctx.tools, agent), signal: new AbortController().signal,
      calls: [{ id: 'call' + ++call, name, arguments: '{}' }],
    })
    if (result.isError) throw new Error(result.error.message)
    return result.value
  }
  const start = async (id, mode, parent) => {
    const cwd = join(root, id)
    await mkdir(cwd)
    await writeFile(join(cwd, 'mode'), mode)
    const { promise: gate, resolve: allow } = Promise.withResolvers()
    const agent = { id, session: { id, header: parent ? { origin: 'subagent' } : {} }, cwd, gate, allow }
    const scope = await new Promise(resolve => ctx.inject(['tools'], owner => resolve(createScope(owner, agent, { parent }))))
    agent.ctx = scope.ctx
    agents.set(id, agent)
    agent.close = async () => {
      agents.delete(id)
      await scope.dispose()
      await ctx.serial('agent/disposed', { agent })
    }
    await ctx.serial('agent/created', { agent, signal: new AbortController().signal })
    return agent
  }
  const unavailable = agent => {
    assert.ok(tools(agent).includes('browser_connect'))
    assert.ok(!tools(agent).some(name => [raw, 'browser_read', 'browser_act', 'browser_layout'].includes(name)))
  }
  const parent = await start('main', 'exit')
  unavailable(parent)
  assert.equal(await execute(parent, 'ordinary'), 'ok')
  const sub = await start('child', 'sync', parent)
  parent.allow()
  await assert.rejects(execute(parent, 'browser_connect'), /browser_connect.*重试/u)
  unavailable(parent)
  assert.equal(await execute(parent, 'ordinary'), 'ok')
  await writeFile(join(parent.cwd, 'mode'), 'ok')
  await Promise.all([execute(parent, 'browser_connect'), execute(parent, 'browser_connect')])
  // Some SDKs probe server/discover before initialize. Count real handshakes.
  assert.equal(await readFile(join(parent.cwd, 'initializations'), 'utf8'), 'x')
  for (const name of [raw, 'browser_read', 'browser_act']) {
    assert.equal(tools(parent).filter(entry => entry === name).length, 1)
  }
  unavailable(sub)
  sub.allow()
  await assert.rejects(execute(sub, 'browser_connect'), /browser_connect.*重试/u)
  unavailable(sub)
  assert.equal(await execute(sub, 'ordinary'), 'ok')
  await sub.close()
  assert.ok(tools(parent).includes(raw))
  assert.match(JSON.stringify(await execute(parent, raw)), /snapshot/u)
  const other = await start('other', 'ok')
  other.allow()
  await execute(other, 'browser_connect')
  await writeFile(join(parent.cwd, 'disconnect'), '1')
  await assert.rejects(execute(parent, raw))
  for (let i = 0; i < 100 && tools(parent).includes('browser_read'); i++) await delay(20)
  assert.ok(!tools(parent).includes('browser_read'))
  assert.equal(await execute(parent, 'ordinary'), 'ok')
  assert.match(JSON.stringify(await execute(other, raw)), /snapshot/u)
  await rm(join(parent.cwd, 'disconnect'))
  await Promise.all([execute(parent, 'browser_connect'), execute(parent, 'browser_connect')])
  assert.equal(await readFile(join(parent.cwd, 'initializations'), 'utf8'), 'xx')
  assert.equal(await readFile(join(other.cwd, 'initializations'), 'utf8'), 'x')
  assert.match(JSON.stringify(await execute(parent, raw)), /snapshot/u)
  await other.close()
  await parent.close()
  const leaving = await start('leaving', 'ok')
  const closed = leaving.close()
  leaving.allow()
  await closed
  await assert.rejects(readFile(join(leaving.cwd, 'initializations')), { code: 'ENOENT' })
})
