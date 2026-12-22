// Use the same bounded prompt for both the index and direct file reads.
// Reserve focus hits, then pick representative passages from across the sources.
export function mindmapLimit(detail) {
  return detail === 'overview' ? 24 : detail === 'detailed' ? 84 : 72
}

const chapter = /第[一二三四五六七八九十百〇零两\d]+章|\bchapter\s+\d+/iu
const section = /第[一二三四五六七八九十百〇零两\d]+节|[一二三四五六七八九十]+、|(?:^|[^\d])\d{1,2}[.．、](?=[^\s\d])|\bsection\s+\d+/iu

function priority(item) {
  if (chapter.test(item.content)) return 3
  if (section.test(item.content)) return 2
  if (item.locator !== 'page' && item.heading) return 1
  return 0
}

export function selectMindmapEvidence(candidates, limit) {
  const ordered = candidates.filter(item => item.evidenceId).sort((a,b) =>
    a.path.localeCompare(b.path) || a.pageStart - b.pageStart || a.lineStart - b.lineStart ||
    (a.ordinal ?? 0) - (b.ordinal ?? 0))
  if (ordered.length <= limit) return ordered
  const ranked = [...ordered].sort((a,b) => b.score - a.score)
  const selected = new Set()
  const add = item => selected.add(item.evidenceId)
  const windows = Math.min(54, limit - Math.floor(limit / 4))
  for (let i = 0; i < windows; i++) {
    const start = Math.floor(i * ordered.length / windows)
    const end = Math.floor((i + 1) * ordered.length / windows)
    const choices = ordered.slice(start, end).filter(item => !selected.has(item.evidenceId))
    const best = choices.sort((a,b) => priority(b) - priority(a) || b.score - a.score)[0]
    if (best) add(best)
  }
  // Continue numbered explanations that crossed a PDF page break. Reserve
  // at least half of the remaining slots for the highest scoring focus hits.
  const numbers = item => [...item.content.matchAll(/(?:^|[^\d])(\d{1,2})[.．、](?=[^\s\d])/g)].map(m => Number(m[1]))
  for (let i = 1; i < ordered.length && selected.size < limit - Math.ceil(limit / 8); i++) {
    const prev = ordered[i-1], next = ordered[i]
    if (!selected.has(prev.evidenceId) || prev.path !== next.path || prev.locator !== 'page' || next.pageStart !== prev.pageStart + 1) continue
    const last = numbers(prev).at(-1)
    if (last && numbers(next)[0] === last + 1) add(next)
  }
  for (const item of ranked) {
    if (selected.size >= limit) break
    add(item)
  }
  return ordered.filter(item => selected.has(item.evidenceId))
}

// Keep the model-visible excerpt contiguous and attached to its original page.
// A heading near the end of a page should not disappear when we share the budget.
export function mindmapExcerpt(item, length) {
  const text = String(item.content ?? '')
  if (text.length <= length) return text
  let offset = text.search(chapter)
  if (offset < 0) offset = text.search(section)
  const start = Math.max(0, Math.min(text.length - length, offset - 48))
  return text.slice(start, start + length)
}

// Only validate freshly generated maps, after unknown or stale citations were removed.
// A legacy map remains readable even if it has never stored descriptions or sources.
export function mindmapSummary(nodes) {
  const parents = new Set(nodes.map(node => node.parentId))
  const leaves = nodes.filter(node => !parents.has(node.id))
  const explained = leaves.filter(node => node.body?.trim() && node.body.trim() !== node.label.trim())
  const grounded = explained.filter(node => node.evidenceIds.length)
  if (!grounded.length) throw new Error('思维导图缺少同时包含简述和可核验来源的知识点，已保留草稿。请按资料补充知识点简述和对应来源后重试。')
  const missing = leaves.length - grounded.length
  return '思维导图已保存在 Studio。共 ' + leaves.length + ' 个末级节点，其中 ' + grounded.length +
    ' 个有简述和来源。' + (missing ? '另有 ' + missing + ' 个缺少简述或来源，请明确说明。' : '') +
    '只依据选取的资料片段，不能据此认定已覆盖全文。'
}
