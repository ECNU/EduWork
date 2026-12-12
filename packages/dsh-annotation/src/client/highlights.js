import { annotations, closingMessage } from './draft.js'
import { extractSentAnnotations } from './sent.js'

const UI_ATTR = 'data-eduwork-annotation-ui'
const MARKER_ATTR = 'data-eduwork-annotation-marker'
const STYLE_ATTR = 'data-eduwork-annotation-highlights'
export const HIGHLIGHT_NAME = 'eduwork-annotation'
export const ACTIVE_HIGHLIGHT_NAME = 'eduwork-annotation-active'

const SHOW_ELEMENT = 1
const SHOW_TEXT = 4
const FILTER_ACCEPT = 1
const FILTER_REJECT = 2
const FILTER_SKIP = 3

const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE'])
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY',
  'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
])
const SCROLL_OVERFLOW = new Set(['auto', 'scroll', 'overlay'])
const CLIP_OVERFLOW = new Set(['auto', 'scroll', 'overlay', 'hidden', 'clip'])

const HIGHLIGHT_CSS = [
  ':root {',
  '  --eduwork-hl-bg: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 14%, transparent);',
  '  --eduwork-hl-line: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 46%, transparent);',
  '  --eduwork-hl-active-bg: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 26%, transparent);',
  '  --eduwork-hl-active-line: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 84%, transparent);',
  '}',
  'body[data-ds-dark-theme] {',
  '  --eduwork-hl-bg: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 28%, transparent);',
  '  --eduwork-hl-line: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 74%, transparent);',
  '  --eduwork-hl-active-bg: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 44%, transparent);',
  '  --eduwork-hl-active-line: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 96%, transparent);',
  '}',
  `::highlight(${HIGHLIGHT_NAME}) {`,
  '  background-color: rgba(155, 28, 49, 0.14);',
  '  background-color: var(--eduwork-hl-bg);',
  '  text-decoration: underline solid rgba(155, 28, 49, 0.46);',
  '  text-decoration: underline solid var(--eduwork-hl-line);',
  '  text-underline-offset: 2px;',
  '  text-decoration-thickness: 1.5px;',
  '}',
  `::highlight(${ACTIVE_HIGHLIGHT_NAME}) {`,
  '  background-color: rgba(155, 28, 49, 0.26);',
  '  background-color: var(--eduwork-hl-active-bg);',
  '  text-decoration: underline solid rgba(155, 28, 49, 0.84);',
  '  text-decoration: underline solid var(--eduwork-hl-active-line);',
  '  text-underline-offset: 2px;',
  '  text-decoration-thickness: 2px;',
  '}',
  '[data-chat-node-key][data-eduwork-highlight-hover="true"] {',
  '  cursor: pointer;',
  '}',
  '[data-composer-chip="eduwork-annotation"] {',
  '  display: inline-flex;',
  '  align-items: center;',
  '  margin: 0 2px;',
  '  padding: 1px 6px;',
  '  border-radius: 6px;',
  '  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 24%, transparent);',
  '  background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 8%, transparent);',
  '  font-variant-numeric: tabular-nums;',
  '  transition: background-color 120ms ease, border-color 120ms ease;',
  '}',
  '[data-composer-chip="eduwork-annotation"]:hover {',
  '  background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 14%, transparent);',
  '  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 42%, transparent);',
  '}',
  'body[data-ds-dark-theme] [data-composer-chip="eduwork-annotation"] {',
  '  background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 16%, transparent);',
  '  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #d95d70)) 36%, transparent);',
  '}',
].join('\n')

function cleanText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\uE100-\uE11D\uFFFC]/gu, '').trim()
}

function collapseSpaces(text) {
  return cleanText(text).replace(/\s+/gu, ' ')
}

function isSkippedElement(element) {
  if (!element) return false
  if (typeof element.hasAttribute === 'function' && element.hasAttribute(UI_ATTR)) return true
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : ''
  return SKIP_TAGS.has(tag)
}

function isBlockElement(element) {
  const tag = typeof element?.tagName === 'string' ? element.tagName.toUpperCase() : ''
  return BLOCK_TAGS.has(tag)
}

function closestBlock(node, stopRoot) {
  let current = node?.parentElement ?? node?.parentNode ?? null
  while (current && current !== stopRoot) {
    if (isBlockElement(current)) return current
    current = current.parentElement ?? current.parentNode ?? null
  }
  return stopRoot
}

