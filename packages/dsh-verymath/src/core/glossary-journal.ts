import { dirname, join } from 'node:path'
import type { GlossaryTerm } from './glossary.ts'

const HEADER = '# 修改记录\n\n| 序号 | 时间 | 操作 | 术语 (en) | 修改详情 |\n|------|------|------|-----------|----------|\n'
function cell(value: unknown): string {
  return JSON.stringify(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;').replace(/[\r\n]/g, ' ')
}

/** Shared panel/tool journal. The caller supplies its own permission-aware file API. */
export async function recordGlossaryChanges(path: string, before: readonly GlossaryTerm[], after: readonly GlossaryTerm[], io: {
  read(path: string): Promise<string>
  write(path: string, text: string): Promise<void>
  withLock<T>(path: string, task: () => Promise<T>): Promise<T>
}): Promise<string[]> {
  const warnings = ['JSON 已保存。Excel 不会自动覆盖；如需更新，请运行官方 glossary_export.py。']
  const previous = new Map(before.map(term => [term.term_id, term]))
  const next = new Map(after.map(term => [term.term_id, term]))
  const rows: string[] = []
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const a = previous.get(id); const b = next.get(id)
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    const term = b ?? a!
    rows.push(`| ${term.idx ?? ''} | ${new Date().toISOString()} | ${!a ? '新增' : !b ? '删除' : '修改'} | ${cell(term.en)} | ${cell({ before: a ?? null, after: b ?? null })} |`)
  }
  if (!rows.length) return warnings
  try {
    const logPath = join(dirname(path), '修改记录.md')
    await io.withLock(logPath, async () => {
      let log
      try { log = await io.read(logPath) } catch (error) {
        if (!['ENOENT', 'FS_NOT_FOUND'].includes(String((error as { code?: string }).code))) throw error
        log = HEADER
      }
      await io.write(logPath, log + '\n' + rows.join('\n') + '\n')
    })
  } catch {
    warnings.push('JSON 已保存，但修改记录未能写入。请检查同目录修改记录.md 的读写权限。')
  }
  return warnings
}
