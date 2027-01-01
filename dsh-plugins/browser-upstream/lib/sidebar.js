import { request } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import * as Scope from '@deepseek-ai/dsh-scope'

// In the desktop app a conversation's own Agent drives the browser tabs in that
// conversation's right Sidebar (dsh-electron/src/sidebar-browser.mjs); its
// subagents keep the isolated browser, as every Agent does in Web and CLI. The
// official provider's mountSessionMcp gives every Agent the same server
// arguments and has none for leaving out action snapshots, so this mounts the
// same Playwright MCP server per Agent with its own. Remove it once the
// official provider accepts per-Agent arguments.
export const SIDEBAR_BROWSER_ENV = 'EDUWORK_SIDEBAR_BROWSER_SECRET'
const server = 'playwright-mcp'
const prefix = `mcp__${server}__`
const resourceTools = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

const sidebarGuidance = [
  'In this conversation the browser tools (browser_read, browser_act, browser_layout and mcp__playwright-mcp__*) control the browser tabs in the right sidebar of the user\'s desktop app. The user watches every step there and shares the same pages and logins.',
  'Tabs already open belong to the user: read them freely, but open a new tab for unrelated browsing instead of navigating away from or closing a page the user is on.',
  'When a login, CAPTCHA, payment or other step needs the user, ask them to complete it in the sidebar and wait for their reply before continuing.',
  'Sidebar tabs lay out at the sidebar\'s own width unless the user chose desktop width, so many websites show their phone layout there. When that hides or gets in the way of what you need, such as a folded menu, filters or sorting, lay the tab out at desktop width with browser_layout.',
  'While the user is not viewing this conversation in the desktop app, for example when they use it from their phone, the open tabs keep working and a new tab opens in the background: it works the same and shares the logins, but the user cannot see it, so ask them to open this conversation in the desktop app before a step that needs them. A page that a link in a sidebar tab opens in a new window loads only once the user returns to this conversation.',
].join('\n')

/** The desktop launcher's endpoint, removed from the environment so no other code or child inherits it. */
export function takeSidebarEndpoint(environment = process.env) {
  const value = environment[SIDEBAR_BROWSER_ENV]
  delete environment[SIDEBAR_BROWSER_ENV]
  return value || undefined
}

export const usesSidebar = agent => agent?.session.header.origin !== 'subagent'

/**
 * Offer a tool only to the Agents that use the Sidebar. DSH 0.2 registers it
 * under that condition; 0.3 has no registration conditions, so every other
 * Agent, live or created later, denies it in its own scope while the plugin
 * runs, as dsh-timeline masks its planning tools.
 */
export function registerSidebarTool(ctx, definition) {
  ctx.tools.register(definition, { when: ({ agent }) => usesSidebar(agent) })
  if (typeof ctx.tools.setRoot !== 'function') return
  const masks = new Map()
  // A leaving Agent stays listed while its scope, which takes no new effects, is disposed.
  const mask = agent => {
    if (!usesSidebar(agent) && !masks.has(agent) && agent.ctx.fiber.uid !== null) masks.set(agent, agent.ctx.tools.restrict({ deny: [definition.name] }))
  }
  ctx.on('agent/created', ({ agent }) => { mask(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    masks.get(agent)?.()
    masks.delete(agent)
  })
  ctx.effect(() => () => {
    for (const unmask of masks.values()) unmask()
    masks.clear()
  }, `browser: ${definition.name} masks`)
  for (const agent of ctx.agents.list()) mask(agent)
}

/** A request to the desktop app's Sidebar endpoint, through an agent of its own, which no proxy the Host's environment names configures. */
export function postToSidebar(url, body, signal) {
  return new Promise((resolve, reject) => {
    request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' }, signal }, response => {
      let text = ''
      response.setEncoding('utf8').on('data', chunk => { text += chunk }).on('error', reject).on('end', () => {
        let answer
        try { answer = JSON.parse(text) } catch { return reject(new Error(`The Sidebar browser answered ${response.statusCode} without saying why`)) }
        if (response.statusCode === 200) resolve(answer)
        else reject(new Error(answer.error ?? `The Sidebar browser answered ${response.statusCode}`))
      })
    }).on('error', reject).end(JSON.stringify(body))
  })
}

/** Server arguments and environment for one Agent's Playwright MCP client. */
export function serverLaunch(browser, agent, sidebar, cli, environment = process.env) {
  // Upstream environment options could otherwise replace the browser mode or
  // import an unrelated profile; empty values mean absent to its parser.
  const env = Object.fromEntries(Object.keys(environment)
    .filter(key => key.toUpperCase().startsWith('PLAYWRIGHT_MCP_'))
    .map(key => [key, '']))
  // No page snapshot after every action, which MCP writes into the workspace
  // for the Agent to open, and no fixed 500 ms wait after it: the Agent reads
  // a page with browser_read, which waits until the page stops changing.
  // Navigations are still awaited.
  const args = [cli, '--browser', 'chromium', '--snapshot-mode', 'none', '--timeout-settle', '0']
  // The endpoint stays out of the process list.
  if (sidebar !== undefined && usesSidebar(agent)) return { args, env: { ...env, PLAYWRIGHT_MCP_CDP_ENDPOINT: `${sidebar}/${agent.session.id}` } }
  args.push('--isolated')
  if (browser.headless) args.push('--headless')
  if (browser.executablePath !== undefined) args.push('--executable-path', browser.executablePath)
  return { args, env }
}

