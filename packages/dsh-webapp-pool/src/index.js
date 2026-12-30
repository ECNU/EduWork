// Web 应用池 — host service for local web apps.
// One service owns a small registry of local web apps and a bounded process
// supervisor. The registry lives in $DSH_HOME/webapp-pool/apps.json.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { findRegisteredAppProcess } from './identity.js'
import { inspectListenerProcesses, scanRunningApps } from './scanner.js'

const SERVICE_KEY = 'webappPool'
const REMOTE_MARKER = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const REMOTE_METHODS = ['list', 'scanRunning', 'start', 'stop', 'restart', 'add', 'deleteApp', 'setAutoStart', 'logs']
const LOG_LIMIT = 20000
const STARTUP_HINT_MS = 30000
const EXTERNAL_RETRY_MS = 5000
const DATA_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'webapp-pool', 'apps.json')

export const inject = ['subprocess']

function pause(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function portOpen(port, timeoutMs = 400) {
  return new Promise(resolve => {
    let settled = false
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = value => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function definitionOf(entry) {
  return {
    id: entry.id,
    name: entry.name,
    cwd: entry.cwd,
    command: entry.command,
    port: entry.port,
    url: entry.url,
    autoStart: entry.autoStart,
  }
}

function entryOf(raw) {
  const port = Number(raw?.port)
  return {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : randomUUID(),
    name: typeof raw?.name === 'string' ? raw.name : '未命名应用',
    cwd: typeof raw?.cwd === 'string' ? raw.cwd : '',
    command: typeof raw?.command === 'string' ? raw.command : '',
    port: Number.isInteger(port) ? port : 0,
    url: typeof raw?.url === 'string' && raw.url ? raw.url : `http://127.0.0.1:${Number.isInteger(port) ? port : 0}/`,
    autoStart: Boolean(raw?.autoStart),
    status: 'stopped',
    message: '',
    portOpen: false,
    handle: undefined,
    external: null,
    externalChecked: false,
    externalRetryAt: 0,
    lastLogs: '',
    stopRequested: false,
    cancelStart: false,
    removed: false,
    startedAt: null,
  }
}

class WebappPool {
  constructor(ctx) {
    this.ctx = ctx
    this.file = DATA_FILE
    this.apps = []
    this.loadError = ''
    this.externalScan = null
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: SERVICE_KEY,
      namespace: SERVICE_KEY,
    })
    this.loaded = this.load()
    this.loaded.then(() => this.autoStartAll()).catch(error => {
      console.warn('[webapp-pool] auto-start failed:', messageOf(error))
    })
  }

  async load() {
    try {
      const text = await readFile(this.file, 'utf8')
      const data = JSON.parse(text)
      const list = Array.isArray(data) ? data : data && Array.isArray(data.apps) ? data.apps : null
      if (!list) throw new Error('清单格式不正确：缺少 apps 数组')
      this.apps = list.map(entryOf)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this.apps = []
        return
      }
      this.apps = []
      this.loadError = `读取应用清单失败（${this.file}）：${messageOf(error)}`
      console.warn('[webapp-pool] load failed:', messageOf(error))
    }
  }

  ensureWritable() {
    if (!this.loadError) return
    throw new Error(`${this.loadError}。已暂停写入以免覆盖原数据；请修复或移走清单文件后重新启动 EduWork。`)
  }

  async autoStartAll() {
    for (const app of this.apps.filter(candidate => candidate.autoStart)) {
      try {
        if (app.port > 0 && await portOpen(app.port)) {
          app.portOpen = true
          continue
        }
        await this.startInternal(app)
      } catch (error) {
        console.warn(`[webapp-pool] auto-start ${app.name}:`, messageOf(error))
      }
    }
  }

  async save() {
    this.ensureWritable()
    await mkdir(dirname(this.file), { recursive: true })
    const payload = { version: 1, apps: this.apps.map(definitionOf) }
    await writeFile(this.file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  }

  appById(id) {
    const app = this.apps.find(candidate => candidate.id === id)
    if (!app) throw new Error('应用不存在，可能已被删除')
    return app
  }

  view(app) {
    const managed = app.handle !== undefined
    const matched = !managed && app.portOpen && app.external
    if (matched) {
      const fromSession = Boolean(app.external.fromSession)
      return {
        ...definitionOf(app),
        status: fromSession ? 'session' : 'externalApp',
        message: fromSession
          ? '检测到该应用由 EduWork 会话启动；应用池只读同步，不重复启动，也不接管停止/重启。'
          : '检测到该应用由应用池之外启动；应用池只读同步，不重复启动，也不接管停止/重启。',
        portOpen: app.portOpen,
        hasProcess: false,
        startedAt: app.startedAt,
        external: { pid: app.external.pid, fromSession },
      }
    }
    const external = !managed && app.status === 'stopped' && app.portOpen
    return {
      ...definitionOf(app),
      status: external ? 'external' : app.status,
      message: external ? `端口 ${app.port} 已被其他程序占用` : app.message,
      portOpen: app.portOpen,
      hasProcess: managed,
      startedAt: app.startedAt,
      external: null,
    }
  }

  captureLogs(app, handle) {
    try {
      const stdout = handle.collected?.stdout?.readFrom(0)?.text ?? ''
      const stderr = handle.collected?.stderr?.readFrom(0)?.text ?? ''
      let text = stdout
      if (stderr) text += `${text ? '\n' : ''}--- stderr ---\n${stderr}`
      app.lastLogs = text.length > LOG_LIMIT ? text.slice(text.length - LOG_LIMIT) : text
    } catch (error) {
      app.lastLogs = `${app.lastLogs}${app.lastLogs ? '\n' : ''}[读取日志失败：${messageOf(error)}]`
    }
  }

  async refreshPorts() {
    await Promise.all(this.apps.map(async app => {
      const wasOpen = Boolean(app.portOpen)
      app.portOpen = app.port > 0 && await portOpen(app.port)
      if (!app.portOpen || !wasOpen) {
        app.external = null
        app.externalChecked = false
        app.externalRetryAt = 0
      }
      if (app.handle) app.external = null
      if (app.portOpen && app.status === 'starting') {
        app.status = 'running'
        app.message = ''
      } else if (
        app.status === 'starting' && app.handle && app.startedAt &&
        Date.now() - Date.parse(app.startedAt) >= STARTUP_HINT_MS
      ) {
        app.message = `进程已启动，但端口 ${app.port} 尚未监听；请检查启动命令和端口`
      }
    }))
    this.scheduleExternalDetection()
  }

  needsExternalDetection(app) {
    return !app.removed && app.handle === undefined && app.portOpen && app.port > 0 &&
      !app.externalChecked && Date.now() >= app.externalRetryAt
  }

  scheduleExternalDetection() {
    if (this.externalScan || !this.apps.some(app => this.needsExternalDetection(app))) return
    this.externalScan = this.detectExternalApps()
      .catch(error => console.warn('[webapp-pool] external app detection failed:', messageOf(error)))
      .finally(() => {
        this.externalScan = null
      })
  }

  async detectExternalApps() {
    const pending = this.apps.filter(app => this.needsExternalDetection(app))
    if (pending.length === 0) return
    let records
    try {
      records = await inspectListenerProcesses()
    } catch (error) {
      const retryAt = Date.now() + EXTERNAL_RETRY_MS
      for (const app of pending) app.externalRetryAt = retryAt
      throw error
    }
    for (const app of pending) {
      if (app.removed || app.handle) {
        if (app.handle) app.external = null
        continue
      }
      if (!app.portOpen) continue
      const record = findRegisteredAppProcess(records, app)
      app.external = record
        ? { pid: record.pid, fromSession: Boolean(record.fromSession) }
        : null
      app.externalChecked = true
      app.externalRetryAt = 0
    }
  }

  async waitPortClosed(port, timeoutMs = 2500) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!(await portOpen(port))) return true
      await pause(150)
    }
    return !(await portOpen(port))
  }

  async startInternal(app) {
    if (app.removed) return
    if (app.handle) return
    if (app.port > 0 && await portOpen(app.port)) {
      app.portOpen = true
      app.status = 'stopped'
      app.message = ''
      this.scheduleExternalDetection()
      return
    }
    if (app.removed || app.cancelStart) {
      app.status = 'stopped'
      app.message = ''
      return
    }
    const subprocess = this.ctx.get('subprocess')
    if (!subprocess || typeof subprocess.spawn !== 'function') {
      app.status = 'error'
      app.message = '当前运行环境没有可用的子进程服务'
      return
    }
    try {
      const info = await stat(app.cwd)
      if (!info.isDirectory()) throw new Error('项目目录不是文件夹')
    } catch (error) {
      app.status = 'error'
      app.message = `项目目录不可用：${messageOf(error)}`
      return
    }
    if (app.removed || app.cancelStart) {
      app.status = 'stopped'
      app.message = ''
      return
    }
    app.status = 'starting'
    app.message = '正在启动…'
    app.lastLogs = ''
    app.stopRequested = false
    app.portOpen = false
    app.external = null
    app.externalChecked = false
    app.externalRetryAt = 0
    app.startedAt = new Date().toISOString()
    const isWindows = process.platform === 'win32'
    const argv = isWindows
      ? ['cmd.exe', '/d', '/s', '/c', '%WEBAPP_POOL_COMMAND%']
      : ['/bin/sh', '-lc', app.command]
    let handle
    try {
      const request = {
        argv,
        cwd: app.cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 256 * 1024 },
          stderr: { maxBytes: 256 * 1024 },
        },
        graceMs: 3000,
      }
      // Passing the command through the environment avoids Node's Windows
      // argument escaping, which cmd.exe does not understand for quoted paths.
      if (isWindows) request.env = { WEBAPP_POOL_COMMAND: app.command }
      handle = subprocess.spawn(request)
    } catch (error) {
      app.status = 'error'
      app.message = `启动失败：${messageOf(error)}`
      app.startedAt = null
      return
    }
    app.handle = handle
    handle.done.then(outcome => {
      if (app.handle !== handle) return
      this.captureLogs(app, handle)
      app.handle = undefined
      app.portOpen = false
      app.startedAt = null
      if (app.stopRequested) {
        app.status = 'stopped'
        app.message = '已停止'
      } else if (outcome.exitCode === 0) {
        app.status = 'stopped'
        app.message = '进程已退出'
      } else {
        app.status = 'error'
        app.message = `进程异常退出（${outcome.exitCode === null ? outcome.signal : `代码 ${outcome.exitCode}`}）`
      }
    }, error => {
      if (app.handle !== handle) return
      app.handle = undefined
      app.portOpen = false
      app.startedAt = null
      app.status = app.stopRequested ? 'stopped' : 'error'
      app.message = app.stopRequested ? '已停止' : `进程启动失败：${messageOf(error)}`
    })
  }

  async stopInternal(app) {
    app.cancelStart = true
    const handle = app.handle
    if (!handle) {
      app.status = 'stopped'
      app.message = ''
      return
    }
    app.stopRequested = true
    app.status = 'stopping'
    app.message = '正在停止…'
    this.captureLogs(app, handle)
    try {
      handle.terminate()
      await handle.waitForExit(AbortSignal.timeout(6000))
    } catch (error) {
      console.warn(`[webapp-pool] stop ${app.name}:`, messageOf(error))
    }
    if (app.handle === handle) {
      app.handle = undefined
      app.portOpen = false
      app.startedAt = null
      app.status = 'stopped'
      app.message = '已停止'
    }
    if (app.port > 0) await this.waitPortClosed(app.port)
  }

  async list() {
    await this.loaded
    await this.refreshPorts()
    return {
      apps: this.apps.map(app => this.view(app)),
      dataPath: this.file,
      notice: this.loadError,
      loadFailed: Boolean(this.loadError),
    }
  }

  async scanRunning() {
    await this.loaded
    return scanRunningApps({
      registeredPorts: this.apps.map(app => app.port),
      existingNames: this.apps.map(app => app.name),
    })
  }

  async start(id) {
    await this.loaded
    const app = this.appById(id)
    app.cancelStart = false
    await this.startInternal(app)
    return this.view(app)
  }

  async stop(id) {
    await this.loaded
    const app = this.appById(id)
    await this.stopInternal(app)
    return this.view(app)
  }

  async restart(id) {
    await this.loaded
    const app = this.appById(id)
    await this.stopInternal(app)
    await this.waitPortClosed(app.port)
    app.cancelStart = false
    await this.startInternal(app)
    return this.view(app)
  }

  async add(input) {
    await this.loaded
    this.ensureWritable()
    if (!input || typeof input !== 'object') throw new Error('缺少应用信息')
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error('请填写应用名称')
    if (this.apps.some(app => app.name === name)) throw new Error(`已存在同名应用：${name}`)
    const cwd = String(input.cwd ?? '').trim()
    if (!cwd) throw new Error('请填写项目目录')
    if (!isAbsolute(cwd)) throw new Error('项目目录必须是绝对路径')
    let info
    try {
      info = await stat(cwd)
    } catch {
      throw new Error('项目目录不存在')
    }
    if (!info.isDirectory()) throw new Error('项目目录必须是文件夹')
    const command = String(input.command ?? '').trim()
    if (!command) throw new Error('请填写启动命令')
    const port = Number(input.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535 的整数')
    let url = String(input.url ?? '').trim()
    if (!url) url = `http://127.0.0.1:${port}/`
    if (!/^https?:\/\//i.test(url)) throw new Error('打开地址需要以 http:// 或 https:// 开头')
    const entry = entryOf({ id: randomUUID(), name, cwd, command, port, url, autoStart: Boolean(input.autoStart) })
    this.apps.push(entry)
    try {
      await this.save()
    } catch (error) {
      this.apps.pop()
      throw new Error(`保存应用清单失败：${messageOf(error)}`)
    }
    return { app: this.view(entry) }
  }

  async deleteApp(id) {
    await this.loaded
    this.ensureWritable()
    const app = this.appById(id)
    app.removed = true
    await this.stopInternal(app)
    const index = this.apps.findIndex(candidate => candidate.id === id)
    if (index >= 0) this.apps.splice(index, 1)
    try {
      await this.save()
    } catch (error) {
      app.removed = false
      this.apps.splice(index, 0, app)
      throw new Error(`保存应用清单失败：${messageOf(error)}`)
    }
    return { removed: id }
  }

  async setAutoStart(id, autoStart) {
    await this.loaded
    this.ensureWritable()
    const app = this.appById(id)
    const previous = app.autoStart
    app.autoStart = Boolean(autoStart)
    try {
      await this.save()
    } catch (error) {
      app.autoStart = previous
      throw new Error(`保存应用清单失败：${messageOf(error)}`)
    }
    return this.view(app)
  }

  async logs(id) {
    await this.loaded
    const app = this.appById(id)
    if (app.handle) this.captureLogs(app, app.handle)
    return { text: app.lastLogs || '（暂无日志）' }
  }

  async shutdown() {
    const pending = this.apps.filter(app => app.handle)
    for (const app of pending) {
      app.cancelStart = true
      app.stopRequested = true
      try {
        app.handle.terminate()
        await app.handle.waitForExit(AbortSignal.timeout(3000))
      } catch (error) {
        console.warn(`[webapp-pool] shutdown ${app.name}:`, messageOf(error))
      }
      app.handle = undefined
    }
  }
}

Object.defineProperty(WebappPool.prototype, REMOTE_MARKER, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze(REMOTE_METHODS.map(method => Object.freeze({
      method,
      invocation: Object.freeze({ kind: 'direct' }),
    }))),
  }),
})

export function apply(ctx) {
  const pool = new WebappPool(ctx)
  ctx.provide(SERVICE_KEY, pool)
  ctx.effect(() => () => pool.shutdown())
}
