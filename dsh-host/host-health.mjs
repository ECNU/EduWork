import { freemem, totalmem, constants } from 'node:os'
import { getHeapStatistics } from 'node:v8'

// One-way DSH DesktopHostChannel. Keep only the latest sample in memory.
// No extra stdout/stderr, renderer requests, files or network activity.
const SAMPLE = 'eduwork-host-health'
export const EXIT = '[desktop:host-exit] '
const uint = n => Number.isSafeInteger(n) && n >= 0
const memoryFields = ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'heapLimit']
export function startHostHealth() {
  if (!process.connected || !process.send) return
  let pending = false
  function sample() {
    try {
      if (pending || !process.connected) return
      const memory = process.memoryUsage()
      memory.heapLimit = getHeapStatistics().heap_size_limit
      pending = true
      process.send({ type: SAMPLE, sample: memorySample({ at: Date.now(), node: process.versions.node, ...memory }) },
        () => { pending = false })
    } catch { /* Diagnostics must not interrupt the Host. */ }
  }
  sample()
  const timer = setInterval(sample, 60_000).unref()
  process.once('disconnect', () => clearInterval(timer))
}

function memorySample(input) {
  if (!uint(input?.at) || input.at > 8.64e15 || typeof input.node !== 'string' ||
      !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(input.node) || !memoryFields.every(k => uint(input[k]))) return
  return Object.fromEntries(['at', 'node', ...memoryFields].map(k => [k, input[k]]))
}

export function exitStatus(code, signal) {
  if (Number.isInteger(code) && code >= -0x80000000 && code <= 0xffffffff) {
    return { code, hex: '0x' + (code >>> 0).toString(16).toUpperCase().padStart(8, '0') }
  }
  if (code === null && typeof signal === 'string' && Object.hasOwn(constants.signals, signal)) return { code, signal }
}

// stderr may be old or unrelated. These are observations, never diagnoses.
const markers = [
  ['fatal-error', /\bFATAL ERROR:/iu],
  ['heap-out-of-memory', /\b(?:JavaScript )?heap out of memory\b/iu],
  ['allocation-failed', /\b(?:allocation failed|ENOMEM)\b/iu],
  ['uncaught-exception', /\buncaughtException\b/iu],
  ['native-assertion', /\bAssertion .{1,160} failed\b/iu],
  ['stack-overflow', /Maximum call stack size exceeded/iu],
  ['disk-full', /\bENOSPC\b/u],
]
export function indicators(text) {
  return markers.filter(([, pattern]) => pattern.test(text)).map(([name]) => name)
}

// Revalidate even our own log lines on export. Plugins can print arbitrary text.
export function hostExit(input) {
  const status = exitStatus(input?.code, input?.signal)
  if (!status || !uint(input.at) || input.at > 8.64e15 || !uint(input.pid) || !uint(input.durationMs)) return
  const result = { at: input.at, pid: input.pid, durationMs: input.durationMs, ...status }
  if (typeof input.electronNode === 'boolean') result.electronNode = input.electronNode
  if (uint(input.freeBytes) && uint(input.totalBytes)) Object.assign(result, { freeBytes: input.freeBytes, totalBytes: input.totalBytes })
  if (Array.isArray(input.stderrIndicators)) {
    result.stderrIndicators = markers.map(([name]) => name).filter(name => input.stderrIndicators.includes(name))
  }
  result.sample = memorySample(input.sample)
  return result
}

export function watchHost(child, product, stopping, stderr = () => '') {
  const started = performance.now()
  let sample
  child.once('exit', (code, signal) => {
    try {
      if (stopping()) return
      const event = hostExit({ at: Date.now(), pid: child.pid, durationMs: Math.round(performance.now() - started),
        code, signal, electronNode: product.electronNode, freeBytes: freemem(), totalBytes: totalmem(), sample,
        stderrIndicators: indicators(stderr()) })
      if (event) product.onLog?.(EXIT + JSON.stringify(event) + '\n')
    } catch { /* The official exit handling must always run. */ }
  })
  return message => {
    if (message?.type !== SAMPLE) return false
    sample = memorySample(message.sample) ?? sample
    return true
  }
}
