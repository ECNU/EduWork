// Read-only discovery of local web apps that are already running.
//
// On Windows, PowerShell supplies the listener table, process metadata and the
// owning process's current directory. Node then checks candidate loopback
// listeners with a short HTTP (and, when needed, HTTPS) request. Nothing here
// starts, stops, or otherwise changes an external process.

import { execFile } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SCAN_SCRIPT = fileURLToPath(new URL('./scan.ps1', import.meta.url))
const SCAN_SCRIPT_TIMEOUT_MS = 15000
const SCAN_PROBE_TIMEOUT_MS = 900
const SCAN_BODY_LIMIT = 64 * 1024
const SCAN_CONCURRENCY = 32
const NAME_LIMIT = 80

const NAMED_ENTITIES = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function clipText(text, limit) {
  const value = String(text || '')
  const characters = Array.from(value)
  if (characters.length <= limit) return value
  return `${characters.slice(0, limit - 1).join('')}…`
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body) => {
    if (body.startsWith('#')) {
      const hexadecimal = body[1] === 'x' || body[1] === 'X'
      const codePoint = hexadecimal ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
      try {
        return String.fromCodePoint(codePoint)
      } catch {
        return match
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()]
    return named === undefined ? match : named
  })
}

function decodeHtml(buffer, contentType) {
  let charset = ''
  const headerMatch = /(?:^|;)\s*charset\s*=\s*("?)([^";\s]+)\1/i.exec(contentType)
  if (headerMatch) charset = headerMatch[2]
  if (!charset) {
    const sniff = buffer.subarray(0, 4096).toString('latin1')
    const metaMatch = /<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i.exec(sniff)
    if (metaMatch) charset = metaMatch[1]
  }
  if (charset) {
    try {
      return new TextDecoder(charset).decode(buffer)
    } catch {
      // Fall back to UTF-8 for unknown or invalid charset labels.
    }
  }
  return new TextDecoder('utf-8').decode(buffer)
}

function extractTitle(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)
  if (!match) return ''
  return cleanTitle(decodeEntities(match[1]))
}

function pageFromResponse(response) {
  if (!response || response.error || !response.statusCode) return null
  const status = response.statusCode
  if (status === 204 || status === 205 || status >= 500) return null
  if (status >= 400 && status !== 401 && status !== 403) return null
  const contentType = String(response.contentType || '').toLowerCase()
  const isHtmlType = contentType.includes('text/html') || contentType.includes('application/xhtml+xml')
  const html = decodeHtml(response.body, response.contentType)
  const looksHtml = isHtmlType || /<(?:!doctype\s+html|html|head|body)\b/i.test(html.slice(0, 8192))
  if (status >= 400) {
    return looksHtml ? { title: extractTitle(html) } : null
  }
  if (status >= 300) {
    return response.location || looksHtml ? { title: extractTitle(html) } : null
  }
  if (!looksHtml) return null
  return { title: extractTitle(html) }
}

function requestPage(host, port, secure) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const headers = {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Encoding': 'identity',
      Connection: 'close',
    }
    let request
    try {
      request = (secure ? httpsRequest : httpRequest)({
        host,
        port,
        method: 'GET',
        path: '/',
        agent: false,
        headers,
        rejectUnauthorized: false,
      }, response => {
        const statusCode = response.statusCode || 0
        const contentType = String(response.headers['content-type'] || '')
        const location = String(response.headers.location || '')
        const chunks = []
        let total = 0
        let ended = false
        const finalize = () => {
          if (ended) return
          ended = true
          finish({ statusCode, contentType, location, body: Buffer.concat(chunks) })
        }
        response.on('data', chunk => {
          if (ended) return
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const take = Math.min(buffer.length, SCAN_BODY_LIMIT - total)
          if (take > 0) chunks.push(buffer.subarray(0, take))
          total += take
          if (total >= SCAN_BODY_LIMIT) {
            response.destroy()
            finalize()
          }
        })
        response.on('end', finalize)
        response.on('close', () => {
          if (!settled) finalize()
        })
        response.on('error', error => {
          if (!settled) finish({ error })
        })
      })
    } catch (error) {
      finish({ error })
      return
    }
    request.setTimeout(SCAN_PROBE_TIMEOUT_MS, () => {
      request.destroy(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }))
    })
    request.on('error', error => finish({ error }))
    request.end()
  })
}