// Read-only DOM traversal over text nodes inside a single Chat row. Never mutates
// text nodes, attributes, or Markdown/React structure.
export function collectTextSegments(root) {
  if (!root) return { segments: [], text: '' }
  const doc = root.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const segments = []
  let offset = 0
  let pendingBreak = false
  let previousBlock = null

  const pushText = node => {
    const value = typeof node.data === 'string' ? node.data : (node.nodeValue ?? '')
    if (!value) return
    const block = closestBlock(node, root)
    const breakBefore = segments.length > 0 && (pendingBreak || (previousBlock !== null && block !== previousBlock))
    segments.push({ node, start: offset, end: offset + value.length, breakBefore })
    offset += value.length
    previousBlock = block
    pendingBreak = false
  }

  if (doc && typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(root, SHOW_ELEMENT | SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === 1) {
          if (isSkippedElement(node)) return FILTER_REJECT
          const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
          if (tag === 'BR' || BLOCK_TAGS.has(tag)) pendingBreak = true
          return FILTER_SKIP
        }
        if (node.nodeType === 3) {
          return (node.data ?? node.nodeValue ?? '').length > 0 ? FILTER_ACCEPT : FILTER_SKIP
        }
        return FILTER_SKIP
      },
    })
    let current = walker.nextNode()
    while (current) {
      pushText(current)
      current = walker.nextNode()
    }
  } else {
    const visit = node => {
      if (!node) return
      if (node.nodeType === 1) {
        if (node !== root && isSkippedElement(node)) return
        const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
        if (node !== root && (tag === 'BR' || BLOCK_TAGS.has(tag))) pendingBreak = true
        for (const child of node.childNodes ?? []) visit(child)
        if (node !== root && BLOCK_TAGS.has(tag)) pendingBreak = true
      } else if (node.nodeType === 3) {
        pushText(node)
      }
    }
    visit(root)
  }

  return { segments, text: segments.map(seg => seg.node.data ?? seg.node.nodeValue ?? '').join('') }
}

function findAllIndices(haystack, needle) {
  if (!needle) return []
  const matches = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    matches.push({ start: idx, end: idx + needle.length })
    from = idx + 1
  }
  return matches
}

function buildCanonicalMap(segments) {
  const chars = []
  const rawStarts = []
  const rawEnds = []

  const pushSpace = (rawStart, rawEnd) => {
    if (chars.length === 0) return
    if (chars[chars.length - 1] === ' ') {
      if (rawEnd >= 0) rawEnds[rawEnds.length - 1] = rawEnd
      return
    }
    chars.push(' ')
    rawStarts.push(rawStart)
    rawEnds.push(rawEnd)
  }

  for (const seg of segments) {
    if (seg.breakBefore) pushSpace(-1, -1)
    const value = seg.node.data ?? seg.node.nodeValue ?? ''
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i]
      if (/[\uE100-\uE11D\uFFFC]/u.test(ch)) continue
      const rawIdx = seg.start + i
      if (/\s/u.test(ch)) {
        pushSpace(rawIdx, rawIdx + 1)
      } else {
        chars.push(ch)
        rawStarts.push(rawIdx)
        rawEnds.push(rawIdx + 1)
      }
    }
  }
  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop(); rawStarts.pop(); rawEnds.pop()
  }
  return { canon: chars.join(''), rawStarts, rawEnds }
}

function commonSuffixLength(a, b) {
  const max = Math.min(a.length, b.length)
  let count = 0
  while (count < max && a[a.length - 1 - count] === b[b.length - 1 - count]) count += 1
  return count
}

function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length)
  let count = 0
  while (count < max && a[count] === b[count]) count += 1
  return count
}

function scoreContext(text, start, end, context) {
  if (!context || (typeof context.before !== 'string' && typeof context.after !== 'string')) return 0
  let score = 0
  if (typeof context.before === 'string') {
    const windowBefore = text.slice(Math.max(0, start - 400), start)
    const cleanActual = cleanText(windowBefore)
    const cleanExpected = cleanText(context.before)
    if (cleanExpected === '') {
      if (cleanActual === '') score += 2
    } else {
      const normActual = collapseSpaces(windowBefore)
      const normExpected = collapseSpaces(context.before)
      score += commonSuffixLength(cleanActual, cleanExpected) * 2
      score += commonSuffixLength(normActual, normExpected) * 3
      if (normExpected.length > 0 && normActual.endsWith(normExpected)) score += 32
    }
  }
  if (typeof context.after === 'string') {
    const windowAfter = text.slice(end, Math.min(text.length, end + 400))
    const cleanActual = cleanText(windowAfter)
    const cleanExpected = cleanText(context.after)
    if (cleanExpected === '') {
      if (cleanActual === '') score += 2
    } else {
      const normActual = collapseSpaces(windowAfter)
      const normExpected = collapseSpaces(context.after)
      score += commonPrefixLength(cleanActual, cleanExpected) * 2
      score += commonPrefixLength(normActual, normExpected) * 3
      if (normExpected.length > 0 && normActual.startsWith(normExpected)) score += 32
    }
  }
  return score
}

