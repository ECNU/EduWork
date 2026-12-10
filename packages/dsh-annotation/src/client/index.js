import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import { SOURCE, MAX_NOTE, MAX_LIVE_SNAPSHOT, decode, reference, text } from './reference.js'
import { place } from './position.js'
import { annotations, occurrenceSpan, selectionSource, closingMessage } from './draft.js'
import { fragment } from '../protocol.js'
import { AnnotatedContent } from './history.js'
import { SENT_ANNOTATION, sentAnnotationMeta, sentAnnotationRule } from './sent.js'
import { createSelectionActions } from './selection-actions.js'
import {
  anchorQuote,
  classifyDomMutations,
  collectSessionAnnotations,
  createLayoutCache,
  findAnchorAtPoint,
  findRowElement,
  findSessionRoot,
  getSharedHighlightRegistry,
  isAnchorLive,
  layoutOverlay,
  messageRowKeys,
  resolveSessionAnchors,
  scrollToAnchoredRange,
} from './highlights.js'

export const inject = ['locale']
const h = React.createElement
const NS = 'eduwork.annotation'
const UI = 'data-eduwork-annotation-ui'
const MARKER = 'data-eduwork-annotation-marker'
const PULSE_MS = 1800

const copy = {
  zh: {
    selectedText: '所选文本：', expandQuote: '展开原文', collapseQuote: '收起原文', nativeQuote: '引用文本',
    quote: '批注', notePlaceholder: '添加批注（可选）', add: '加入输入框', cancel: '取消', close: '关闭',
    notePrefix: '批注：', noted: '批注', preview: '引用内容', invalid: '引用内容已损坏。', insertFailed: '当前无法插入引用，请稍后再试。',
    count: '条批注', number: '批注', edit: '编辑', remove: '删除', save: '保存', empty: '暂无待发送批注',
    editFailed: '引用已变化或输入框暂不可编辑。内容已保留，请取消后重新打开，或稍后重试。',
    noteLabel: '批注内容', list: '待发送批注', readonly: '这条引用已不在当前草稿中，仅供查看。',
    finishEdit: '请先保存或取消正在编辑的批注。', selectionActions: '选区操作',
    jumpToSource: '定位原文', pendingKind: '待发送', sentKind: '已发送',
  },
  en: {
    selectedText: 'Selected text:', expandQuote: 'Expand quote', collapseQuote: 'Collapse quote', nativeQuote: 'Quote text',
    quote: 'Annotate', notePlaceholder: 'Add a note (optional)', add: 'Add to message', cancel: 'Cancel', close: 'Close',
    notePrefix: 'Note: ', noted: 'note', preview: 'Quoted text', invalid: 'This quote is damaged.', insertFailed: 'The quote cannot be inserted right now. Try again later.',
    count: 'annotations', number: 'Annotation', edit: 'Edit', remove: 'Delete', save: 'Save', empty: 'No pending annotations',
    editFailed: 'The reference changed or the composer is not editable. Your note is preserved. Cancel and reopen it, or retry later.',
    noteLabel: 'Annotation text', list: 'Pending annotations', readonly: 'This reference is no longer in the current draft and is read-only.',
    finishEdit: 'Save or cancel the current edit before opening another annotation.', selectionActions: 'Selection actions',
    jumpToSource: 'Jump to source', pendingKind: 'pending', sentKind: 'sent',
  },
}

const border = 'var(--dsw-alias-border-l2, #e6e6e6)'
const layer = 'var(--dsw-alias-bg-layer-3, #fff)'
const primary = 'var(--dsw-alias-label-primary, #191919)'
const secondary = 'var(--dsw-alias-label-secondary, #666)'
const accent = 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)))'
const accentInvert = 'var(--dsw-alias-label-primary-inverted, var(--dsw-alias-brand-primary-invert, #fff))'
const card = { position: 'fixed', zIndex: 1000, background: layer, color: primary, border: `1px solid ${border}`, borderRadius: 10, boxShadow: '0 6px 24px rgba(0,0,0,.12)', fontSize: 13 }
const button = filled => ({ border: `1px solid ${filled ? accent : border}`, borderRadius: 7, padding: '5px 10px', background: filled ? accent : 'transparent', color: filled ? accentInvert : primary, cursor: 'pointer', fontSize: 12 })

// Preserve display of messages already sent by the earlier test client.
// Render only a display projection via DSH's public user-text node slot. React
// escapes quote/note strings; no Markdown/HTML parsing or transcript mutation.
// Inline-only elements also fit the official Queue and compact text surfaces.
function SentAnnotation({ node, interactive, t, onJump }) {
  const { index, quote, note } = node.data
  const meta = sentAnnotationMeta(node.data)
  const [expanded, setExpanded] = useState(false)
  const collapsible = interactive && (quote.length > 240 || quote.split('\n').length > 4)
  const collapsed = collapsible && !expanded
  const canJump = Boolean(interactive && onJump && meta?.source?.messageId)
  const jump = () => {
    if (!canJump) return
    onJump({ quote, origin: meta.source, context: meta.context })
  }
  const onCardClick = event => {
    if (!canJump) return
    if (event.target?.closest?.('button')) return
    if (typeof document !== 'undefined' && document.getSelection?.()?.isCollapsed === false) return
    jump()
  }
  return h('span', {
    'data-eduwork-sent-annotation': index,
    'data-eduwork-annotation-jumpable': canJump ? 'true' : undefined,
    onClick: canJump ? onCardClick : undefined,
    style: { display: 'inline-block', verticalAlign: 'top', boxSizing: 'border-box', width: '100%', minWidth: 0,
      margin: '4px 0', padding: '10px 12px', border: `1px solid ${border}`, borderRadius: 10,
      background: layer, color: primary, whiteSpace: 'normal', lineHeight: 1.55, overflowWrap: 'anywhere',
      ...(canJump ? { cursor: 'pointer' } : {}) },
  },
  h('span', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 12, color: secondary, fontWeight: 600 } },
    h('span', null, `${t('number')} ${index}`),
    canJump ? h('button', {
      type: 'button', 'data-eduwork-annotation-jump': '', onClick: event => { event.stopPropagation(); jump() },
      style: { ...button(false), padding: '2px 8px', color: accent, fontWeight: 500 },
    }, t('jumpToSource')) : null),
  h('span', { 'data-annotation-quote': '', style: {
    display: collapsed ? '-webkit-box' : 'block', paddingLeft: 10, borderLeft: `2px solid ${border}`,
    color: secondary, whiteSpace: 'pre-wrap', ...(collapsed ? { WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : {}),
  } }, quote),
  collapsible ? h('button', { type: 'button', 'aria-expanded': expanded, onClick: event => { event.stopPropagation(); setExpanded(value => !value) },
    style: { ...button(false), marginTop: 6 },
  }, t(expanded ? 'collapseQuote' : 'expandQuote')) : null,
  note === '' ? null : h('span', { 'data-annotation-note': '', style: { display: 'block', marginTop: 8, whiteSpace: 'pre-wrap' } }, note))
}

function SentAnnotations(props) {
  const items = props.node.data.items
  return items ? h(React.Fragment, null, ...items.map(item => h(SentAnnotation, {
    ...props, key: item.index, node: { ...props.node, data: item },
  }))) : h(SentAnnotation, props)
}