/** Mount Playwright MCP per Agent, as mountSessionMcp does for the official provider; sidebar is the desktop endpoint, if any. */
export function mountBrowser(ctx, browser, sidebar, disconnected) {
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory === undefined) throw new Error(`${server}: browser MCP requires a working-directory provider`)
  // The Playwright MCP release the official provider pins.
  const provider = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-experimental-browser-use-playwright-mcp'))
  const cli = join(dirname(createRequire(provider).resolve('@playwright/mcp/package.json')), 'cli.js')
  const ready = new WeakSet()
  const pending = new Map()
  // A child can inherit a parent's tools while its own browser is still
  // connecting. Block inherited names, including ones that arrive later.
  // The child's own scoped MCP definitions take precedence over this mask.
  let masking = false
  function maskInherited() {
    if (masking || !pending.size) return
    masking = true
    try {
      for (const [agent, { names, masks }] of pending) {
        if (agent.ctx.fiber.uid === null) continue
        const deny = ctx.tools.registrations.getAll(agent).map(tool => tool.name)
          .filter(name => name.startsWith(prefix) && !names.has(name))
        if (deny.length) {
          masks.push(agent.ctx.tools.restrict({ deny }))
          for (const name of deny) names.add(name)
        }
      }
    } finally { masking = false }
  }
  let resources
  ctx.effect(function* () {
    // The provider name is only branded in types; DSH 0.3 no longer exports the helper.
    yield ctx.browserUse.register(server)
    resources = new SessionResources(ctx, {
      label: server,
      exclusive: false,
      async open(agent, signal) {
        const scope = Scope.createScope(ctx, agent)
        let cancellation
        const cancel = () => { cancellation = scope.dispose() }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          const lookup = (name, viewer) => typeof ctx.tools.getRegistration === 'function'
            ? ctx.tools.getRegistration(name, viewer) : ctx.tools.get(name, viewer)
          scope.ctx.on('tools/execute', async (exec, next) => {
            if (!exec.name.startsWith(prefix) || exec.agent === agent || lookup(exec.name, exec.agent) !== lookup(exec.name, agent)) return next()
            throw new Error(`${server}: browser tool belongs to another Session`)
          })
          const { args, env } = serverLaunch(browser, agent, sidebar, cli)
          const config = McpClient.Config({
            transport: 'stdio', serverName: server, command: process.execPath, args, env,
            cwd: await workingDirectory.ensure(agent, signal),
            startupTimeoutMs: 15_000, toolCallTimeoutMs: browser.toolCallTimeoutMs, failOnStartupError: true, reconnect: { enabled: false },
          })
          // A dead stdio server leaves its SessionResources entry alive. Only
          // browser_connect may replace it. Do not replay a failed page action.
          const host = typeof McpClient.McpClientHost === 'function' && new McpClient.McpClientHost(scope.ctx.isolate('mcpClientHost'))
          let mounted
          const connect = async () => {
            if (ready.has(agent)) return
            if (host) {
              if (mounted) {
                const closed = await mounted.dispose()
                if (!closed?.closeConfirmed || closed.cleanupError) throw new Error('Browser cleanup incomplete')
              }
              signal.throwIfAborted()
              mounted = host.mount(config)
              const status = await mounted.ready
              if (status.current().state !== 'connected') throw new Error('Browser disconnected')
              status.onChange(state => {
                if (state.state !== 'connected' && ready.delete(agent)) disconnected?.(agent)
              })
            } else await scope.ctx.plugin(McpClient, config)
            signal.throwIfAborted()
            clearMasks(agent)
            ready.add(agent)
          }
          await connect()
          return { value: { connect }, close: () => { ready.delete(agent); return scope.dispose() } }
        } catch (error) {
          await (cancellation ?? scope.dispose())
          throw error
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      },
    })
    yield async () => {
      for (const agent of pending.keys()) clearMasks(agent)
      await resources.dispose()
    }
  }, `${server}.sessions`)
  function clearMasks(agent) {
    const state = pending.get(agent)
    pending.delete(agent)
    for (const remove of state?.masks ?? []) remove()
  }
  ctx.on('tools/change', maskInherited)
  ctx.on('agent/created', ({ agent, signal }) => {
    signal?.throwIfAborted()
    if (typeof ctx.tools.setRoot === 'function' && Scope.scopeParentOf?.(agent) && !pending.has(agent)) {
      pending.set(agent, { names: new Set(), masks: [] })
      agent.ctx.effect(() => () => clearMasks(agent), `${server}.inherited`)
      maskInherited()
    }
    // SessionResources owns the attempt, shares it with callers and rolls it
    // back before allowing a retry. Never put the handshake on the chat path.
    void resources.get(agent, signal).catch(() => {
      if (!signal?.aborted && resources.available(agent)) {
        ctx.logger.warn('playwright-mcp: browser unavailable; retry with browser_connect')
      }
    })
  }, { prepend: true })
  // Calls are serialized per Agent, and closing an Agent closes its server.
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.name.startsWith(prefix) && !(resourceTools.has(exec.name) && exec.arguments?.server === server)) return next()
    if (!ready.has(exec.agent)) throw new Error(`${server}: browser tool belongs to another Session`)
    return resources.run(exec.agent, exec.signal, async (_scope, combined) => {
      const original = exec.signal
      exec.signal = combined
      try { return await next() } finally { exec.signal = original }
    })
  })
  if (sidebar !== undefined) ctx.systemPrompt.section({
    name: 'eduwork-browser:sidebar',
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS') + 1,
    text: ({ agent }) => ready.has(agent) && usesSidebar(agent) ? sidebarGuidance : '',
  })
  return {
    ready: agent => ready.has(agent),
    connect: async (agent, signal) => {
      try {
        await resources.run(agent, signal, browser => browser.connect())
      } catch (error) {
        signal.throwIfAborted()
        if (!resources.available(agent)) throw error
        throw new Error('浏览器连接失败，普通对话仍可继续。可再次调用 browser_connect 重试。')
      }
    },
  }
}