function locatePoint(segments, offset, isEnd) {
  for (const seg of segments) {
    if (isEnd ? (offset > seg.start && offset <= seg.end) : (offset >= seg.start && offset < seg.end)) {
      return { node: seg.node, offset: offset - seg.start }
    }
  }
  return null
}

function rangeFromOffsets(doc, segments, start, end) {
  if (!doc || typeof doc.createRange !== 'function') return null
  const begin = locatePoint(segments, start, false)
  const finish = locatePoint(segments, end, true)
  if (!begin || !finish) return null
  const range = doc.createRange()
  range.setStart(begin.node, begin.offset)
  range.setEnd(finish.node, finish.offset)
  return range
}

export function anchorQuote(row, item, options = {}) {
  if (!row || !item || typeof item.quote !== 'string') return null
  const cleaned = cleanText(item.quote)
  if (cleaned === '') return null
  const index = options.index ?? collectTextSegments(row)
  const { segments, text } = index
  if (segments.length === 0) return null

  let candidates = findAllIndices(text, item.quote)
  if (candidates.length === 0 && cleaned !== item.quote) {
    candidates = findAllIndices(text, cleaned)
  }
  if (candidates.length === 0) {
    const normQuote = collapseSpaces(item.quote)
    if (normQuote !== '') {
      const canonical = index.canonical ?? (index.canonical = buildCanonicalMap(segments))
      const normMatches = findAllIndices(canonical.canon, normQuote)
      const seen = new Set()
      for (const match of normMatches) {
        let rawStart = -1
        let rawEnd = -1
        for (let k = match.start; k < match.end; k += 1) {
          if (canonical.rawStarts[k] >= 0) { rawStart = canonical.rawStarts[k]; break }
        }
        for (let k = match.end - 1; k >= match.start; k -= 1) {
          if (canonical.rawEnds[k] >= 0) { rawEnd = canonical.rawEnds[k]; break }
        }
        if (rawStart >= 0 && rawEnd > rawStart) {
          const spanKey = `${rawStart}:${rawEnd}`
          if (!seen.has(spanKey)) {
            seen.add(spanKey)
            candidates.push({ start: rawStart, end: rawEnd })
          }
        }
      }
    }
  }
  if (candidates.length === 0) return null

  const usedSpans = options.usedSpans
  const scored = candidates.map(candidate => ({
    ...candidate,
    score: candidates.length === 1 ? 0 : scoreContext(text, candidate.start, candidate.end, item.context),
  }))

  let best = scored[0]
  for (let i = 1; i < scored.length; i += 1) {
    const candidate = scored[i]
    if (candidate.score > best.score) {
      best = candidate
    } else if (candidate.score === best.score && usedSpans) {
      const bestUsed = usedSpans.has(`${best.start}:${best.end}`)
      const candUsed = usedSpans.has(`${candidate.start}:${candidate.end}`)
      if (bestUsed && !candUsed) best = candidate
    }
  }

  const doc = row.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const range = rangeFromOffsets(doc, segments, best.start, best.end)
  if (!range) return null
  usedSpans?.add(`${best.start}:${best.end}`)
  return { range, start: best.start, end: best.end, score: best.score }
}

// Iterate DSH Chat snapshots regardless of whether `chat.nodes` is a Map (tests)
// or the live ChatSnapshot facade (`order` + `nodes.get` + `nodes.values`, no `.entries()`).
function chatNodeEntries(chat) {
  if (!chat?.nodes) return []
  if (typeof chat.nodes.entries === 'function') {
    return Array.from(chat.nodes.entries())
  }
  const seen = new Set()
  const out = []
  if (Array.isArray(chat.order) && typeof chat.nodes.get === 'function') {
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (!node) continue
      const nodeKey = node.key ?? key
      if (seen.has(nodeKey)) continue
      seen.add(nodeKey)
      out.push([nodeKey, node])
    }
  }
  if (typeof chat.nodes.values === 'function') {
    let fallbackIndex = 0
    for (const node of chat.nodes.values()) {
      if (!node) continue
      const nodeKey = node.key ?? `node:${++fallbackIndex}`
      if (seen.has(nodeKey)) continue
      seen.add(nodeKey)
      out.push([nodeKey, node])
    }
  }
  return out
}