function createPreviews() {
  const values = new Map()
  const locked = new Set()
  const listeners = new Set()
  const emit = () => { for (const listener of listeners) listener() }
  return {
    get: id => values.get(id),
    isLocked: id => locked.has(id),
    open(id, annotation) {
      if (locked.has(id)) {
        const current = values.get(id)
        if (current) { values.set(id, { ...current, blocked: true }); emit() }
        return false
      }
      values.set(id, annotation); emit(); return true
    },
    lock(id) { locked.add(id); return () => { locked.delete(id) } },
    close(id) { locked.delete(id); if (values.delete(id)) emit() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

// Several sessions can be mounted at once. A selection belongs to the overlay
// whose nearest ancestor containing the selection holds no other overlay.
function ownsSelection(marker, element) {
  let scope = marker?.parentElement
  while (scope && !scope.contains(element)) scope = scope.parentElement
  return scope != null && scope.querySelectorAll(`[${MARKER}]`).length === 1
}

function readSelection(marker, resolveOrigin, nativeText) {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  // New hosts project visible text themselves (including code/math/hidden
  // elements). Read DOM only for provenance; older hosts keep their fallback.
  const quote = nativeText ?? selection.toString().trim()
  if (quote === '') return null
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
  if (!element || element.closest(`[contenteditable="true"], input, textarea, [${UI}]`)) return null
  // Native text interactions already validate the selected area's session.
  // The legacy path still needs its marker-based ownership check.
  if (nativeText === undefined && !ownsSelection(marker, element)) return null
  // The one DOM adapter: read the official Chat row identity. All message data
  // comes from the public snapshot. Context is bounded to this selected row.
  const row = element.closest('[data-chat-node-key]')
  if (!row || !row.contains(range.startContainer) || !row.contains(range.endContainer)) return null
  const source = resolveOrigin(row.getAttribute('data-chat-node-key'))
  if (!source) return null
  const before = range.cloneRange(), after = range.cloneRange()
  before.selectNodeContents(row); before.setEnd(range.startContainer, range.startOffset)
  after.selectNodeContents(row); after.setStart(range.endContainer, range.endOffset)
  const throughSelection = range.cloneRange()
  throughSelection.selectNodeContents(row); throughSelection.setEnd(range.endContainer, range.endOffset)
  const liveSnapshot = source.liveKey === undefined ? undefined : {
    key: source.liveKey, prefix: throughSelection.toString(), text: row.textContent ?? '',
  }
  const context = { before: before.toString().slice(-320), after: after.toString().slice(0, 320) }
  const rects = range.getClientRects()
  const rect = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect()
  return { quote, ...source, context, liveSnapshot, x: rect.right, y: rect.bottom, range: range.cloneRange() }
}

function useSelectionTarget(marker, paused, resolveOrigin) {
  const [target, setTarget] = useState(null)
  useEffect(() => {
    if (paused) return undefined
    let frame = 0
    const settle = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setTarget(readSelection(marker.current, resolveOrigin))) }
    const clear = () => { if (document.getSelection()?.isCollapsed !== false) setTarget(null) }
    document.addEventListener('mouseup', settle)
    document.addEventListener('keyup', settle)
    document.addEventListener('selectionchange', clear)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('mouseup', settle)
      document.removeEventListener('keyup', settle)
      document.removeEventListener('selectionchange', clear)
    }
  }, [marker, paused, resolveOrigin])
  return [target, setTarget]
}

function useFloating(target) {
  const ref = useRef(null)
  const [position, setPosition] = useState({ left: 8, top: 8 })
  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel) return undefined
    let alive = true
    let frame = 0
    const update = () => {
      if (!alive || !ref.current) return
      const rects = target.range?.getClientRects?.()
      const anchor = rects?.length ? rects[rects.length - 1] : null
      const size = ref.current.getBoundingClientRect()
      const next = place(anchor?.right ?? target.x, anchor?.bottom ?? target.y,
        size.width, size.height, window.innerWidth, window.innerHeight, anchor?.top ?? target.y)
      setPosition(previous => previous.left === next.left && previous.top === next.top ? previous : next)
    }
    const schedule = () => {
      if (!alive) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    update()

    const rangeNode = target.range?.endContainer ?? target.range?.startContainer ?? null
    const rangeEl = rangeNode?.nodeType === 1 ? rangeNode : rangeNode?.parentElement ?? null
    const anchorRow = rangeEl?.closest?.('[data-chat-node-key]') ?? null

    let resizeObserver = null
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(schedule)
      resizeObserver.observe(panel)
      if (anchorRow) resizeObserver.observe(anchorRow)
    }
    let mutationObserver = null
    if (typeof MutationObserver === 'function' && anchorRow) {
      mutationObserver = new MutationObserver(schedule)
      mutationObserver.observe(anchorRow, { childList: true, subtree: true, characterData: true })
    }
    document.fonts?.ready?.then?.(schedule).catch?.(() => {})
    document.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return () => {
      alive = false
      cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      document.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
    }
  }, [target])
  return [ref, position]
}

function SelectionToolbar({ target, t, onAnnotate, actions, onAction }) {
  const [ref, position] = useFloating(target)
  const icon = kind => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: kind === 'side-chat' ? 'M13 4h6a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6M13 4v16M4 7h5M4 12h5M4 17h5' : 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2ZM8 9h8M8 13h5' }))
  return h('div', {
    ref, [UI]: '', 'data-window-drag-exclude': '', 'data-eduwork-selection-toolbar': '', role: 'toolbar', 'aria-label': t('selectionActions'),
    style: { ...card, ...position, display: 'flex', alignItems: 'center', padding: 4, borderRadius: 12, maxWidth: 'calc(100vw - 16px)' },
    onMouseDown: event => event.preventDefault(),
  },
  h('style', null, '[data-eduwork-selection-toolbar] button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:32px;padding:6px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;white-space:nowrap;cursor:pointer}[data-eduwork-selection-toolbar] button:hover{background:var(--dsw-alias-bg-layer-2,#f5f2f1)}[data-eduwork-selection-toolbar] button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#9f2636);outline-offset:-2px}[data-eduwork-selection-toolbar] button:disabled{opacity:.5;cursor:default}'),
  target.canAnnotate ? h('button', { type: 'button', onClick: onAnnotate }, icon('annotation'), t('quote')) : null,
  ...actions.map(action => h(React.Fragment, { key: action.id },
    target.canAnnotate ? h('span', { 'aria-hidden': true, style: { height: 18, width: 1, margin: '0 3px', background: border } }) : null,
    h('button', { type: 'button', onClick: () => onAction(action) }, action.renderIcon?.() ?? icon(action.icon), action.label()))))
}

async function runSelectionAction(target, action, sessionId, t, reportError) {
  const snapshotText = target.liveSnapshot?.text
  const snapshot = typeof snapshotText === 'string' && snapshotText.length <= MAX_LIVE_SNAPSHOT ? snapshotText : undefined
  const value = reference(target.quote, '', t, target.origin,
    { ...target.context, ...(snapshot === undefined ? {} : { snapshot }) })
  if (!value || !Number.isSafeInteger(target.atSeq)) return
  const payload = { sourceSessionId: sessionId, atSeq: target.atSeq, reference: value, quote: target.quote,
    ...(target.liveSnapshot ? { liveSnapshot: snapshot === undefined ? {} : target.liveSnapshot } : {}) }
  try { await action.run(payload) } catch { reportError(t('insertFailed')) }
}