function isTimeout(response) {
  const code = response?.error?.code
  return code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT'
}

function hostsForAddresses(addresses) {
  const hosts = []
  const add = host => {
    const value = String(host || '').trim()
    if (!value) return
    const normalized = value.toLowerCase()
    const loopback = normalized === '::1' || /^127(?:\.\d{1,3}){3}$/.test(normalized)
    if (!loopback) return
    if (!hosts.includes(value)) hosts.push(value)
  }
  for (const raw of Array.isArray(addresses) ? addresses : []) {
    const address = String(raw || '').trim()
    if (!address) continue
    if (address === '0.0.0.0') {
      add('127.0.0.1')
    } else if (address === '::') {
      add('::1')
      add('127.0.0.1')
    } else if (address.toLowerCase().startsWith('::ffff:')) {
      add(address.slice(7))
    } else {
      add(address)
    }
  }
  return hosts
}

function formatUrl(host, port, secure) {
  const authority = host.includes(':') ? `[${host}]` : host
  return `${secure ? 'https' : 'http'}://${authority}:${port}/`
}

async function probeRecord(record) {
  const port = Number(record.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  for (const host of hostsForAddresses(record.addresses)) {
    const insecure = await requestPage(host, port, false)
    const insecurePage = pageFromResponse(insecure)
    if (insecurePage) return { host, port, secure: false, page: insecurePage }
    if (isTimeout(insecure)) break
    const secure = await requestPage(host, port, true)
    const securePage = pageFromResponse(secure)
    if (securePage) return { host, port, secure: true, page: securePage }
  }
  return null
}

async function mapLimited(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function cleanDirectory(value) {
  let text = String(value || '').replace(/\u0000/g, '').trim()
  if (!text || !isAbsolute(text)) return ''
  text = normalize(text)
  if (text.length > 3) text = text.replace(/[\\/]+$/, '')
  return text
}

function cleanCommand(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

function cleanProcessName(value) {
  return String(value || '').replace(/\.exe$/i, '').trim()
}

function uniqueName(base, port, existingNames) {
  const clipped = clipText(base, NAME_LIMIT)
  if (!existingNames.has(clipped)) return clipped
  const stem = clipText(base, 56)
  let suffix = `（端口 ${port}）`
  let name = `${stem}${suffix}`
  let attempt = 2
  while (existingNames.has(name)) {
    suffix = `（端口 ${port}-${attempt}）`
    name = `${stem}${suffix}`
    attempt += 1
  }
  return name
}

function isWindows() {
  return process.platform === 'win32'
}

async function readListeners() {
  if (!isWindows()) {
    throw new Error('自动扫描运行中的应用目前仅支持 Windows 本机。')
  }
  // When the host runs as Electron, other processes launched from the same
  // bundled executable are EduWork/DSH windows rather than user web apps.
  // A plain Node host must not exclude every other Node process.
  const executable = process.versions.electron ? process.execPath : ''
  const powershell = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    SCAN_SCRIPT,
    '-OwnPid',
    String(process.pid),
    '-OwnExecutable',
    executable,
  ]
  let stdout
  try {
    ;({ stdout } = await execFileAsync(powershell, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: SCAN_SCRIPT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    }))
  } catch (error) {
    const stderr = String(error?.stderr || '').trim()
    console.warn('[webapp-pool] scan helper failed:', messageOf(error), stderr)
    if (error?.code === 'ENOENT') {
      throw new Error('找不到系统 PowerShell，无法扫描运行中的应用。')
    }
    if (error?.killed) {
      throw new Error('扫描运行中的应用超时，请稍后重试。')
    }
    const detail = stderr ? clipText(stderr.split(/\r?\n/).find(line => line.trim()) || stderr, 160) : ''
    throw new Error(detail ? `读取运行中的进程失败：${detail}` : '读取运行中的进程失败，请稍后重试。')
  }
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim()
  if (!text) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('扫描结果无法解析，请稍后重试。')
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.filter(record => record && typeof record === 'object')
}

/**
 * Read listener processes without probing their HTTP pages.
 * Used to recognize an app that is already running outside the app pool.
 * Nothing is started, stopped, or modified.
 *
 * @returns {Promise<Array<{
 *   pid: number, parentPid: number, port: number, addresses: string[],
 *   processName: string, executablePath: string, commandLine: string,
 *   cwd: string, fromSession: boolean
 * }>>}
 */
export async function inspectListenerProcesses() {
  const records = await readListeners()
  return records
    .map(record => {
      const pid = Number(record.pid)
      const port = Number(record.port)
      return {
        pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
        parentPid: Number.isInteger(Number(record.parentPid)) ? Number(record.parentPid) : 0,
        port: Number.isInteger(port) && port > 0 ? port : 0,
        addresses: Array.isArray(record.addresses) ? record.addresses.map(String) : [],
        processName: cleanProcessName(record.processName),
        executablePath: String(record.executablePath || ''),
        commandLine: cleanCommand(record.commandLine),
        cwd: cleanDirectory(record.cwd),
        fromSession: Boolean(record.fromSession),
      }
    })
    .filter(record => record.pid > 0 && record.port > 0)
}

/**
 * Inspect running local listeners and return web-app candidates.
 *
 * @param {{ registeredPorts?: number[], existingNames?: string[] }} options
 */
export async function scanRunningApps(options = {}) {
  const registered = new Set(
    (Array.isArray(options.registeredPorts) ? options.registeredPorts : [])
      .map(Number)
      .filter(port => Number.isInteger(port)),
  )
  const existingNames = new Set(
    (Array.isArray(options.existingNames) ? options.existingNames : [])
      .filter(name => typeof name === 'string' && name.trim())
      .map(name => name.trim()),
  )
  const records = await readListeners()
  const skipped = new Set()
  const candidates = []
  const probeRecords = []
  for (const record of records) {
    const port = Number(record.port)
    if (skipped.has(port) || registered.has(port)) {
      skipped.add(port)
      continue
    }
    probeRecords.push(record)
  }
  const probeResults = await mapLimited(probeRecords, SCAN_CONCURRENCY, async record => {
    try {
      return await probeRecord(record)
    } catch {
      return null
    }
  })
  const byPort = new Map()
  for (let index = 0; index < probeResults.length; index += 1) {
    const result = probeResults[index]
    if (!result) continue
    const record = probeRecords[index]
    const cwd = cleanDirectory(record.cwd)
    const command = cleanCommand(record.commandLine)
    const processName = cleanProcessName(record.processName)
    const projectName = cwd ? basename(cwd) : ''
    const fallback = processName ? `${processName}（端口 ${result.port}）` : `本地 Web 应用（端口 ${result.port}）`
    const baseName = result.page.title || projectName || fallback
    const name = uniqueName(baseName, result.port, existingNames)
    const candidate = {
      name,
      cwd,
      command,
      port: result.port,
      url: formatUrl(result.host, result.port, result.secure),
      pid: Number.isInteger(Number(record.pid)) ? Number(record.pid) : null,
      processName,
      fromSession: Boolean(record.fromSession),
    }
    const quality = (result.page.title ? 1 : 0) + (cwd ? 2 : 0) + (command ? 2 : 0)
    const previous = byPort.get(result.port)
    if (!previous || quality > previous.quality) {
      byPort.set(result.port, { candidate, quality })
    }
  }
  for (const entry of byPort.values()) candidates.push(entry.candidate)
  candidates.sort((left, right) => left.port - right.port)
  return {
    candidates,
    skippedRegistered: skipped.size,
    inspected: probeRecords.length,
  }
}