// Resolve an assistant messageId to its mounted Chat node key via DSH's public
// Chat snapshot. Never guess across arbitrary rows when chat data is absent.
export function messageRowKeys(chat) {
  const keys = new Map()
  if (!chat?.nodes) return keys
  for (const [nodeKey, node] of chatNodeEntries(chat)) {
    if (node?.kind !== 'assistant-step' || node.data?.status !== 'settled') continue
    const messageId = node.data.finalNode?.messageId
    if (!messageId) continue
    const preferred = closingMessage(chat, node.data.turn) === messageId
    if (preferred || !keys.has(messageId)) keys.set(messageId, nodeKey)
  }
  return keys
}

export function collectSessionAnnotations(chat, occurrences, sessionId) {
  const items = []
  for (const item of annotations(occurrences ?? [])) {
    const origin = item.annotation.origin
    if (!origin?.messageId || (origin.sessionId && sessionId && origin.sessionId !== sessionId)) continue
    items.push({
      id: `pending:${item.occurrenceId}`,
      kind: 'pending',
      number: item.number,
      quote: item.annotation.quote,
      note: item.annotation.note,
      origin,
      context: item.annotation.context,
      occurrenceId: item.occurrenceId,
      ref: item.ref,
      entry: item,
    })
  }
  if (chat?.nodes) {
    for (const [userKey, node] of chatNodeEntries(chat)) {
      if (node?.kind !== 'user' && node?.kind !== 'steering') continue
      const texts = Array.isArray(node.data?.content)
        ? node.data.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
        : (typeof node.data?.text === 'string' ? [node.data.text] : [])
      let sentOffset = 0
      for (const raw of texts) {
        const extracted = extractSentAnnotations(raw)
        for (const entry of extracted) {
          sentOffset += 1
          const source = entry.source
          if (!source?.messageId) continue
          if (source.sessionId && sessionId && source.sessionId !== sessionId) continue
          items.push({
            id: `sent:${userKey}:${sentOffset}`,
            kind: 'sent',
            number: entry.index,
            quote: entry.quote,
            note: entry.note,
            origin: { sessionId: source.sessionId ?? sessionId, messageId: source.messageId },
            context: entry.context,
            userKey,
          })
        }
      }
    }
  }
  return items
}

export function findSessionRoot(marker) {
  if (!marker) return typeof document !== 'undefined' ? document : null
  if (typeof marker.closest === 'function') {
    const sessionContainer = marker.closest('[data-conversation-session]')
    if (sessionContainer) return sessionContainer
  }
  let scope = marker.parentElement
  let lastValid = null
  while (scope) {
    const markers = typeof scope.querySelectorAll === 'function' ? scope.querySelectorAll(`[${MARKER_ATTR}]`).length : 1
    if (markers > 1) break
    lastValid = scope
    if (typeof scope.querySelector === 'function' && scope.querySelector('[data-chat-node-key]')) return scope
    scope = scope.parentElement
  }
  return lastValid ?? marker.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
}

export function findRowElement(sessionRoot, nodeKey) {
  if (!sessionRoot || !nodeKey || typeof sessionRoot.querySelectorAll !== 'function') return null
  for (const row of sessionRoot.querySelectorAll('[data-chat-node-key]')) {
    if (row.getAttribute('data-chat-node-key') === nodeKey) return row
  }
  return null
}

export function resolveSessionAnchors(sessionRoot, chat, items) {
  const rowKeys = messageRowKeys(chat)
  const resolved = []
  const byRow = new Map()

  for (const item of items) {
    const messageId = item.origin?.messageId
    if (!messageId) continue
    const nodeKey = rowKeys.get(messageId)
    if (!nodeKey) continue
    let bucket = byRow.get(nodeKey)
    if (!bucket) {
      const row = findRowElement(sessionRoot, nodeKey)
      bucket = { row, index: row ? collectTextSegments(row) : null, usedSpans: new Set() }
      byRow.set(nodeKey, bucket)
    }
    if (!bucket.row || !bucket.index) continue
    const anchored = anchorQuote(bucket.row, item, { index: bucket.index, usedSpans: bucket.usedSpans })
    if (!anchored) continue
    resolved.push({ item, nodeKey, row: bucket.row, ...anchored })
  }
  return resolved
}

export function supportsCustomHighlights(win = typeof window !== 'undefined' ? window : globalThis) {
  return typeof win?.CSS !== 'undefined' && win.CSS?.highlights != null && typeof win.Highlight === 'function'
}