// rc.1 owns selection admission, anchoring, scrolling and dismissal. Extend its
// keyed surface instead of opening a second floating toolbar or patching Chat.
function NativeSelectionToolbar({ sessionId, previews, selectionActions, editors, reportError,
  dismiss, readText, clearSelection, inputActions, useSession, useConversation, t }) {
  const enabled = useSession(s => !s.removed && (s.subagent === null
    || (s.subagent.address.mode === 'continuable' && s.subagent.parentAvailable === true)))
  const chat = useConversation(state => state.views.get('chat'))
  const actions = useSyncExternalStore(selectionActions.subscribe, selectionActions.getSnapshot)
  useEffect(() => { if (!enabled) dismiss() }, [enabled, dismiss])
  if (!enabled) return null
  const selectedText = readText()
  const target = selectedText === null ? null : readSelection(null, key => selectionSource(chat, key, sessionId), selectedText)
  const finish = () => { clearSelection(); dismiss() }
  const unlocked = () => {
    if (!previews.isLocked(sessionId)) return true
    reportError(t('finishEdit')); return false
  }
  return h('div', { [UI]: '', 'data-eduwork-selection-toolbar': '', role: 'toolbar', 'aria-label': t('selectionActions'),
    style: { ...card, position: 'relative', display: 'flex', flexWrap: 'wrap', gap: 4, padding: 4, borderRadius: 12 }, onPointerDown: event => event.preventDefault(),
  },
  h('button', { type: 'button', style: button(false), onClick: () => {
    const value = readText()
    if (value === null) { dismiss(); return }
    if (inputActions.insertQuote(value)) finish()
  } }, t('nativeQuote')),
  target?.canAnnotate ? h('button', { type: 'button', style: button(false), onClick: () => {
    if (unlocked() && editors.get(sessionId)?.(target)) finish()
  } }, t('quote')) : null,
  ...(target ? actions.filter(action => action.available?.(sessionId) !== false).map(action =>
    h('button', { key: action.id, type: 'button', style: button(false), onClick: () => {
      if (!unlocked()) return
      finish(); void runSelectionAction(target, action, sessionId, t, reportError)
    } }, action.label())) : []))
}

function Editor({ draft, t, onAdd, onCancel }) {
  const [note, setNote] = useState('')
  const [ref, position] = useFloating(draft)
  const submit = () => onAdd(note)
  return h('div', { ref, [UI]: '', 'data-window-drag-exclude': '', role: 'dialog', style: { ...card, ...position, width: 320, maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100vh - 16px)', boxSizing: 'border-box', overflowY: 'auto', padding: 12 } },
    h('div', { style: { marginBottom: 8, color: secondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, draft.quote),
    h('textarea', {
      autoFocus: true, value: note, maxLength: MAX_NOTE, rows: 3, placeholder: t('notePlaceholder'), 'aria-label': t('noteLabel'),
      onChange: event => setNote(event.target.value),
      onKeyDown: (event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.key === 'Escape') onCancel()
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() }
      },
      style: { width: '100%', boxSizing: 'border-box', resize: 'vertical', border: `1px solid ${border}`, borderRadius: 7, padding: 7, font: 'inherit', background: 'transparent', color: primary },
    }),
    h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
      h('button', { type: 'button', onClick: onCancel, style: button(false) }, t('cancel')),
      h('button', { type: 'button', onClick: submit, style: button(true) }, t('add'))))
}

function Preview({ panel, items, sessionId, previews, t, onClose, onOpen, onSave, onRemove, onJump }) {
  const ref = useRef(null)
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState(panel.annotation?.note ?? '')
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => editing ? previews.lock(sessionId) : undefined, [editing, previews, sessionId])
  const entry = panel.occurrenceId === undefined ? undefined : items.find(item =>
    item.occurrenceId === panel.occurrenceId && item.ref === panel.ref)
  const annotation = panel.annotation
  const save = () => { if (!onSave(panel, note)) setFailed(true) }
  const remove = () => { if (!onRemove(panel)) setFailed(true) }
  const canJump = Boolean(panel.kind === 'entry' && onJump && annotation?.origin?.messageId)
  const jump = () => {
    if (!canJump) return
    onJump({
      id: entry ? `pending:${entry.occurrenceId}` : panel.anchorId,
      occurrenceId: entry?.occurrenceId,
      quote: annotation.quote,
      origin: annotation.origin,
      context: annotation.context,
    })
  }
  useDismissOnOutsidePointer(ref, !editing, onClose)
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose() }
    const onOutside = (event) => { if (!ref.current?.contains(event.target)) onClose() }
    // Do not discard an unfinished edit when focus moves to the composer/window.
    // Closing while editing is an explicit Cancel action below.
    if (editing) return undefined
    document.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onOutside)
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onOutside)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose, editing])
  useEffect(() => {
    const opener = typeof document !== 'undefined' ? document.activeElement : null
    const dialog = ref.current
    if (dialog && typeof dialog.querySelectorAll === 'function') {
      const focusable = Array.from(dialog.querySelectorAll('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'))
      const first = focusable[0] ?? dialog
      if (typeof first?.focus === 'function') first.focus({ preventScroll: true })
    } else if (typeof dialog?.focus === 'function') {
      dialog.focus({ preventScroll: true })
    }
    return () => {
      if (opener && opener !== document?.body && opener.isConnected !== false && typeof opener.focus === 'function') {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])
  const onDialogKeyDown = event => {
    if (event.key !== 'Tab' || !ref.current || typeof ref.current.querySelectorAll !== 'function') return
    const focusable = Array.from(ref.current.querySelectorAll('button:not(:disabled), textarea:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'))
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement
    if (event.shiftKey) {
      if (active === first || !ref.current.contains(active)) {
        event.preventDefault()
        last.focus({ preventScroll: true })
      }
    } else if (active === last || !ref.current.contains(active)) {
      event.preventDefault()
      first.focus({ preventScroll: true })
    }
  }
  const title = entry ? `${t('number')} ${entry.number}`
    : panel.sentNumber !== undefined ? `${t('number')} ${panel.sentNumber}`
      : t(panel.kind === 'list' ? 'list' : 'preview')
  // Bound the whole preview, not only the quote: long notes must remain
  // readable and the dialog must fit even when the window is short.
  return h('div', { ref, [UI]: '', 'data-window-drag-exclude': '', role: 'dialog', 'aria-modal': 'false', tabIndex: -1, onKeyDown: onDialogKeyDown, 'aria-label': t(panel.kind === 'list' ? 'list' : 'preview'), style: { ...card, left: '50%', bottom: 'min(160px, 20vh)', transform: 'translateX(-50%)', width: 'min(560px, calc(100vw - 32px))', maxHeight: 'calc(100vh - min(160px, 20vh) - 16px)', boxSizing: 'border-box', overflowY: 'auto', padding: 14, outline: 'none' } },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 } },
      h('strong', null, title),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        canJump ? h('button', { type: 'button', 'data-eduwork-annotation-jump': '', onClick: jump, style: { ...button(false), color: accent } }, t('jumpToSource')) : null,
        h('button', { type: 'button', onClick: onClose, style: button(false) }, t(editing ? 'cancel' : 'close')))),
    panel.kind === 'list'
      ? items.length === 0 ? h('p', null, t('empty')) : h('ol', { style: { paddingLeft: 24, marginBottom: 0 } }, items.map(item =>
        h('li', { key: item.occurrenceId, style: { paddingBottom: 6 } }, h('button', {
          type: 'button', onClick: () => onOpen(item), style: { ...button(false), width: '100%', textAlign: 'left', whiteSpace: 'normal', overflowWrap: 'anywhere' },
        }, item.annotation.quote.length > 100 ? `${item.annotation.quote.slice(0, 100)}…` : item.annotation.quote))))
      : h(React.Fragment, null,
        h('blockquote', {
          onClick: canJump ? () => { if (typeof document === 'undefined' || document.getSelection?.()?.isCollapsed !== false) jump() } : undefined,
          style: { margin: 0, padding: '0 0 0 10px', borderLeft: `3px solid ${border}`, color: secondary, maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', ...(canJump ? { cursor: 'pointer' } : {}) },
        }, annotation.quote),
        editing ? h('textarea', {
          autoFocus: true, value: note, maxLength: MAX_NOTE, rows: 4, 'aria-label': t('noteLabel'),
          onChange: event => setNote(event.target.value),
          onKeyDown: event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Escape') { event.preventDefault(); onClose() }
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); save() }
          },
          style: { width: '100%', boxSizing: 'border-box', marginTop: 10, padding: 8, border: `1px solid ${border}`, borderRadius: 7, font: 'inherit', background: 'transparent', color: primary },
        }) : annotation.note === '' ? null : h('p', { style: { margin: '10px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, `${t('notePrefix')}${annotation.note}`),
        !entry && !editing && panel.sentNumber === undefined ? h('p', { style: { color: secondary } }, t('readonly')) : null,
        failed ? h('p', { role: 'alert' }, t('editFailed')) : null,
        panel.blocked ? h('p', { role: 'status' }, t('finishEdit')) : null,
        entry || editing ? h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } },
          h('button', { type: 'button', onClick: remove, style: button(false) }, t('remove')),
          h('button', { type: 'button', onClick: editing ? save : () => setEditing(true), style: button(true) }, t(editing ? 'save' : 'edit'))) : null))
}

