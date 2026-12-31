import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DesktopAttention, notificationDefaults, observeDesktopAttention } from './attention.js'

// Only the last pre-import move can override a migrated header. Later moves,
// even back into the portable tree, belong to the user.
async function migratedDirectory(session, current, { importedAt, moves }) {
  if (!(session.header.createdAt < importedAt) || !moves?.length) return
  const ordered = [...moves].sort((a, b) => Number(b.to === session.header.cwd) - Number(a.to === session.header.cwd) || b.from.length - a.from.length)
  for (const { from, to } of ordered) {
    const sub = relative(from, current)
    if (isAbsolute(sub) || sub === '..' || sub.startsWith('..' + sep)) continue
    const change = (await session.readEvents()).findLast(event => event.type === 'workspace-root/change')
    if (!change || change.time >= importedAt || change.data.cwd !== current) return
    let path = join(to, sub)
    const actual = await realpath(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
      if (!sub) return null
      path = to
      return realpath(to).catch(inner => { if (inner.code === 'ENOENT') return null; throw inner })
    })
    if (!actual) return
    if (relative(path, actual)) throw Error('迁入后的工作目录包含链接')
    return actual
  }
}

// Host-only seam. No Remote decorator: the renderer cannot choose an arbitrary
// external URL or obtain the native bridge credential through this service.
export default class DesktopServices extends Service {
  static Config = typeof z.boolean().volatile === 'function'
    ? z.object(Object.fromEntries(Object.entries(notificationDefaults).map(([key, value]) => [key, z.boolean().default(value).volatile()])))
    : undefined
  static inject = ['desktopBoundary', 'settings', 'sessions']
  constructor(ctx, config = {}) {
    super(ctx, 'desktopServices')
    const scope = typeof ctx.settings.register === 'function'
      ? ctx.settings.register('eduwork-notifications', z.object(Object.fromEntries(Object.entries(notificationDefaults).map(([key, value]) => [key, z.boolean().default(value)]))),
        { base: { ...notificationDefaults, ...config.notifications }, applies: 'live' })
      : null
    if (!scope) ctx.effect(() => ctx.settings.configure({ auto: false }))
    const preferences = () => scope ? scope.get() : Object.fromEntries(Object.keys(notificationDefaults).map(key => [key, config[key].get()]))
    const logger = ctx.logger('desktop-services')
    this.attention = new DesktopAttention({ bridge: body => this.notificationBridge(body), preferences, goal: sessionId => {
      const agent = ctx.get('agents')?.get(sessionId)
      return agent && ctx.get('goals')?.get(agent)
    }, listed: (items, preferences) => {
      // Another plugin's listener must not stop the desktop's own notices.
      try { ctx.emit('desktop-services/notices', items, preferences) } catch (error) { logger.warn(error) }
    } })
    observeDesktopAttention(ctx, this.attention)
    let migration
    ctx.on('agent/created', async ({ agent, source, signal }) => {
      if (source !== 'resume') return
      const { session } = agent, wd = ctx.get('workingDirectory')
      if (!wd) return
      const project = session.header.cwd, current = wd.get(session)
      if (!project || project === current) return
      if (!migration) {
        try { migration = await this.requestMigration('migration-workspaces') }
        catch (error) { logger.warn(error); return }
      }
      const path = await migratedDirectory(session, current, migration)
      // DSH 0.4 selects the local machine on a move unless the current host is supplied.
      if (path) await wd.set(agent, path, signal, wd.host?.(session))
    }, { prepend: true })
    // Plugin notification availability must never gate Agent notifications.
    ctx.inject(['notifications'], inner => {
      const registry = inner.notifications.registry
      if (inner.notifications.version !== 1) return
      registry.legacyPreferences = preferences
      this.attention.notifications = registry
      const transport = {
        ready: async () => {
          await this.attention.flush()
          if (!this.attention.connected) throw Error('Desktop notifications unavailable')
          if (!this.attention.pluginSupported) throw Error('Desktop does not support plugin notification protocol 1')
        },
        flush: async () => {
          await this.attention.flush()
          if (!this.attention.connected) throw Error('Desktop notifications unavailable')
          if (!this.attention.pluginSupported) throw Error('Desktop does not support plugin notification protocol 1')
        },
      }
      registry.transport = transport
      const unsubscribe = registry.subscribe(() => this.attention.changed())
      this.attention.changed()
      inner.effect(() => () => {
        unsubscribe()
        if (registry.transport === transport) registry.transport = undefined
        if (this.attention.notifications === registry) this.attention.notifications = undefined
        this.attention.changed()
      })
    })
    if (scope) ctx.effect(() => scope.watch(() => this.attention.changed()))
    else ctx.on('loader/volatile-update', () => this.attention.changed())
  }
  async notificationBridge(body) {
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/attention', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw Error('Desktop notifications unavailable')
    return response.json()
  }
  // Host-only embedded application transport. Never expose registration,
  // tickets, native credentials or script evaluation through a generic RPC.
  async embedded(body) {
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/embedded', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    if (response.status === 501 || response.status === 404) return { supported: false }
    if (!response.ok) throw Error('Embedded desktop service unavailable')
    return response.json()
  }
  // The desktop pet window belongs to the shell; its plugin reaches it only
  // through this authenticated seam and never sees the bridge credential.
  async pet(body) {
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/pet', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 501) return { supported: false }
    if (!response.ok) throw new Error('Desktop pet request failed')
    return response.json()
  }
  async workbench(action) {
    if (!['status', 'check-updates', 'diagnostics', 'download-update', 'schedule-update', 'install-update','use-stable-updates','use-development-updates','download-content-update','restart-content-update','enable-automatic-download','disable-automatic-download','enable-software-updates','disable-software-updates','download-portable-migration','install-portable-migration','cancel-portable-migration'].includes(action)) throw new Error('Unsupported desktop action')
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/workbench', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action }), signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) throw new Error('桌面服务暂时不可用，请重试。')
    return response.json()
  }
  async migrationNotice(action, target) {
    const open = action === 'open-migration-directory'
    const cleanup = action === 'preview-legacy-cleanup' || action === 'confirm-legacy-cleanup'
    if (open ? !['program','data','legacy'].includes(target) : target !== undefined || !(cleanup || ['migration-notice-status','dismiss-migration-notice'].includes(action))) throw new Error('Unsupported migration notice action')
    return this.requestMigration(action, target, cleanup)
  }
  async requestMigration(action, target, cleanup = false) {
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/migration-notice', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      // Inventory hashing and an explicit native confirmation may outlive a normal request.
      body: JSON.stringify({ action, target }), signal: cleanup ? undefined : AbortSignal.timeout(30000),
    })
    if (!response.ok) throw new Error('无法读取或更新迁移位置说明，请重试。')
    return response.json()
  }
  async openConfiguration(target) {
    if (!['config', 'examples'].includes(target)) throw new Error('Unsupported configuration target')
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/extensions/open-configuration', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      // The system's application chooser may remain open while the user decides.
      // Its duration is not a file-opening failure.
      body: JSON.stringify({ target }),
    })
    if (!response.ok) throw new Error('无法打开配置文件或示例，请检查文件是否存在。')
  }
  async openExternal(value) {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported external browser URL')
    const { nativeBridge } = await this.ctx.desktopBoundary.ready
    const response = await fetch(nativeBridge.baseURL + '/v1/desktop/open-external', {
      method: 'POST', headers: { authorization: 'Bearer ' + nativeBridge.token, 'content-type': 'application/json' },
      body: JSON.stringify({ url: url.href }), signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error('The system browser could not be opened')
  }
}