function ensureHighlightStyle(doc) {
  if (!doc?.head || typeof doc.querySelector !== 'function') return
  if (doc.querySelector(`style[${STYLE_ATTR}]`)) return
  const style = doc.createElement('style')
  style.setAttribute(STYLE_ATTR, 'true')
  style.textContent = HIGHLIGHT_CSS
  doc.head.appendChild(style)
}

function removeHighlightStyle(doc) {
  if (!doc || typeof doc.querySelector !== 'function') return
  doc.querySelector(`style[${STYLE_ATTR}]`)?.remove()
}

// Document-global registry so concurrent sessions (e.g. main chat + side chat)
// merge their Highlight ranges cleanly without overwriting each other.
export function createHighlightRegistry(win = typeof window !== 'undefined' ? window : globalThis, doc = typeof document !== 'undefined' ? document : null) {
  const sessions = new Map()

  const flush = () => {
    if (!supportsCustomHighlights(win)) return false
    const allNormal = []
    const allActive = []
    let keepStyle = false
    for (const entry of sessions.values()) {
      if (entry.keepStyle) keepStyle = true
      for (const range of entry.normal) allNormal.push(range)
      for (const range of entry.active) allActive.push(range)
    }
    try {
      if (allNormal.length === 0 && allActive.length === 0) {
        win.CSS.highlights.delete(HIGHLIGHT_NAME)
        win.CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME)
        if (keepStyle) ensureHighlightStyle(doc)
        else if (sessions.size === 0) removeHighlightStyle(doc)
        return true
      }
      ensureHighlightStyle(doc)
      if (allNormal.length > 0) {
        const normal = new win.Highlight(...allNormal)
        normal.priority = 1
        win.CSS.highlights.set(HIGHLIGHT_NAME, normal)
      } else {
        win.CSS.highlights.delete(HIGHLIGHT_NAME)
      }
      if (allActive.length > 0) {
        const active = new win.Highlight(...allActive)
        active.priority = 2
        win.CSS.highlights.set(ACTIVE_HIGHLIGHT_NAME, active)
      } else {
        win.CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME)
      }
      return true
    } catch {
      return false
    }
  }

  const flushActive = () => {
    if (!supportsCustomHighlights(win)) return false
    const allActive = []
    for (const entry of sessions.values()) {
      for (const range of entry.active) allActive.push(range)
    }
    try {
      if (allActive.length > 0) {
        ensureHighlightStyle(doc)
        const active = new win.Highlight(...allActive)
        active.priority = 2
        win.CSS.highlights.set(ACTIVE_HIGHLIGHT_NAME, active)
      } else {
        win.CSS.highlights.delete(ACTIVE_HIGHLIGHT_NAME)
      }
      return true
    } catch {
      return false
    }
  }

  return {
    update(ownerId, normal, active, keepStyle = false) {
      if (normal.length === 0 && active.length === 0 && !keepStyle) sessions.delete(ownerId)
      else sessions.set(ownerId, { normal, active, keepStyle })
      return flush()
    },
    updateActive(ownerId, active) {
      const existing = sessions.get(ownerId)
      if (!existing) {
        if (active.length === 0) return supportsCustomHighlights(win)
        sessions.set(ownerId, { normal: [], active, keepStyle: false })
        return flushActive()
      }
      existing.active = active
      if (existing.normal.length === 0 && existing.active.length === 0 && !existing.keepStyle) {
        sessions.delete(ownerId)
        return flush()
      }
      return flushActive()
    },
    clear(ownerId) {
      sessions.delete(ownerId)
      flush()
    },
    size: () => sessions.size,
  }
}

const sharedRegistries = new WeakMap()
export function getSharedHighlightRegistry(win = typeof window !== 'undefined' ? window : globalThis, doc = typeof document !== 'undefined' ? document : null) {
  if (!win || typeof win !== 'object') return createHighlightRegistry(win, doc)
  let registry = sharedRegistries.get(win)
  if (!registry) {
    registry = createHighlightRegistry(win, doc)
    sharedRegistries.set(win, registry)
  }
  return registry
}

function getComputed(element, win) {
  if (!element || typeof win?.getComputedStyle !== 'function') return null
  try { return win.getComputedStyle(element) } catch { return null }
}