function entryPanel(item) {
  return { kind: 'entry', occurrenceId: item.occurrenceId, ref: item.ref, annotation: item.annotation }
}

function overlayEqual(a, b) {
  if (a.badges.length !== b.badges.length || a.fallbackRects.length !== b.fallbackRects.length) return false
  for (let i = 0; i < a.badges.length; i += 1) {
    const x = a.badges[i], y = b.badges[i]
    if (x.id !== y.id || x.active !== y.active || Math.round(x.left) !== Math.round(y.left)
      || Math.round(x.top) !== Math.round(y.top) || x.item.number !== y.item.number
      || x.item.kind !== y.item.kind || x.codeKind !== y.codeKind) return false
  }
  for (let i = 0; i < a.fallbackRects.length; i += 1) {
    const x = a.fallbackRects[i], y = b.fallbackRects[i]
    if (x.key !== y.key || x.active !== y.active || Math.round(x.left) !== Math.round(y.left)
      || Math.round(x.top) !== Math.round(y.top) || Math.round(x.width) !== Math.round(y.width)
      || Math.round(x.height) !== Math.round(y.height)) return false
  }
  return true
}

function sameContext(a, b) {
  return (a?.before ?? '') === (b?.before ?? '') && (a?.after ?? '') === (b?.after ?? '')
}

let nextHighlightOwner = 0

const STREAM_THROTTLE_MS = 120

const SentMarkerIcon = () => h('svg', {
  width: 8, height: 8, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true,
}, h('path', {
  d: 'M3 1.75h6a.75.75 0 0 1 .75.75v7.75L6 8.1 2.25 10.25V2.5A.75.75 0 0 1 3 1.75Z',
  fill: 'currentColor',
}))

