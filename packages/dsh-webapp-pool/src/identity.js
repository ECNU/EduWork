// Match a registered app against a process that is listening on its port.
// Port equality alone is not enough: the process must also prove its identity
// through the project directory or the exact startup command recorded for the
// app. The caller still treats the matched process as read-only.

import { normalize } from 'node:path'

function comparableDirectory(value) {
  let text = String(value || '').replace(/\u0000/g, '').trim()
  if (!text) return ''
  try {
    text = normalize(text)
  } catch {
    return ''
  }
  if (text.length > 3) text = text.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

function comparableCommand(value) {
  const text = String(value || '')
    .replace(/\u0000/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return process.platform === 'win32' ? text.toLowerCase() : text
}

export function matchesRegisteredApp(record, app) {
  if (!record || !app) return false
  if (Number(record.port) !== Number(app.port)) return false
  const recordDirectory = comparableDirectory(record.cwd)
  const appDirectory = comparableDirectory(app.cwd)
  if (recordDirectory && appDirectory && recordDirectory === appDirectory) return true
  const recordCommand = comparableCommand(record.commandLine)
  const appCommand = comparableCommand(app.command)
  return Boolean(recordCommand && appCommand && recordCommand === appCommand)
}

export function findRegisteredAppProcess(records, app) {
  const matches = (Array.isArray(records) ? records : [])
    .filter(record => matchesRegisteredApp(record, app))
  if (matches.length === 0) return null
  const score = record => {
    let result = 0
    if (record.fromSession) result += 2
    if (
      comparableDirectory(record.cwd) &&
      comparableDirectory(record.cwd) === comparableDirectory(app.cwd)
    ) result += 1
    return result
  }
  return matches.slice().sort((left, right) => score(right) - score(left))[0]
}