function findScrollContainer(element, win) {
  let current = element?.parentElement ?? null
  while (current && current !== element.ownerDocument?.body && current !== element.ownerDocument?.documentElement) {
    const style = getComputed(current, win)
    if (style && SCROLL_OVERFLOW.has(style.overflowY) && current.scrollHeight > current.clientHeight + 1) {
      return current
    }
    current = current.parentElement
  }
  return null
}

function intersectRect(a, b) {
  const left = Math.max(a.left, b.left)
  const top = Math.max(a.top, b.top)
  const right = Math.min(a.right, b.right)
  const bottom = Math.min(a.bottom, b.bottom)
  return right > left && bottom > top ? { left, top, right, bottom, width: right - left, height: bottom - top } : null
}

function rectsOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function computeClipRect(row, sessionRoot, win = typeof window !== 'undefined' ? window : globalThis) {
  const width = win?.innerWidth ?? 1024
  const height = win?.innerHeight ?? 768
  const doc = row?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  let topInset = 0
  if (doc?.documentElement && typeof win?.getComputedStyle === 'function') {
    const computed = win.getComputedStyle(doc.documentElement)
    for (const prop of ['--dsh-frame-overlay-top', '--dsh-windows-titlebar-height']) {
      const parsed = Number.parseFloat(computed.getPropertyValue(prop))
      if (Number.isFinite(parsed) && parsed > topInset) topInset = parsed
    }
  }
  if (doc && typeof doc.querySelectorAll === 'function') {
    for (const drag of doc.querySelectorAll('[data-window-drag-region]')) {
      const rect = drag.getBoundingClientRect?.()
      if (rect && rect.height > 0 && rect.top <= 4 && rect.bottom < height * 0.35) {
        topInset = Math.max(topInset, rect.bottom)
      }
    }
  }
  let clip = { left: 0, top: topInset, right: width, bottom: height, width, height: Math.max(0, height - topInset) }
  let current = row?.parentElement ?? null
  while (current && current !== doc?.documentElement) {
    const style = getComputed(current, win)
    if (style && (CLIP_OVERFLOW.has(style.overflowY) || CLIP_OVERFLOW.has(style.overflowX))) {
      const rect = current.getBoundingClientRect?.()
      if (rect && rect.width > 0 && rect.height > 0) {
        clip = intersectRect(clip, rect)
        if (!clip) return null
      }
    }
    if (current === sessionRoot) break
    current = current.parentElement
  }
  return clip
}

function collectInputExclusions(sessionRoot) {
  const exclusions = []
  if (!sessionRoot || typeof sessionRoot.querySelectorAll !== 'function') return exclusions
  for (const el of sessionRoot.querySelectorAll('[contenteditable="true"], textarea, input')) {
    if (typeof el.closest === 'function' && el.closest(`[${UI_ATTR}]`)) continue
    const rect = el.getBoundingClientRect?.()
    if (rect && rect.width > 0 && rect.height > 0) exclusions.push(rect)
  }
  return exclusions
}

const BADGE_WIDTH = 14
const BADGE_HEIGHT = 14

function rangeCodeContext(range) {
  const toEl = node => (node?.nodeType === 1 ? node : node?.parentElement ?? null)
  const endEl = toEl(range?.endContainer)
  const startEl = toEl(range?.startContainer)
  const pre = endEl?.closest?.('pre') ?? startEl?.closest?.('pre') ?? null
  if (pre) return { kind: 'pre', container: pre }
  const code = endEl?.closest?.('code') ?? startEl?.closest?.('code') ?? null
  if (code) return { kind: 'code', container: code }
  return { kind: 'prose', container: null }
}

export function isAnchorLive(anchor) {
  if (!anchor?.row || anchor.row.isConnected === false) return false
  const range = anchor.range
  if (range?.collapsed === true) return false
  for (const boundary of [range?.startContainer, range?.endContainer]) {
    if (boundary != null) {
      if (boundary.isConnected === false) return false
      if (typeof anchor.row.contains === 'function' && !anchor.row.contains(boundary)) return false
    }
  }
  return true
}

function isOwnAnnotationNode(node) {
  if (!node) return false
  const el = node.nodeType === 1 ? node : node.parentElement
  return Boolean(el?.closest?.(`[${UI_ATTR}], [${STYLE_ATTR}]`))
}

function closestRowKey(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement
  return el?.closest?.('[data-chat-node-key]')?.getAttribute?.('data-chat-node-key') ?? null
}

function nodeCarriesWatchedRow(node, watchedKeys) {
  if (!node || node.nodeType !== 1 || !watchedKeys || watchedKeys.size === 0) return false
  const direct = node.getAttribute?.('data-chat-node-key')
  if (direct) return watchedKeys.has(direct)
  if (typeof node.querySelectorAll === 'function') {
    for (const child of node.querySelectorAll('[data-chat-node-key]')) {
      const key = child.getAttribute?.('data-chat-node-key')
      if (key && watchedKeys.has(key)) return true
    }
  }
  return false
}