function AnnotationHighlights({ sessionId, marker, chat, occurrences, previews, navigators, t }) {
  const [overlay, setOverlay] = useState({ badges: [], fallbackRects: [] })
  const [hoveredId, setHoveredId] = useState(null)
  const [pulsed, setPulsed] = useState(null)
  const ownerRef = useRef(null)
  if (ownerRef.current === null) ownerRef.current = `${sessionId}:${++nextHighlightOwner}`
  const chatRef = useRef(chat)
  const occurrencesRef = useRef(occurrences)
  const hoveredRef = useRef(hoveredId)
  const pulsedRef = useRef(pulsed)
  const anchorsRef = useRef([])
  const hitRectsRef = useRef([])
  const watchedKeysRef = useRef(new Set())
  const paintedByCSSRef = useRef(true)
  const layoutCacheRef = useRef(createLayoutCache())
  const hoverRowRef = useRef(null)
  const badgeHoverRef = useRef(false)
  const pulseTimerRef = useRef(null)
  const layoutRafRef = useRef(0)
  const resolveRafRef = useRef(0)
  const hitRafRef = useRef(0)
  const pendingPointerRef = useRef(null)
  const mutateTimerRef = useRef(null)
  const lastResolveAtRef = useRef(0)
  chatRef.current = chat
  occurrencesRef.current = occurrences
  hoveredRef.current = hoveredId
  pulsedRef.current = pulsed

  const clearHoverRow = () => {
    if (hoverRowRef.current) {
      hoverRowRef.current.removeAttribute?.('data-eduwork-highlight-hover')
      hoverRowRef.current = null
    }
  }
  const setHoverRow = row => {
    if (hoverRowRef.current === row) return
    clearHoverRow()
    if (row) {
      row.setAttribute?.('data-eduwork-highlight-hover', 'true')
      hoverRowRef.current = row
    }
  }
  const openAnchorPreview = item => {
    if (item.kind === 'pending' && item.entry) {
      previews.open(sessionId, entryPanel(item.entry))
    } else {
      previews.open(sessionId, {
        kind: 'entry',
        anchorId: item.id,
        sentNumber: item.number,
        annotation: {
          quote: item.quote,
          note: item.note,
          origin: item.origin,
          context: item.context,
        },
      })
    }
  }

  const activeState = () => {
    const activeIds = new Set()
    if (hoveredRef.current) activeIds.add(hoveredRef.current)
    const currentPulse = pulsedRef.current
    if (currentPulse?.id) activeIds.add(currentPulse.id)
    const activeRanges = anchorsRef.current
      .filter(entry => isAnchorLive(entry) && activeIds.has(entry.item.id))
      .map(entry => entry.range)
    const extraResolved = []
    if (currentPulse?.range && !anchorsRef.current.some(entry => entry.item.id === currentPulse.id && isAnchorLive(entry))) {
      if (isAnchorLive({ row: currentPulse.row, range: currentPulse.range })) {
        activeRanges.push(currentPulse.range)
        extraResolved.push({ item: { id: currentPulse.id, kind: 'sent', number: 0, quote: '' }, row: currentPulse.row, range: currentPulse.range })
      }
    }
    return { activeIds, activeRanges, extraResolved }
  }

  const items = collectSessionAnnotations(chat, occurrences, sessionId)
  const hasWork = items.length > 0 || pulsed !== null

  // Pure geometry relayout from cached Ranges & cached scroll/clip rects:
  // zero TreeWalker, zero anchorQuote, zero CSS.highlights.set on scroll!
  const relayoutRef = useRef(null)
  relayoutRef.current = (invalidateClip = false) => {
    if (invalidateClip) layoutCacheRef.current = createLayoutCache()
    const resolved = anchorsRef.current.filter(isAnchorLive)
    if (hoverRowRef.current && (hoverRowRef.current.isConnected === false || !resolved.some(entry => entry.row === hoverRowRef.current))) {
      clearHoverRow()
    }
    const { activeIds, extraResolved } = activeState()
    if (resolved.length === 0 && extraResolved.length === 0) {
      hitRectsRef.current = []
      if (badgeHoverRef.current || hoveredRef.current !== null) {
        badgeHoverRef.current = false
        hoveredRef.current = null
        setHoveredId(prev => prev === null ? prev : null)
      }
      setOverlay(prev => prev.badges.length === 0 && prev.fallbackRects.length === 0 ? prev : { badges: [], fallbackRects: [] })
      return
    }
    const sessionRoot = findSessionRoot(marker.current)
    const next = layoutOverlay(resolved, activeIds, sessionRoot, !paintedByCSSRef.current, typeof window !== 'undefined' ? window : globalThis, layoutCacheRef.current)
    hitRectsRef.current = next.hitRects
    if (!paintedByCSSRef.current && extraResolved.length > 0) {
      const extra = layoutOverlay(extraResolved, activeIds, sessionRoot, true, typeof window !== 'undefined' ? window : globalThis, layoutCacheRef.current)
      next.fallbackRects.push(...extra.fallbackRects)
    }
    if (hoveredRef.current !== null && !next.badges.some(b => b.id === hoveredRef.current) && !resolved.some(entry => entry.item.id === hoveredRef.current)) {
      badgeHoverRef.current = false
      hoveredRef.current = null
      setHoveredId(prev => prev === null ? prev : null)
    } else if (badgeHoverRef.current && hoveredRef.current !== null && !next.badges.some(b => b.id === hoveredRef.current)) {
      badgeHoverRef.current = false
      hoveredRef.current = null
      setHoveredId(prev => prev === null ? prev : null)
    }
    const view = { badges: next.badges, fallbackRects: next.fallbackRects }
    setOverlay(prev => overlayEqual(prev, view) ? prev : view)
  }

  // Anchor resolution (TreeWalker + normal CSS.highlights): runs ONLY when
  // chat/occurrences change or a watched annotated message row mounts/unmounts/mutates.
  const resolveRef = useRef(null)
  resolveRef.current = () => {
    if (mutateTimerRef.current !== null) { clearTimeout(mutateTimerRef.current); mutateTimerRef.current = null }
    if (resolveRafRef.current) { cancelAnimationFrame(resolveRafRef.current); resolveRafRef.current = 0 }
    lastResolveAtRef.current = Date.now()
    const registry = getSharedHighlightRegistry()
    const currentItems = collectSessionAnnotations(chatRef.current, occurrencesRef.current, sessionId)
    const currentPulse = pulsedRef.current
    if (currentItems.length === 0 && !currentPulse) {
      anchorsRef.current = []
      hitRectsRef.current = []
      watchedKeysRef.current = new Set()
      registry.clear(ownerRef.current)
      setOverlay(prev => prev.badges.length === 0 && prev.fallbackRects.length === 0 ? prev : { badges: [], fallbackRects: [] })
      return
    }
    const rowKeys = messageRowKeys(chatRef.current)
    const watched = new Set()
    for (const item of currentItems) {
      const key = item.origin?.messageId ? rowKeys.get(item.origin.messageId) : undefined
      if (key) watched.add(key)
    }
    watchedKeysRef.current = watched

    const sessionRoot = findSessionRoot(marker.current)
    const resolved = resolveSessionAnchors(sessionRoot, chatRef.current, currentItems)
    anchorsRef.current = resolved

    const { activeRanges } = activeState()
    const normalRanges = resolved.map(entry => entry.range)
    paintedByCSSRef.current = registry.update(ownerRef.current, normalRanges, activeRanges, currentItems.length > 0)
    relayoutRef.current?.(true)
  }

  // Hover/pulse-only update: updates ONLY ACTIVE_HIGHLIGHT_NAME and active
  // badge flags — zero TreeWalker, zero getClientRects, zero getComputedStyle!
  const syncActiveRef = useRef(null)
  syncActiveRef.current = () => {
    const registry = getSharedHighlightRegistry()
    const { activeIds, activeRanges, extraResolved } = activeState()
    if (anchorsRef.current.length === 0 && extraResolved.length === 0) {
      registry.updateActive(ownerRef.current, [])
      return
    }
    registry.updateActive(ownerRef.current, activeRanges)
    if (!paintedByCSSRef.current && extraResolved.length > 0) {
      relayoutRef.current?.(false)
      return
    }
    setOverlay(prev => {
      let changed = false
      const badges = prev.badges.map(badge => {
        const nextActive = activeIds.has(badge.id)
        if (badge.active === nextActive) return badge
        changed = true
        return { ...badge, active: nextActive }
      })
      const fallbackRects = prev.fallbackRects.map(rect => {
        const nextActive = activeIds.has(rect.id)
        if (rect.active === nextActive) return rect
        changed = true
        return { ...rect, active: nextActive }
      })
      return changed ? { badges, fallbackRects } : prev
    })
  }

  const triggerPulse = (id, range, row) => {
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    const nextPulse = { id, range, row, seq: Date.now() }
    pulsedRef.current = nextPulse
    setPulsed(nextPulse)
    pulseTimerRef.current = setTimeout(() => {
      pulseTimerRef.current = null
      pulsedRef.current = null
      setPulsed(null)
    }, PULSE_MS)
  }

  useEffect(() => {
    if (!navigators) return undefined
    const navigator = {
      jumpTo(target) {
        const messageId = target?.origin?.messageId ?? target?.source?.messageId
        if (!messageId) return false
        const nodeKey = messageRowKeys(chatRef.current).get(messageId)
        if (!nodeKey) return false
        const sessionRoot = findSessionRoot(marker.current)
        const row = findRowElement(sessionRoot, nodeKey)
        if (!row) return false

        const findCandidate = () => anchorsRef.current.find(entry =>
          (target.id && entry.item.id === target.id)
          || (target.occurrenceId !== undefined && entry.item.occurrenceId === target.occurrenceId)
          || (entry.nodeKey === nodeKey && entry.item.quote === target.quote && sameContext(entry.item.context, target.context)))
          ?? anchorsRef.current.find(entry => entry.nodeKey === nodeKey && entry.item.quote === target.quote)
        let candidate = findCandidate()
        let existing = candidate && candidate.row === row && isAnchorLive(candidate) ? candidate : null
        if (!existing) {
          resolveRef.current?.()
          candidate = findCandidate()
          existing = candidate && candidate.row === row && isAnchorLive(candidate) ? candidate : null
        }
        const anchored = existing ?? (target.quote ? anchorQuote(row, { quote: target.quote, context: target.context }) : null)
        const range = anchored?.range ?? null
        if (!target.pulseOnly) scrollToAnchoredRange(row, range)
        if (range) {
          triggerPulse(existing?.item.id ?? target.id ?? `jump:${nodeKey}`, range, row)
          cancelAnimationFrame(layoutRafRef.current)
          layoutRafRef.current = requestAnimationFrame(() => relayoutRef.current?.(false))
        }
        return true
      },
    }
    navigators.set(sessionId, navigator)
    return () => { if (navigators.get(sessionId) === navigator) navigators.delete(sessionId) }
  }, [navigators, sessionId, marker])

  useEffect(() => () => {
    clearHoverRow()
    if (pulseTimerRef.current !== null) clearTimeout(pulseTimerRef.current)
    if (mutateTimerRef.current !== null) clearTimeout(mutateTimerRef.current)
    cancelAnimationFrame(layoutRafRef.current)
    cancelAnimationFrame(resolveRafRef.current)
    cancelAnimationFrame(hitRafRef.current)
    getSharedHighlightRegistry().clear(ownerRef.current)
  }, [])

  // Full anchor resolution ONLY when chat/occurrences/marker/hasWork change.
  useEffect(() => {
    resolveRef.current?.()
  }, [hasWork, chat, occurrences, marker])

  // Lightweight active highlight & badge active-state toggle on hover/pulse.
  useEffect(() => {
    syncActiveRef.current?.()
  }, [hoveredId, pulsed])

  useEffect(() => {
    if (!hasWork) {
      clearHoverRow()
      return undefined
    }
    const scheduleLayout = invalidateClip => {
      if (invalidateClip) layoutCacheRef.current = createLayoutCache()
      cancelAnimationFrame(layoutRafRef.current)
      layoutRafRef.current = requestAnimationFrame(() => relayoutRef.current?.(false))
    }
    const scheduleResolve = () => {
      if (mutateTimerRef.current !== null || resolveRafRef.current) return
      const elapsed = Date.now() - lastResolveAtRef.current
      if (elapsed >= STREAM_THROTTLE_MS && typeof requestAnimationFrame === 'function') {
        resolveRafRef.current = requestAnimationFrame(() => {
          resolveRafRef.current = 0
          resolveRef.current?.()
        })
      } else {
        mutateTimerRef.current = setTimeout(() => {
          mutateTimerRef.current = null
          resolveRef.current?.()
        }, Math.max(0, STREAM_THROTTLE_MS - elapsed))
      }
    }

    const sessionRoot = findSessionRoot(marker.current)
    const onScroll = () => scheduleLayout(false)
    const onResize = () => scheduleLayout(true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)

    const hoverTarget = sessionRoot && sessionRoot.nodeType === 1 ? sessionRoot : document
    const runHitTest = () => {
      hitRafRef.current = 0
      const pending = pendingPointerRef.current
      if (!pending) return
      const targetEl = pending.target?.nodeType === 1 ? pending.target : pending.target?.parentElement
      if (targetEl?.closest?.('[data-eduwork-inline-badge]')) {
        clearHoverRow()
        return
      }
      if (targetEl?.closest?.(`[${UI}]`)) {
        clearHoverRow()
        if (!badgeHoverRef.current) setHoveredId(prev => prev === null ? prev : null)
        return
      }
      const hit = findAnchorAtPoint(hitRectsRef.current, pending.x, pending.y)
      if (hit) {
        setHoverRow(hit.row)
        setHoveredId(prev => prev === hit.item.id ? prev : hit.item.id)
      } else {
        clearHoverRow()
        if (!badgeHoverRef.current) setHoveredId(prev => prev === null ? prev : null)
      }
    }
    const onPointerMove = event => {
      pendingPointerRef.current = { x: event.clientX, y: event.clientY, target: event.target }
      if (!hitRafRef.current) hitRafRef.current = requestAnimationFrame(runHitTest)
    }
    const onPointerLeave = () => {
      pendingPointerRef.current = null
      if (hitRafRef.current) { cancelAnimationFrame(hitRafRef.current); hitRafRef.current = 0 }
      clearHoverRow()
      if (!badgeHoverRef.current) setHoveredId(prev => prev === null ? prev : null)
    }
    const onHighlightClick = event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const targetEl = event.target?.nodeType === 1 ? event.target : event.target?.parentElement
      if (targetEl?.closest?.(`a, button, input, textarea, [contenteditable="true"], [${UI}]`)) return
      const selection = document.getSelection?.()
      if (selection && !selection.isCollapsed && String(selection).trim().length > 0) return
      const hit = findAnchorAtPoint(hitRectsRef.current, event.clientX, event.clientY)
        ?? findAnchorAtPoint(anchorsRef.current, event.clientX, event.clientY)
      if (!hit) return
      openAnchorPreview(hit.item)
      triggerPulse(hit.item.id, hit.range, hit.row)
    }
    hoverTarget.addEventListener?.('pointermove', onPointerMove)
    hoverTarget.addEventListener?.('pointerleave', onPointerLeave)
    hoverTarget.addEventListener?.('click', onHighlightClick)

    let resizeObserver = null
    if (typeof ResizeObserver === 'function' && sessionRoot && sessionRoot.nodeType === 1) {
      resizeObserver = new ResizeObserver(() => scheduleLayout(true))
      resizeObserver.observe(sessionRoot)
    }
    let mutationObserver = null
    if (typeof MutationObserver === 'function' && sessionRoot && (sessionRoot.nodeType === 1 || sessionRoot.nodeType === 9)) {
      const targetNode = sessionRoot.nodeType === 9 ? sessionRoot.body : sessionRoot
      if (targetNode) {
        mutationObserver = new MutationObserver(records => {
          const action = classifyDomMutations(records, watchedKeysRef.current)
          if (action === 'resolve') scheduleResolve()
          else if (action === 'relayout') scheduleLayout(false)
        })
        mutationObserver.observe(targetNode, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['data-chat-node-key'],
          attributeOldValue: true,
        })
      }
    }
    return () => {
      clearHoverRow()
      pendingPointerRef.current = null
      if (mutateTimerRef.current !== null) { clearTimeout(mutateTimerRef.current); mutateTimerRef.current = null }
      cancelAnimationFrame(layoutRafRef.current)
      cancelAnimationFrame(resolveRafRef.current)
      cancelAnimationFrame(hitRafRef.current)
      layoutRafRef.current = 0
      resolveRafRef.current = 0
      hitRafRef.current = 0
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      hoverTarget.removeEventListener?.('pointermove', onPointerMove)
      hoverTarget.removeEventListener?.('pointerleave', onPointerLeave)
      hoverTarget.removeEventListener?.('click', onHighlightClick)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [hasWork, marker])

  if (overlay.badges.length === 0 && overlay.fallbackRects.length === 0) return null

  return createPortal(h('div', {
    [UI]: '', 'data-eduwork-annotation-layer': '', 'data-window-drag-exclude': '',
    style: { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 30 },
  },
  ...overlay.fallbackRects.map(rect => h('div', {
    key: rect.key,
    'data-eduwork-annotation-highlight-rect': rect.id,
    'data-active': rect.active ? 'true' : 'false',
    style: {
      position: 'fixed',
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      pointerEvents: 'none',
      borderRadius: 2,
      background: rect.active
        ? 'var(--eduwork-hl-active-bg, color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 26%, transparent))'
        : 'var(--eduwork-hl-bg, color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 14%, transparent))',
      borderBottom: rect.active
        ? '2px solid var(--eduwork-hl-active-line, var(--dsw-alias-brand-primary, #9b1c31))'
        : '1.5px solid var(--eduwork-hl-line, color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #9b1c31)) 46%, transparent))',
      boxSizing: 'border-box',
    },
  })),
  ...overlay.badges.map(badge => {
    const isPending = badge.item.kind === 'pending'
    const isActive = badge.active
    const kindLabel = t(isPending ? 'pendingKind' : 'sentKind')
    const tip = badge.item.note
      ? `${badge.item.quote.slice(0, 80)} — ${badge.item.note.slice(0, 80)}`
      : badge.item.quote.slice(0, 120)
    return h('button', {
      key: badge.id,
      type: 'button',
      'data-eduwork-inline-badge': badge.id,
      'data-annotation-kind': badge.item.kind,
      'data-annotation-active': isActive ? 'true' : undefined,
      'data-annotation-code-kind': badge.codeKind,
      'data-window-drag-exclude': '',
      'aria-label': `${t('number')} ${badge.item.number} (${kindLabel})`,
      title: tip,
      onMouseEnter: () => { badgeHoverRef.current = true; setHoveredId(badge.id) },
      onMouseLeave: () => { badgeHoverRef.current = false; setHoveredId(prev => prev === badge.id ? null : prev) },
      onFocus: () => { badgeHoverRef.current = true; setHoveredId(badge.id) },
      onBlur: () => { badgeHoverRef.current = false; setHoveredId(prev => prev === badge.id ? null : prev) },
      onClick: () => {
        openAnchorPreview(badge.item)
        const match = anchorsRef.current.find(entry => entry.item.id === badge.id)
        if (match) triggerPulse(badge.id, match.range, match.row)
      },
      style: {
        position: 'fixed',
        left: badge.left,
        top: badge.top,
        pointerEvents: 'auto',
        WebkitAppRegion: 'no-drag',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        minWidth: 14,
        width: isPending ? undefined : 14,
        height: 14,
        padding: isPending ? '0 3.5px' : 0,
        borderRadius: 999,
        border: `1px solid ${isActive || isPending ? accent : border}`,
        background: isActive ? accent : isPending ? layer : 'var(--dsw-alias-bg-layer-2, #fbf4ef)',
        color: isActive ? accentInvert : isPending ? accent : secondary,
        fontSize: 10,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        letterSpacing: '-0.01em',
        lineHeight: 1,
        cursor: 'pointer',
        boxShadow: isActive
          ? '0 0 0 1.5px var(--dsw-alias-bg-base, #fff), 0 2px 6px rgba(0,0,0,.18)'
          : '0 0 0 1.5px var(--dsw-alias-bg-base, #fff), 0 1px 2px rgba(0,0,0,.10)',
        transform: isActive ? 'scale(1.08)' : 'none',
        transition: 'transform 120ms ease, background-color 120ms ease, color 120ms ease, box-shadow 120ms ease',
      },
    }, isPending ? String(badge.item.number) : h(SentMarkerIcon))
  })), document.body)
}

