import * as PlaywrightBrowser from '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerClearData } from './clear-data.js'
import { browserConfig } from './config.js'
import { registerLayout } from './layout.js'
import { browserGuard, browserPermission } from './permission.js'
import { forgetPage, noteSavedScreenshots, page, registerPageTools } from './read-act.js'
import { mountBrowser, takeSidebarEndpoint, usesSidebar } from './sidebar.js'

export const name = 'eduwork-browser-upstream'
export const inject = [...PlaywrightBrowser.inject, 'sandboxPolicy']
export { browserConfig }

// How wide the desktop app shows Sidebar pages (sidebar-client.js). Volatile:
// DSH keeps it per plugin entry, and from 0.3 gives the page the running
// entry's value; the app's own settings row edits it.
export const Config = z.object({ sidebarWidth: z.union([z.const('desktop'), z.const('sidebar')]).default('sidebar').volatile() })

// Only the desktop app starts the Host with a Sidebar browser endpoint.
const sidebar = takeSidebarEndpoint()

export function apply(ctx, config = {}) {
  const browser = browserConfig(config)
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  ctx.tools.guard(exec => browserGuard(ctx, exec))
  ctx.on('tools/pre-execute', (exec, next) => browserPermission(ctx, exec, next))
  const connection = mountBrowser(ctx, browser, sidebar, forgetPage)
  // Keep the connection action callable even if warm-up finishes during the
  // model step. Nested MCP calls require a *new* step declaring those tools.
  ctx.tools.register(defineTool({
    name: 'browser_connect',
    description: 'Connect or retry this session’s browser if browser_read is unavailable and browsing is needed. This does not navigate. On failure tell the user and do not retry repeatedly.',
    parameters: {},
    output: page,
    timeoutMs: 30_000,
    presentCall: () => ({ card: 'generic', title: '连接浏览器', kind: 'execute' }),
    async execute(_args, exec) {
      await connection.connect(exec.agent, exec.signal)
      return 'Browser connected. Use the browser tools available on your next step.'
    },
  }))
  const pages = []
  const register = tool => pages.push(tool)
  registerPageTools(ctx, register)
  noteSavedScreenshots(ctx)
  if (sidebar !== undefined) {
    registerClearData(ctx, sidebar)
    registerLayout(ctx, sidebar, register)
  }
  const visible = (tool, agent) => connection.ready(agent) && (tool.name !== 'browser_layout' || usesSidebar(agent))
  if (typeof ctx.tools.setRoot === 'function') {
    ctx.tools.include({
      get: (name, agent) => pages.find(tool => tool.name === name && visible(tool, agent)),
      getAll: agent => pages.filter(tool => visible(tool, agent)),
    })
  } else {
    for (const tool of pages) ctx.tools.register(tool, { when: ({ agent }) => visible(tool, agent) })
  }
}