// Classify DOM mutations inside the session container without walking text:
// - 'resolve': an annotated row was mounted, unmounted, replaced, recycled, or mutated internally.
// - 'relayout': unrelated DOM changed (e.g. non-annotated virtual rows), so geometry alone updates.
// - 'ignore': only the annotation plugin's own overlay/style nodes changed.
export function classifyDomMutations(records, watchedKeys) {
  let needsRelayout = false
  for (const record of records ?? []) {
    if (isOwnAnnotationNode(record.target)) continue
    if (record.type === 'attributes') {
      const nextKey = record.target?.getAttribute?.('data-chat-node-key')
      if ((nextKey && watchedKeys?.has(nextKey)) || (record.oldValue && watchedKeys?.has(record.oldValue))) {
        return 'resolve'
      }
      continue
    }
    if (record.type === 'childList') {
      const changed = [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])]
      if (changed.length > 0 && changed.every(isOwnAnnotationNode)) continue
      if (changed.some(node => nodeCarriesWatchedRow(node, watchedKeys))) {
        return 'resolve'
      }
    }
    const key = closestRowKey(record.target)
    if (key && watchedKeys?.has(key)) {
      return 'resolve'
    }
    needsRelayout = true
  }
  return needsRelayout ? 'relayout' : 'ignore'
}

