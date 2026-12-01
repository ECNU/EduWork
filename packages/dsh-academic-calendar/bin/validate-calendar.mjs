#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectDataset } from '../lib/model.js'

const USAGE = [
  'Usage: eduwork-validate-academic-calendar [--json] [--strict] <calendar.json> [...]',
  '',
  'Validate one or more academic-calendar (schemaVersion 2) JSON files.',
  '',
  'Options:',
  '  --json    Print machine-readable JSON output',
  '  --strict  Treat maintainer warnings as errors (exit code 1)',
  '  -h, --help  Show this help message',
].join('\n')

function parseCliArgs(argv) {
  let json = false
  let strict = false
  let help = false
  const files = []
  for (const arg of argv) {
    if (arg === '--json') json = true
    else if (arg === '--strict') strict = true
    else if (arg === '-h' || arg === '--help') help = true
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`)
    else files.push(arg)
  }
  return { json, strict, help, files }
}

async function validateFile(filePath, { strict }) {
  const absolute = resolve(filePath)
  let raw
  try {
    raw = await readFile(absolute, 'utf8')
  } catch (error) {
    return {
      file: filePath,
      ok: false,
      errors: [{ path: '$', code: 'read_failed', message: `无法读取文件：${error.message}` }],
      warnings: [],
    }
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (error) {
    return {
      file: filePath,
      ok: false,
      errors: [{ path: '$', code: 'invalid_json', message: `JSON 解析失败：${error.message}` }],
      warnings: [],
    }
  }
  const report = inspectDataset(parsed)
  const ok = report.ok && (!strict || report.warnings.length === 0)
  return { file: filePath, ...report, ok }
}

function formatTextReport(result) {
  const lines = []
  const status = result.ok ? 'OK' : 'FAIL'
  const summary = result.summary
  const meta = summary
    ? [
      summary.institution ? `${summary.institution}` : '',
      summary.academicYear ? `学年 ${summary.academicYear}` : '',
      summary.revision !== null ? `revision ${summary.revision}` : '未设 revision',
      `${summary.terms?.length ?? 0} 学期`,
      `${summary.breaks ?? 0} 假期`,
      `${summary.events ?? 0} 事项`,
    ].filter(Boolean).join(' · ')
    : ''
  lines.push(`[${status}] ${result.file}${meta ? ` (${meta})` : ''}`)
  for (const err of result.errors) {
    lines.push(`  ERROR ${err.path}: ${err.message}`)
    if (err.hint) lines.push(`        提示: ${err.hint}`)
  }
  for (const warning of result.warnings) {
    lines.push(`  WARN  ${warning.path}: ${warning.message}`)
  }
  return lines.join('\n')
}

export async function runCli(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseCliArgs(argv)
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}\n`)
    return 2
  }
  if (options.help || options.files.length === 0) {
    const stream = options.help ? process.stdout : process.stderr
    stream.write(`${USAGE}\n`)
    return options.help ? 0 : 2
  }
  const results = []
  for (const file of options.files) {
    results.push(await validateFile(file, options))
  }
  const allOk = results.every(item => item.ok)
  if (options.json) {
    process.stdout.write(JSON.stringify({ ok: allOk, strict: options.strict, results }, null, 2) + '\n')
  } else {
    for (const item of results) {
      process.stdout.write(formatTextReport(item) + '\n')
    }
  }
  return allOk ? 0 : 1
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const code = await runCli()
  process.exitCode = code
}