function AnnotationCount({ sessionId, previews, useInput, t }) {
  const occurrences = useInput(state => state.occurrences)
  const count = annotations(occurrences).length
  return count === 0 ? null : h('button', {
    [UI]: '', type: 'button', style: button(false), onClick: () => previews.open(sessionId, { kind: 'list' }),
  }, `${count} ${t('count')}`)
}

function MessageAnnotations({ sessionId, turn, previews, onJump, useInput, useConversation, t }) {
  const messageId = useConversation(state => closingMessage(state.views.get('chat'), turn.turn))
  const occurrences = useInput(state => state.occurrences)
  const items = annotations(occurrences).filter(item => item.annotation.origin?.sessionId === sessionId && item.annotation.origin.messageId === messageId)
  return items.length === 0 ? null : h('span', { [UI]: '', 'data-eduwork-annotation-message': messageId, style: { display: 'inline-flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
    h('span', { style: { fontSize: 12, color: secondary } }, t('number')),
    ...items.map(item => h('button', {
      key: item.occurrenceId, type: 'button', 'aria-label': `${t('number')} ${item.number}`, title: item.annotation.quote.slice(0, 120),
      style: { ...button(false), padding: '2px 7px', minWidth: 28, minHeight: 28, borderRadius: 20 },
      onClick: () => {
        previews.open(sessionId, entryPanel(item))
        onJump?.({
          id: `pending:${item.occurrenceId}`,
          occurrenceId: item.occurrenceId,
          quote: item.annotation.quote,
          origin: item.annotation.origin,
          context: item.annotation.context,
        })
      },
    }, String(item.number))))
}

function AnnotationOverlay({ sessionId, previews, selectionActions, editors, navigators, onJump, nativeSelection, reportError, insert, mutate, t, inputActions, useInput, useConversation }) {
  const marker = useRef(null)
  const [draft, setDraft] = useState(null)
  const chat = useConversation(state => state.views.get('chat'))
  const chatRef = useRef(chat)
  chatRef.current = chat
  const resolver = useRef(key => selectionSource(chatRef.current, key, sessionId))
  const [target, setTarget] = useSelectionTarget(marker, nativeSelection || draft !== null, resolver.current)
  const occurrences = useInput(state => state.occurrences)
  const items = annotations(occurrences)
  const preview = useSyncExternalStore(previews.subscribe, () => previews.get(sessionId))
  const availableActions = useSyncExternalStore(selectionActions.subscribe, selectionActions.getSnapshot)
  useLayoutEffect(() => draft ? previews.lock(sessionId) : undefined, [draft, previews, sessionId])
  useEffect(() => () => previews.close(sessionId), [previews, sessionId])
  useEffect(() => {
    const open = target => {
      if (previews.isLocked(sessionId)) return false
      previews.close(sessionId); setDraft(target); return true
    }
    editors.set(sessionId, open)
    return () => { if (editors.get(sessionId) === open) editors.delete(sessionId) }
  }, [editors, previews, sessionId])
  const add = (note) => {
    const value = reference(draft.quote, note, t, draft.origin, draft.context, items.length + 1)
    // The official composer may reject an insertion while submitting or
    // after a draft revision changes. Keep the editor and note for retry.
    if (value !== undefined && insert(value, inputActions) === true) setDraft(null)
  }
  return h('span', { [MARKER]: '', ref: marker, hidden: true },
    target && !draft && (target.canAnnotate || availableActions.some(action => action.available?.(sessionId) !== false)) ? createPortal(h(SelectionToolbar, {
      target, t, actions: availableActions.filter(action => action.available?.(sessionId) !== false),
      onAction: async action => {
        if (previews.isLocked(sessionId)) { previews.open(sessionId, { kind: 'list' }); return }
        setTarget(null); document.getSelection()?.removeAllRanges()
        await runSelectionAction(target, action, sessionId, t, reportError)
      },
      onAnnotate: () => {
        if (previews.isLocked(sessionId)) { previews.open(sessionId, { kind: 'list' }); return }
        previews.close(sessionId)
        setDraft(target); setTarget(null); document.getSelection()?.removeAllRanges()
      },
    }), document.body) : null,
    draft ? createPortal(h(Editor, { draft, t, onAdd: add, onCancel: () => setDraft(null) }), document.body) : null,
    preview ? createPortal(h(Preview, {
      key: `${preview.kind}:${preview.occurrenceId ?? preview.anchorId ?? preview.ref ?? ''}`, panel: preview, items, sessionId, previews, t,
      onJump,
      onClose: () => previews.close(sessionId),
      onOpen: item => {
        previews.open(sessionId, entryPanel(item))
        onJump?.({
          id: `pending:${item.occurrenceId}`,
          occurrenceId: item.occurrenceId,
          quote: item.annotation.quote,
          origin: item.annotation.origin,
          context: item.annotation.context,
        })
      },
      onSave: (expected, note) => {
        const currentNumber = items.find(item => item.occurrenceId === expected.occurrenceId)?.number
        const value = reference(expected.annotation.quote, note, t, expected.annotation.origin, expected.annotation.context, currentNumber)
        if (!value || !mutate(expected, value, inputActions)) return false
        previews.close(sessionId); return true
      },
      onRemove: expected => {
        if (!mutate(expected, null, inputActions)) return false
        previews.close(sessionId); return true
      },
    }), document.body) : null,
    h(AnnotationHighlights, { sessionId, marker, chat, occurrences, previews, navigators, t }))
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, copy), 'annotation: dictionaries')
  const t = ctx.locale.bind(NS)
  const previews = createPreviews()
  const selectionActions = createSelectionActions()
  // Only editor/navigator callbacks live here; all draft content remains in DSH's composer.
  const editors = new Map()
  const navigators = new Map()
  const jumpTo = (sessionId, target) => navigators.get(sessionId)?.jumpTo(target) ?? false
  ctx.provide('annotationSelection', selectionActions)
  ctx.inject(['uiConversation', 'slots'], scope => {
    scope.effect(() => scope.uiConversation.userText.register(sentAnnotationRule), 'annotation: sent text projection')
    scope.slots.inject('conversation.user.text.node', () => scope.slots.register({
      name: 'conversation.user.text.node', key: SENT_ANNOTATION, priority: 100, locale: NS,
      inject: sessionId => ({ onJump: target => jumpTo(sessionId, target) }),
    }, SentAnnotations))
  })
  ctx.inject(['inputTriggers', 'slots', 'sessions', 'uiConversation'], (scope) => {
    const nativeSelection = typeof scope.uiConversation.interactions?.register === 'function'
    const reportError = (sessionId, message) => {
      const actx = scope.sessions.scope(sessionId)
      if (actx) scope.get('conversation')?.input?.for(actx).notify('error', message)
    }
    if (nativeSelection) {
      scope.effect(() => scope.uiConversation.interactions.register({
        id: 'eduwork-annotation', onInteraction(request) {
          if (request.trigger !== 'selection' || request.readText() === null) return
          const session = scope.sessions.binding(request.sessionId)?.session.getSnapshot()
          if (!session || session.removed || (session.subagent !== null
            && (session.subagent.address.mode !== 'continuable' || session.subagent.parentAvailable !== true))) return
          request.open()
        },
      }), 'annotation: native selection')
      // Slot shadowing is ascending: rank before the official Quote entry at
      // priority 0. Disposing this plugin restores its original renderer.
      // The second key also works without message-quotes.
      for (const key of ['quote', 'eduwork-annotation']) scope.slots.inject('conversation.chat.text-interaction', () => scope.slots.register({
        name: 'conversation.chat.text-interaction', key, priority: -100, locale: NS,
        inject: sessionId => ({ sessionId, previews, selectionActions, editors,
          reportError: message => reportError(sessionId, message) }),
      }, NativeSelectionToolbar))
    }
    // Codec-only source: the official submit path serializes our chips, and
    // the empty candidate group never shows in the @ menu.
    scope.effect(() => scope.inputTriggers.registerSource({
      trigger: '@', name: SOURCE, order: 1000, showGroupTitle: false,
      candidates: async () => [],
      onPick: () => undefined,
      openReference(session, value) {
        const annotation = decode(value.ref)
        if (annotation === undefined) return false
        const actx = scope.sessions.scope(session.sessionId)
        const input = actx && scope.get('conversation')?.input?.for(actx)
        const matches = annotations(input?.state.getSnapshot().occurrences ?? []).filter(item => item.ref === value.ref)
        // A copied chip may have the same payload twice. Do not guess which
        // occurrence was clicked: let the native-order list disambiguate.
        previews.open(session.sessionId, matches.length > 1 ? { kind: 'list' } : matches.length === 1
          ? entryPanel(matches[0]) : { kind: 'entry', ref: value.ref, annotation })
        if (matches.length <= 1 && annotation.origin?.messageId) {
          jumpTo(session.sessionId, {
            id: matches.length === 1 ? `pending:${matches[0].occurrenceId}` : undefined,
            occurrenceId: matches[0]?.occurrenceId,
            quote: annotation.quote,
            origin: annotation.origin,
            context: annotation.context,
          })
        }
        return true
      },
      codec: {
        clipboardText: (ref) => { const annotation = decode(ref); return annotation ? text(annotation, t) : '' },
        serialize: async (ref) => {
          const annotation = decode(ref)
          if (annotation === undefined) throw new Error(t('invalid'))
          return fragment(annotation)
        },
      },
    }), 'annotation: reference source')
    scope.slots.inject('conversation.chat.user.decorate', () => scope.slots.register({
      name: 'conversation.chat.user.decorate', id: 'eduwork-annotation', locale: NS,
      inject: sessionId => ({ onJump: target => jumpTo(sessionId, target) }),
    }, AnnotatedContent))
    scope.slots.inject('conversation.input.overlay', () => scope.slots.register({
      name: 'conversation.input.overlay', id: 'eduwork-annotation', order: 10, locale: NS,
      inject: sessionId => ({
        sessionId, previews, selectionActions, editors, navigators,
        onJump: target => jumpTo(sessionId, target),
        nativeSelection,
        reportError(message) {
          const actx = scope.sessions.scope(sessionId)
          if (actx) scope.get('conversation')?.input?.for(actx).notify('error', message)
        },
        insert(value, inputActions) {
          const actx = scope.sessions.scope(sessionId)
          if (actx === undefined) return false
          const caret = inputActions.captureInsertion()
          const span = { start: caret.end, end: caret.end, draftRev: caret.draftRev }
          const input = scope.get('conversation')?.input?.for(actx)
          const accepted = actx.bail(actx, 'slash/input-insert-reference', { reference: value, span }) === true
          if (accepted) input?.focus()
          else input?.notify('error', t('insertFailed'))
          return accepted
        },
        mutate(expected, value, inputActions) {
          const actx = scope.sessions.scope(sessionId)
          const input = actx && scope.get('conversation')?.input?.for(actx)
          if (!input) return false
          // rc.1's InputState omits native quotes; its semantic snapshot retains
          // them. This read-only facade adapter never reaches into Lexical or
          // browser storage. Fail closed if the new facade lacks the snapshot.
          const document = nativeSelection ? input.draftSnapshot : undefined
          if (nativeSelection && document === undefined) return false
          const span = occurrenceSpan(input.state.getSnapshot(), expected, document)
          if (!span) return false
          const accepted = value === null ? inputActions.insertText('', span)
            : actx.bail(actx, 'slash/input-insert-reference', { reference: value, span }) === true
          if (accepted) input.focus()
          return accepted
        },
      }),
    }, AnnotationOverlay))
    for (const [name, component] of [
      ['conversation.input.left', AnnotationCount],
      // The official tail slot stays visible on older replies and can wrap.
      // The icon-actions row deliberately hides on hover and has fixed height.
      ['conversation.chat.turnTail', MessageAnnotations],
    ]) scope.slots.inject(name, () => scope.slots.register({
      name, id: 'eduwork-annotation', order: 10, locale: NS,
      inject: sessionId => ({ sessionId, previews, onJump: target => jumpTo(sessionId, target) }),
    }, component))
  })
}