// Accepts either precomputed `{ anchor, rects }` hit-test records (zero reflow
// during pointermove) or raw resolved anchors (calling `range.getClientRects`).
export function findAnchorAtPoint(entries, clientX, clientY) {
  if (!Array.isArray(entries) || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null
  for (const entry of entries) {
    const anchor = entry?.anchor ?? entry
    if (!isAnchorLive(anchor)) continue
    const rects = Array.isArray(entry?.rects) ? entry.rects : Array.from(anchor.range?.getClientRects?.() ?? [])
    for (const rect of rects) {
      if (rect.width <= 0.5 || rect.height <= 0.5) continue
      if (clientX >= rect.left - 1 && clientX <= rect.right + 1 && clientY >= rect.top - 1 && clientY <= rect.bottom + 1) {
        return anchor
      }
    }
  }
  return null
}

export function createLayoutCache() {
  return { rowClips: new Map(), exclusions: null }
}

export function layoutOverlay(resolvedAnchors, activeIds, sessionRoot, includeFallbackRects, win = typeof window !== 'undefined' ? window : globalThis, cache = null) {
  const badges = []
  const fallbackRects = []
  const hitRects = []
  const rowClips = cache?.rowClips ?? new Map()
  let exclusions = cache?.exclusions ?? null
  if (!exclusions) {
    exclusions = collectInputExclusions(sessionRoot)
    if (cache) cache.exclusions = exclusions
  }

  const clipFor = row => {
    if (rowClips.has(row)) return rowClips.get(row)
    const clip = computeClipRect(row, sessionRoot, win)
    rowClips.set(row, clip)
    return clip
  }

  for (const anchor of resolvedAnchors) {
    if (!isAnchorLive(anchor)) continue
    const clip = clipFor(anchor.row)
    if (!clip) continue
    const rawRects = Array.from(anchor.range.getClientRects?.() ?? []).filter(r => r.width > 0.5 && r.height > 0.5)
    if (rawRects.length === 0) continue
    const isActive = activeIds.has(anchor.item.id)

    const clippedRects = []
    for (const rect of rawRects) {
      const clipped = intersectRect(rect, clip)
      if (!clipped || clipped.width < 1 || clipped.height < 1) continue
      if (exclusions.some(ex => rectsOverlap(clipped, ex))) continue
      clippedRects.push(clipped)
      if (includeFallbackRects) {
        fallbackRects.push({
          key: `${anchor.item.id}:${Math.round(clipped.left)}:${Math.round(clipped.top)}:${Math.round(clipped.width)}`,
          id: anchor.item.id,
          active: isActive,
          left: clipped.left,
          top: clipped.top,
          width: clipped.width,
          height: clipped.height,
        })
      }
    }
    if (clippedRects.length > 0) hitRects.push({ anchor, rects: clippedRects })

    const visibleRects = rawRects.filter(r => {
      const midY = r.top + r.height / 2
      return midY >= clip.top + 2 && midY <= clip.bottom - 2 && r.right >= clip.left && r.left <= clip.right
    })
    if (visibleRects.length === 0) continue
    const endRect = visibleRects[visibleRects.length - 1]
    const codeCtx = rangeCodeContext(anchor.range)
    let maxRight = clip.right
    let minLeft = clip.left
    let targetLeft = endRect.right + 2
    let targetTop = endRect.top - 8

    if (codeCtx.kind === 'pre') {
      const preRect = codeCtx.container.getBoundingClientRect?.()
      if (preRect && preRect.width > 0 && preRect.height > 0) {
        if (endRect.right < preRect.left || endRect.left > preRect.right) continue
        maxRight = Math.min(clip.right, preRect.right)
        minLeft = Math.max(clip.left, preRect.left)
      }
      const isFirstLine = preRect ? (endRect.top - preRect.top) < Math.max(28, endRect.height * 1.6) : true
      targetLeft = endRect.right + 2
      // Line 1 of <pre> sits below generous top padding (no prose line above),
      // so lifting by BADGE_HEIGHT clears code glyphs cleanly; later lines stay compact.
      targetTop = isFirstLine ? endRect.top - BADGE_HEIGHT : endRect.top - 8
    } else if (codeCtx.kind === 'code') {
      // Perch cleanly on the top-right corner of the inline code pill:
      // clears the line above by >=3px while staying above the following CJK glyph.
      targetLeft = endRect.right - 2
      targetTop = endRect.top - 11
    }

    const rawLeft = Math.max(minLeft + 2, Math.min(targetLeft, maxRight - BADGE_WIDTH - 2))
    const rawTop = Math.max(clip.top + 2, Math.min(targetTop, clip.bottom - BADGE_HEIGHT - 2))
    const box = { left: rawLeft, top: rawTop, right: rawLeft + BADGE_WIDTH, bottom: rawTop + BADGE_HEIGHT }
    if (exclusions.some(ex => rectsOverlap(box, ex))) continue

    badges.push({
      id: anchor.item.id,
      item: anchor.item,
      active: isActive,
      left: rawLeft,
      top: rawTop,
      clipRight: maxRight,
      clipBottom: clip.bottom,
      codeKind: codeCtx.kind,
    })
  }

  badges.sort((a, b) => a.top - b.top || a.left - b.left || (a.item.kind === 'pending' ? 0 : 1) - (b.item.kind === 'pending' ? 0 : 1) || a.item.number - b.item.number)
  const placed = []
  for (const badge of badges) {
    let { left, top } = badge
    for (let guard = 0; guard < 8; guard += 1) {
      const collision = placed.find(other => Math.abs(other.top - top) < BADGE_HEIGHT && Math.abs(other.left - left) < BADGE_WIDTH + 3)
      if (!collision) break
      const shifted = collision.left + BADGE_WIDTH + 3
      if (shifted + BADGE_WIDTH <= badge.clipRight - 2) {
        left = shifted
      } else {
        top = Math.min(badge.clipBottom - BADGE_HEIGHT - 2, top + BADGE_HEIGHT + 3)
      }
    }
    placed.push({ ...badge, left, top })
  }

  return { badges: placed, fallbackRects, hitRects }
}

export function scrollToAnchoredRange(row, range, win = typeof window !== 'undefined' ? window : globalThis) {
  if (!row) return false
  const reducedMotion = Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  const behavior = reducedMotion ? 'auto' : 'smooth'
  const scroller = findScrollContainer(row, win)
  const rects = Array.from(range?.getClientRects?.() ?? []).filter(r => r.width > 0.5 && r.height > 0.5)
  const rect = rects[0] ?? range?.getBoundingClientRect?.()
  if (rect && (rect.height > 0 || rect.width > 0)) {
    if (scroller) {
      const scrollerRect = scroller.getBoundingClientRect()
      const targetTop = scroller.scrollTop + (rect.top - scrollerRect.top) - Math.max(48, (scroller.clientHeight - rect.height) * 0.38)
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: Math.max(0, targetTop), behavior })
      else scroller.scrollTop = Math.max(0, targetTop)
      return true
    }
    if (typeof win?.scrollTo === 'function') {
      const targetTop = (win.scrollY ?? 0) + rect.top - Math.max(48, ((win.innerHeight ?? 768) - rect.height) * 0.38)
      win.scrollTo({ top: Math.max(0, targetTop), behavior })
      return true
    }
  }
  if (typeof row.scrollIntoView === 'function') {
    row.scrollIntoView({ behavior, block: 'center' })
    return true
  }
  return false
}
