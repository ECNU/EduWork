import { ANNOTATION_INSTRUCTIONS } from './prompt.js'
import { parseAnnotations, projectAnnotations } from '../protocol.js'

export const SENT_ANNOTATION = 'eduwork.annotation.sent'
const OPEN = '<response-annotation>\n'
const CLOSE = '\n</response-annotation>'
const HEADER = ANNOTATION_INSTRUCTIONS + '\n'
const META_KEY = Symbol.for('eduwork.annotation.sent.meta')

// Keep source/context side-band metadata non-enumerable so matched display data
// retains its exact enumerable/JSON shape for existing callers and equality checks.
function attachMeta(entry, meta) {
  if (!meta) return entry
  Object.defineProperty(entry, META_KEY, { value: meta, enumerable: false, configurable: true })
  return entry
}

export function sentAnnotationMeta(data) {
  if (!data || typeof data !== 'object') return undefined
  const stored = data[META_KEY]
  if (stored) return stored
  if (data.source || data.context) {
    return {
      ...(data.source ? { source: data.source } : {}),
      ...(data.context ? { context: data.context } : {}),
    }
  }
  return undefined
}

// Recognize only our complete wire records. Unknown fields / malformed records
// remain visible as the original text; never hide a prefix independently of its
// valid annotation. DSH owns history, queue, copy and the underlying prompt.
function payload(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).some(key => !['index', 'text', 'comment', 'source'].includes(key))
    || !Number.isSafeInteger(value.index) || value.index < 1
    || typeof value.text !== 'string' || value.text === ''
    || (value.comment !== undefined && typeof value.comment !== 'string')) return undefined
  if (value.source !== undefined && (!value.source || Array.isArray(value.source)
    || typeof value.source !== 'object' || Object.keys(value.source).some(key => key !== 'messageId')
    || typeof value.source.messageId !== 'string' || value.source.messageId === '')) return undefined
  const entry = { index: value.index, quote: value.text, note: value.comment ?? '' }
  if (value.source) attachMeta(entry, { source: { messageId: value.source.messageId } })
  return entry
}

export const sentAnnotationRule = {
  id: SENT_ANNOTATION,
  order: 5,
  match(text, from) {
    // Queue/Steer and clients without the optional Chat decoration seat still
    // use native userText. Keep these surfaces readable through their existing
    // node slot; the decorator removes these records before rendering its body.
    const parsed = parseAnnotations(text)
    const span = parsed?.spans.find(span => span.start >= from)
    if (span) return { id: SENT_ANNOTATION, start: span.start, end: span.end, data: {
      items: parsed.items.slice(span.first, span.first + span.count).map((item, offset) => {
        const entry = { index: span.first + offset + 1, quote: item.text, note: item.comment ?? '' }
        if (item.source || item.context) {
          attachMeta(entry, {
            ...(item.source ? { source: item.source } : {}),
            ...(item.context ? { context: item.context } : {}),
          })
        }
        return entry
      }),
    } }
    for (let open = text.indexOf(OPEN, from); open >= 0; open = text.indexOf(OPEN, open + OPEN.length)) {
      // The codec always writes one JSON line, with tag characters escaped.
      // Do not consume an arbitrary multiline document that happens to use tags.
      const endJSON = text.indexOf('\n', open + OPEN.length)
      if (endJSON < 0 || !text.startsWith(CLOSE, endJSON)) continue
      let data
      try { data = payload(JSON.parse(text.slice(open + OPEN.length, endJSON))) } catch { continue }
      if (!data) continue
      let start = open
      const headerStart = open - HEADER.length
      if (data.index === 1 && headerStart >= from && text.slice(headerStart, open) === HEADER) start = headerStart
      return { id: SENT_ANNOTATION, start, end: endJSON + CLOSE.length, data }
    }
    return undefined
  },
}

export function extractSentAnnotations(text) {
  if (typeof text !== 'string' || text === '') return []
  const parsed = projectAnnotations(text)
  if (parsed) {
    return parsed.items.map((item, index) => ({
      index: index + 1,
      quote: item.text,
      note: item.comment ?? '',
      ...(item.source ? { source: item.source } : {}),
      ...(item.context ? { context: item.context } : {}),
    }))
  }
  const items = []
  let from = 0
  while (from < text.length) {
    const matched = sentAnnotationRule.match(text, from)
    if (!matched) break
    if (matched.data.items) {
      for (const item of matched.data.items) {
        const meta = sentAnnotationMeta(item)
        items.push({ index: item.index, quote: item.quote, note: item.note, ...(meta ?? {}) })
      }
    } else {
      const meta = sentAnnotationMeta(matched.data)
      items.push({ index: matched.data.index, quote: matched.data.quote, note: matched.data.note, ...(meta ?? {}) })
    }
    from = matched.end
  }
  return items
}
