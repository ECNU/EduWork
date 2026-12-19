import * as PlaywrightBrowser from '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp'
import z from '@deepseek-ai/schemastery'
import { registerClearData } from './clear-data.js'
import { browserConfig } from './config.js'
import { registerLayout } from './layout.js'
import { browserGuard, browserPermission } from './permission.js'
import { noteSavedScreenshots, registerPageTools } from './read-act.js'
import { mountBrowser, takeSidebarEndpoint } from './sidebar.js'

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
  registerPageTools(ctx)
  noteSavedScreenshots(ctx)
  mountBrowser(ctx, browser, sidebar)
  if (sidebar !== undefined) {
    registerClearData(ctx, sidebar)
    registerLayout(ctx, sidebar)
  }
}
