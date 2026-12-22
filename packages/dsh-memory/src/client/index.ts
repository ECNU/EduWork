import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconCloseOutlineRegular, IconSearchOutlineRegular, Input, Modal, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import memoryRemote from './remote.js'
import { bindMemoryCitations } from './citations.js'

export const inject = ['slots', 'locale', 'remote', 'configForms']

const h = React.createElement
const NS = 'settings.localMemory'
const SETTINGS_NAMESPACE = 'memories'
const PAGE_SIZE = 10
const border = 'var(--dsw-alias-border-l2, #e4e7ee)'
const primary = 'var(--dsw-alias-label-primary, #17191c)'
const secondary = 'var(--dsw-alias-label-secondary, #6f737a)'
const panel = 'var(--dsw-alias-bg-module-platform, #f7f8fa)'

const KIND_KEYS = Object.freeze({
  fact: 'kindFact',
  preference: 'kindPreference',
  decision: 'kindDecision',
  lesson: 'kindLesson',
  todo: 'kindTodo',
  note: 'kindNote',
})

const MEMORY_UI_STYLES = `
.dsh-memory-manager-dialog {
  width: min(920px, 100%);
  min-height: min(640px, 100%);
  max-height: min(760px, 100%);
  gap: 0;
  padding-bottom: 0;
}
.dsh-memory-manager-content {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.dsh-memory-manager-content > :has(.dsh-memory-manager-body) {
  flex: 1 1 auto;
  min-height: 0;
  margin-top: 14px;
}
.dsh-memory-manager-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}
.dsh-memory-manager-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding-bottom: 12px;
}
.dsh-memory-search-wrap {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
}
.dsh-memory-search-input {
  width: 100%;
  box-sizing: border-box;
}
.dsh-memory-search-input.has-clear {
  padding-right: 30px;
}
.dsh-memory-search-input input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
  display: none;
}
.dsh-memory-search-clear {
  position: absolute;
  top: 50%;
  right: 4px;
  transform: translateY(-50%);
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  color: var(--dsw-alias-label-tertiary, #8c9199);
}
@media (hover: hover) {
  .dsh-memory-search-clear:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary, #17191c);
  }
}
.dsh-memory-search-clear:focus-visible {
  color: var(--dsw-alias-label-primary, #17191c);
}
.dsh-memory-toolbar-count {
  flex: none;
  color: var(--dsw-alias-label-secondary, #6f737a);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-memory-manager-list {
  flex: 1 1 auto;
  min-height: 220px;
  max-height: min(68vh, 560px);
  overflow-y: auto;
  padding-bottom: 18px;
}
.dsh-memory-manager-dialog > :has(.dsh-memory-manager-footer) {
  flex: none;
  padding: 12px 24px;
  border-top: 1px solid var(--dsw-alias-border-l1, #e4e7ee);
  background: var(--dsw-alias-bg-module-platform, #f7f8fa);
}
.dsh-memory-manager-footer {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}
.dsh-memory-card {
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l1, #e4e7ee);
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-1, #fff);
  transition: border-color 120ms ease;
}
.dsh-memory-card:hover {
  border-color: var(--dsw-alias-border-l2, #d4d8e0);
}
.dsh-memory-row-btn {
  color: var(--dsw-alias-label-secondary, #6f737a);
  font-weight: 500;
}
@media (hover: hover) {
  .dsh-memory-row-btn:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary, #17191c);
  }
}
.dsh-memory-row-btn:focus-visible {
  color: var(--dsw-alias-label-primary, #17191c);
}
.dsh-memory-row-danger-btn {
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c63b3b) 72%, var(--dsw-alias-label-secondary, #6f737a));
  font-weight: 500;
}
@media (hover: hover) {
  .dsh-memory-row-danger-btn:hover:not(:disabled) {
    color: var(--dsw-alias-state-error-primary, #c63b3b);
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d74b4b) 10%, transparent);
  }
}
.dsh-memory-row-danger-btn:focus-visible {
  color: var(--dsw-alias-state-error-primary, #c63b3b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d74b4b) 10%, transparent);
}
.dsh-memory-row-divider {
  width: 1px;
  height: 12px;
  margin: 0 4px;
  background: var(--dsw-alias-border-l2, #e4e7ee);
  flex: none;
}
.dsh-memory-status-msg {
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1f6f4a) 55%, var(--dsw-alias-label-primary, #17191c));
}
.dsh-memory-danger-btn {
  --dsh-button-outline-color: var(--dsw-alias-state-error-primary, #d74b4b);
  color: var(--dsw-alias-state-error-primary, #c63b3b);
  flex-shrink: 0;
  white-space: nowrap;
}
.dsh-memory-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 10px;
  border: 1px solid var(--dsw-alias-border-l3, #c9cdd5);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary, #17191c);
  font: inherit;
  font-size: 13px;
  line-height: 1.55;
}
.dsh-memory-textarea:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, currentColor));
}
.dsh-memory-edit-hint {
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary, #8c9199);
  font-size: 11px;
}
`

let styleUsers = 0
let styleNode = null

function attachMemoryStyles() {
  if (typeof document === 'undefined' || !document.head) return () => {}
  styleUsers += 1
  if (!styleNode || !styleNode.isConnected) {
    styleNode = document.createElement('style')
    styleNode.dataset.dshMemoryUi = 'true'
    styleNode.textContent = MEMORY_UI_STYLES
    document.head.append(styleNode)
  }
  return () => {
    styleUsers = Math.max(0, styleUsers - 1)
    if (styleUsers === 0 && styleNode) {
      styleNode.remove()
      styleNode = null
    }
  }
}

const zh = {
  nav: '个性化', title: '记忆', intro: '让应用在不同对话之间记住有用的信息。记忆仅保存在这台设备上。',
  enable: '启用本地记忆', enableHint: '允许应用使用和生成本地记忆。默认开启，可随时关闭。',
  search: '允许检索过往对话', searchHint: '需要连续上下文或原始依据时，在本机搜索相关对话，并保留可追溯的会话引用。不会把全部历史对话注入当前上下文。',
  external: '允许从使用工具的聊天生成记忆', externalHint: '开启后，Web、邮件、文件和其他工具参与的聊天可以自动产生记忆；保存的记忆仍会保留来源引用。',
  chat: '对话控制', chatHint: '在任一对话输入 /memories，可单独控制该对话是否使用记忆、检索过往对话以及参与后续生成。',
  data: '本地数据', count: '已保存 {count} 条记忆，另有 {suppressed} 条遗忘标记。', export: '导出', import: '导入', manage: '管理记忆', closeManager: '关闭记忆管理',
  manageTitle: '目前记住的内容', manageHint: '查看和纠正语义记忆。来源仅供追溯，不能在这里修改。',
  searchMemory: '搜索记忆', clearSearch: '清空搜索', loadingRecords: '正在加载记忆…', empty: '没有匹配的记忆。',
  edit: '修改', save: '保存修改', cancel: '取消', editShortcutsHint: 'Esc 取消，Ctrl/Cmd+Enter 保存',
  kindFact: '事实', kindPreference: '偏好', kindDecision: '决定', kindLesson: '经验', kindTodo: '待办', kindNote: '笔记', scopeProject: '当前项目',
  pageStatus: '第 {page} / {pages} 页，共 {total} 条', previousPage: '上一页', nextPage: '下一页',
  retain: '保留', unretain: '取消保留', retained: '用户已保留', retainHint: '保留后不会因长期未使用或容量不足而被自动淘汰。',
  remove: '删除', removeHint: '删除当前记录；以后仍可能从新证据中重新记住。',
  forgetOne: '遗忘且不再自动记住', confirmForget: '确认遗忘', forgetHint: '删除当前记录，并阻止旧证据自动生成相同记忆。',
  undo: '撤销', undoCorrection: '撤销上次修改', corrected: '用户已纠正', source: '来源', noSource: '没有来源记录',
  updated: '修改已保存。', correctionUndone: '已撤销上次修改。', removed: '记忆已删除，可在 30 秒内撤销。',
  retainedNow: '此记忆已保留，不会被自动淘汰。', retentionRemoved: '已取消保留；此记忆将重新参与自动淘汰。',
  forgotten: '记忆已遗忘且不会从旧证据自动重建，可在 30 秒内撤销。', restored: '记忆已恢复。',
  delete: '删除记忆', deleteAgain: '再次点击，删除全部', deleteHint: '永久删除这台设备上的全部语义记忆和遗忘标记。此操作无法撤销。',
  loading: '正在读取记忆设置…', unavailable: '当前连接无法维护记忆设置。',
  exported: '记忆已导出。', imported: '已导入 {imported} 条，合并 {merged} 条，跳过 {skipped} 条。', deleted: '本地记忆已全部删除。',
}
const en = {
  nav: 'Personalization', title: 'Memory', intro: 'Let the app remember useful details across chats. Memory stays on this device.',
  enable: 'Enable local memories', enableHint: 'Allow the app to use and generate local memories. On by default and always under your control.',
  search: 'Reference prior chats', searchHint: 'When continuity or primary evidence matters, search relevant chats on this device and retain a traceable conversation citation. Full history is never injected wholesale.',
  external: 'Allow local memory generation from tool-assisted chats', externalHint: 'When enabled, chats using web, mail, files, and other tools may generate memories automatically. Saved memories retain source citations.',
  chat: 'Chat controls', chatHint: 'Type /memories in any chat to control memory use, prior-chat retrieval, and whether that chat contributes to future memory generation.',
  data: 'Local data', count: '{count} memories saved, plus {suppressed} forget markers.', export: 'Export', import: 'Import', manage: 'Manage memories', closeManager: 'Close memory manager',
  manageTitle: 'What the app remembers', manageHint: 'Review and correct semantic memories. Sources are read-only evidence.',
  searchMemory: 'Search memories', clearSearch: 'Clear search', loadingRecords: 'Loading memories…', empty: 'No matching memories.',
  edit: 'Edit', save: 'Save changes', cancel: 'Cancel', editShortcutsHint: 'Esc to cancel, Ctrl/Cmd+Enter to save',
  kindFact: 'Fact', kindPreference: 'Preference', kindDecision: 'Decision', kindLesson: 'Lesson', kindTodo: 'Todo', kindNote: 'Note', scopeProject: 'Project',
  pageStatus: 'Page {page} of {pages}, {total} total', previousPage: 'Previous', nextPage: 'Next',
  retain: 'Retain', unretain: 'Stop retaining', retained: 'Retained by user', retainHint: 'Retained memories are never removed for age or capacity.',
  remove: 'Delete', removeHint: 'Delete this record; new evidence may allow it to be learned again.',
  forgetOne: 'Forget and prevent relearning', confirmForget: 'Confirm forget', forgetHint: 'Delete this record and prevent old evidence from automatically recreating it.',
  undo: 'Undo', undoCorrection: 'Undo last edit', corrected: 'Corrected by user', source: 'Sources', noSource: 'No source recorded',
  updated: 'Changes saved.', correctionUndone: 'The last edit was undone.', removed: 'Memory deleted. You can undo for 30 seconds.',
  retainedNow: 'This memory is retained and will not be removed automatically.', retentionRemoved: 'Retention removed; this memory can be evicted automatically again.',
  forgotten: 'Memory forgotten and blocked from automatic relearning. You can undo for 30 seconds.', restored: 'Memory restored.',
  delete: 'Delete memories', deleteAgain: 'Click again to delete all', deleteHint: 'Permanently delete all semantic memories and forget markers on this device. This cannot be undone.',
  loading: 'Loading Memory settings…', unavailable: 'Memory settings are unavailable for this connection.',
  exported: 'Memories exported.', imported: 'Imported {imported}, merged {merged}, skipped {skipped}.', deleted: 'All local memories were deleted.',
}

function format(template, values) {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, String(value)), template)
}

function localizeKind(kind, t) {
  const key = KIND_KEYS[kind]
  return key ? t(key) : kind
}

function ToggleRow({ title, hint, checked, disabled, onChange, last = false }) {
  return h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 28, padding: '18px 0', borderBottom: last ? 'none' : `1px solid ${border}` } },
    h('div', { style: { minWidth: 0 } },
      h('div', { style: { color: primary, fontSize: 14, fontWeight: 600, lineHeight: 1.5 } }, title),
      h('div', { style: { maxWidth: 620, marginTop: 3, color: secondary, fontSize: 12, lineHeight: 1.55 } }, hint),
    ),
    h(Switch, { checked, disabled, label: title, onChange }),
  )
}

function sourceText(source) {
  if (source.uri) return source.uri
  if (source.kind === 'session' && source.sessionId) return source.label || 'session'
  if (source.kind === 'tool' && source.toolName) return `${source.toolName}${source.callId ? `#${source.callId}` : ''}`
  return source.label || source.kind
}

function MemoryCard({ record, t, busy, editing, draft, forgetArmed, onEdit, onDraft, onSave, onCancel, onUndoEdit, onRetention, onDelete, onForget }) {
  const sources = (record.sources ?? []).map(sourceText).filter(Boolean).slice(0, 3)
  const textareaRef = useRef(null)
  const editButtonRef = useRef(null)
  const wasEditingRef = useRef(false)
  const actionsRef = useRef({ onSave, onCancel, busy, draft })
  actionsRef.current = { onSave, onCancel, busy, draft }

  useEffect(() => {
    if (editing) {
      wasEditingRef.current = true
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      if (typeof el.setSelectionRange === 'function') el.setSelectionRange(end, end)
      // Attach directly on the textarea node so Escape stops before useModalLayer's
      // document bubble listener can dismiss the enclosing Modal.
      const onKeyDown = event => {
        if (event.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault()
          event.stopPropagation()
          actionsRef.current.onCancel()
          return
        }
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          if (actionsRef.current.busy === '' && actionsRef.current.draft.trim() !== '') {
            actionsRef.current.onSave()
          }
        }
      }
      el.addEventListener('keydown', onKeyDown)
      return () => el.removeEventListener('keydown', onKeyDown)
    }
    if (wasEditingRef.current) {
      wasEditingRef.current = false
      editButtonRef.current?.focus()
    }
  }, [editing])

  return h('article', { className: 'dsh-memory-card' },
    h('div', { style: { display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } },
      h(Tag, { tone: 'neutral' }, localizeKind(record.kind, t)),
      record.scope === 'project' && h(Tag, { tone: 'quiet' }, t('scopeProject')),
      record.userEditedAt && h(Tag, { tone: 'info' }, t('corrected')),
      record.userPinnedAt && h(Tag, { tone: 'info' }, t('retained')),
    ),
    editing
      ? h('textarea', {
          ref: textareaRef,
          className: 'dsh-memory-textarea',
          autoFocus: true,
          value: draft, onChange: event => onDraft(event.currentTarget.value), maxLength: 2000,
          'aria-label': t('edit'), rows: 4,
        })
      : h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: primary, fontSize: 13, lineHeight: 1.6 } }, record.content),
    h('div', { style: { marginTop: 9, color: secondary, fontSize: 11, lineHeight: 1.5 } },
      h('span', { style: { fontWeight: 600 } }, `${t('source')}: `),
      sources.length > 0 ? sources.join(' · ') : t('noSource'),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 10, marginLeft: editing ? 0 : -10 } },
      editing
        ? [
            h(Button, { key: 'save', variant: 'primary', size: 'sm', disabled: busy !== '' || draft.trim() === '', onClick: onSave }, t('save')),
            h(Button, { key: 'cancel', variant: 'outline', size: 'sm', disabled: busy !== '', onClick: onCancel }, t('cancel')),
            h('span', { key: 'hint', className: 'dsh-memory-edit-hint' }, t('editShortcutsHint')),
          ]
        : [
            h(Button, { key: 'edit', ref: editButtonRef, variant: 'ghost', size: 'sm', className: 'dsh-memory-row-btn', disabled: busy !== '', onClick: onEdit }, t('edit')),
            h(Button, { key: 'retain', variant: 'ghost', size: 'sm', className: 'dsh-memory-row-btn', title: t('retainHint'), disabled: busy !== '', onClick: onRetention }, record.userPinnedAt ? t('unretain') : t('retain')),
            record.previousContent && h(Button, { key: 'undo-edit', variant: 'ghost', size: 'sm', className: 'dsh-memory-row-btn', disabled: busy !== '', onClick: onUndoEdit }, t('undoCorrection')),
            h('span', { key: 'divider', className: 'dsh-memory-row-divider', 'aria-hidden': true }),
            h(Button, { key: 'delete', variant: 'ghost', size: 'sm', className: 'dsh-memory-row-danger-btn', title: t('removeHint'), disabled: busy !== '', onClick: onDelete }, t('remove')),
            h(Button, {
              key: 'forget',
              variant: forgetArmed ? 'outline' : 'ghost',
              size: 'sm',
              className: forgetArmed ? 'dsh-memory-danger-btn' : 'dsh-memory-row-danger-btn',
              title: t('forgetHint'),
              disabled: busy !== '',
              onClick: onForget,
            }, forgetArmed ? t('confirmForget') : t('forgetOne')),
          ],
    ),
  )
}

async function unwrap(operation) {
  const result = await operation
  if (result?.ok === true) return result.value
  throw new Error(result?.error?.message || result?.error?.code || 'Memory service unavailable')
}

function MemorySection({ t, service }) {
  const snapshot = useSyncExternalStore(
    listener => service.settings.subscribe(listener),
    () => service.settings.getSnapshot(),
    () => service.settings.getSnapshot(),
  )
  const [stats, setStats] = useState({ total: 0, suppressed: 0 })
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [managing, setManaging] = useState(false)
  const [records, setRecords] = useState({ total: 0, offset: 0, limit: PAGE_SIZE, items: [] })
  const [loadingRecords, setLoadingRecords] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [editingId, setEditingId] = useState('')
  const [draft, setDraft] = useState('')
  const [forgetArmed, setForgetArmed] = useState('')
  const [undoToken, setUndoToken] = useState('')
  const fileInput = useRef(null)
  const searchInputRef = useRef(null)
  const recordsRequestSeq = useRef(0)
  const prevManagingRef = useRef(false)
  const prevQueryRef = useRef('')

  const refresh = () => service.stats().then(setStats)
  const refreshRecords = async (value = query, pageIndex = page) => {
    const seq = ++recordsRequestSeq.current
    setLoadingRecords(true)
    try {
      const request = targetPage => JSON.stringify({ query: value, offset: targetPage * PAGE_SIZE, limit: PAGE_SIZE })
      let result = await service.listRecords(request(pageIndex))
      if (seq !== recordsRequestSeq.current) return null
      const lastPage = Math.max(0, Math.ceil(result.total / PAGE_SIZE) - 1)
      if (pageIndex > lastPage) {
        setPage(lastPage)
        result = await service.listRecords(request(lastPage))
        if (seq !== recordsRequestSeq.current) return null
      }
      setRecords(result)
      return result
    } finally {
      if (seq === recordsRequestSeq.current) setLoadingRecords(false)
    }
  }
  const closeManager = () => {
    recordsRequestSeq.current += 1
    setLoadingRecords(false)
    setManaging(false)
    setEditingId('')
    setDraft('')
    setForgetArmed('')
  }

  useEffect(() => attachMemoryStyles(), [])
  useEffect(() => { refresh().catch(cause => setError(String(cause?.message ?? cause))) }, [])
  useEffect(() => {
    if (!deleteArmed) return
    const timer = window.setTimeout(() => setDeleteArmed(false), 5000)
    return () => window.clearTimeout(timer)
  }, [deleteArmed])
  useEffect(() => {
    if (!forgetArmed) return
    const timer = window.setTimeout(() => setForgetArmed(''), 5000)
    return () => window.clearTimeout(timer)
  }, [forgetArmed])
  useEffect(() => {
    if (!managing) {
      prevManagingRef.current = false
      prevQueryRef.current = query
      return
    }
    const justOpened = !prevManagingRef.current
    const queryChanged = prevQueryRef.current !== query
    prevManagingRef.current = true
    prevQueryRef.current = query
    const delay = !justOpened && queryChanged ? 180 : 0
    if (delay === 0) {
      void refreshRecords(query, page).catch(cause => setError(String(cause?.message ?? cause)))
      return
    }
    setLoadingRecords(true)
    const timer = window.setTimeout(() => {
      void refreshRecords(query, page).catch(cause => setError(String(cause?.message ?? cause)))
    }, delay)
    return () => window.clearTimeout(timer)
  }, [managing, query, page])

  if (snapshot.status === 'loading') return h('div', { style: { padding: '12px 0' } }, t('loading'))
  if (snapshot.status !== 'ready') return h('p', { role: 'alert' }, t('unavailable'))
  const values = snapshot.value ?? {}
  const enabled = values.enabled === true
  const search = values.search_prior_chats !== false
  const external = values.disable_on_external_context === false
  const writable = snapshot.writable === true

  const run = async (key, action, success) => {
    setBusy(key); setError(''); setMessage('')
    try {
      await action()
      if (success) setMessage(success)
      await refresh()
      if (managing) await refreshRecords(query, page)
      return true
    }
    catch (cause) { setError(String(cause?.message ?? cause)); return false }
    finally { setBusy('') }
  }
  const exportData = () => run('export', async () => {
    const document = await service.exportData()
    const blob = new Blob([document], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = window.document.createElement('a')
    anchor.href = url
    anchor.download = `dsh-local-memory-${new Date().toISOString().slice(0, 10)}.json`
    anchor.click()
    URL.revokeObjectURL(url)
  }, t('exported'))
  const importData = event => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    void run('import', async () => {
      const result = await service.importData(await file.text())
      setMessage(format(t('imported'), result))
    })
  }
  const deleteAll = () => {
    if (!deleteArmed) { setDeleteArmed(true); return }
    setDeleteArmed(false)
    void run('delete', () => service.deleteAll('delete-local-memories'), t('deleted'))
  }
  const editRecord = record => { setEditingId(record.id); setDraft(record.content); setForgetArmed('') }
  const saveRecord = record => {
    void run(`edit:${record.id}`, () => service.updateRecord(JSON.stringify({ id: record.id, content: draft })), t('updated'))
      .then(saved => { if (saved) { setEditingId(''); setDraft('') } })
  }
  const undoRecordUpdate = record => {
    void run(`undo-edit:${record.id}`, () => service.undoRecordUpdate(record.id), t('correctionUndone'))
  }
  const setRecordRetention = record => {
    const pinned = !record.userPinnedAt
    void run(`retain:${record.id}`, () => service.setRecordPinned(JSON.stringify({ id: record.id, pinned })), pinned ? t('retainedNow') : t('retentionRemoved'))
  }
  const removeRecord = (record, mode) => {
    if (mode === 'forget' && forgetArmed !== record.id) { setForgetArmed(record.id); return }
    setForgetArmed('')
    void run(`${mode}:${record.id}`, async () => {
      const result = await service.deleteRecord(JSON.stringify({ id: record.id, mode }))
      setUndoToken(result.undoToken || '')
      setEditingId('')
      setDraft('')
    }, mode === 'forget' ? t('forgotten') : t('removed'))
  }
  const undoDelete = () => {
    const token = undoToken
    if (!token) return
    void run('undo-delete', async () => {
      await service.undoDelete(token)
      setUndoToken('')
    }, t('restored'))
  }

  const totalPages = Math.ceil(records.total / PAGE_SIZE)
  const showPagination = totalPages > 1
  const pageStatusText = format(t('pageStatus'), {
    page: records.total === 0 ? 0 : page + 1,
    pages: totalPages,
    total: records.total,
  })

  return h('div', { style: { width: '100%', maxWidth: 760, color: primary } },
    h('div', { style: { marginBottom: 22 } },
      h('div', null,
        h('h2', { style: { margin: '0 0 6px', fontSize: 21, lineHeight: 1.3 } }, t('title')),
        h('p', { style: { margin: 0, color: secondary, fontSize: 13, lineHeight: 1.6 } }, t('intro')),
      ),
    ),
    h('section', { style: { padding: '0 18px', border: `1px solid ${border}`, borderRadius: 12, background: panel } },
      h(ToggleRow, { title: t('enable'), hint: t('enableHint'), checked: enabled, disabled: !writable || busy !== '', onChange: value => { void service.settings.set('enabled', value) } }),
      h(ToggleRow, { title: t('search'), hint: t('searchHint'), checked: search, disabled: !writable || !enabled || busy !== '', onChange: value => { void service.settings.set('search_prior_chats', value) } }),
      h(ToggleRow, { title: t('external'), hint: t('externalHint'), checked: external, disabled: !writable || !enabled || busy !== '', last: true, onChange: value => { void service.settings.set('disable_on_external_context', !value) } }),
    ),
    h('section', { style: { marginTop: 24 } },
      h('h3', { style: { margin: '0 0 5px', fontSize: 14 } }, t('chat')),
      h('p', { style: { margin: 0, color: secondary, fontSize: 12, lineHeight: 1.6 } }, t('chatHint')),
    ),
    h('section', { style: { marginTop: 24, paddingTop: 20, borderTop: `1px solid ${border}` } },
      h('h3', { style: { margin: '0 0 5px', fontSize: 14 } }, t('data')),
      h('p', { style: { margin: '0 0 12px', color: secondary, fontSize: 12, fontVariantNumeric: 'tabular-nums' } }, format(t('count'), { count: stats.total, suppressed: stats.suppressed })),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: () => { setPage(0); setLoadingRecords(true); setManaging(true) } }, t('manage')),
        h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: exportData }, t('export')),
        h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: () => fileInput.current?.click() }, t('import')),
        h('input', { ref: fileInput, type: 'file', accept: 'application/json,.json', hidden: true, onChange: importData }),
      ),
    ),
    h('section', { style: { marginTop: 24, padding: '16px 18px', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d74b4b) 35%, transparent)', borderRadius: 12 } },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 22 } },
        h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
          h('div', { style: { fontSize: 13, fontWeight: 650 } }, t('delete')),
          h('div', { style: { marginTop: 3, color: secondary, fontSize: 12, lineHeight: 1.5 } }, t('deleteHint')),
        ),
        h(Button, { variant: 'outline', size: 'sm', className: 'dsh-memory-danger-btn', disabled: busy !== '' || stats.total + stats.suppressed === 0, onClick: deleteAll }, deleteArmed ? t('deleteAgain') : t('delete')),
      ),
    ),
    !managing && error && h('p', { role: 'alert', style: { margin: '12px 0 0', color: 'var(--dsw-alias-state-error-primary, #c63b3b)', fontSize: 12 } }, error),
    !managing && message && h('div', { role: 'status', className: 'dsh-memory-status-msg', style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 12 } },
      h('span', null, message),
      undoToken && h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: undoDelete }, t('undo')),
    ),
    h(Modal, {
      open: managing,
      onClose: closeManager,
      title: t('manageTitle'),
      closeLabel: t('closeManager'),
      description: t('manageHint'),
      className: 'dsh-memory-manager-dialog',
      contentClassName: 'dsh-memory-manager-content',
      footer: showPagination
        ? h('div', { className: 'dsh-memory-manager-footer' },
            h('span', { style: { color: secondary, fontSize: 12, fontVariantNumeric: 'tabular-nums' } }, pageStatusText),
            h('div', { style: { display: 'flex', gap: 8 } },
              h(Button, {
                variant: 'outline', size: 'sm',
                disabled: busy !== '' || page === 0,
                onClick: () => setPage(value => Math.max(0, value - 1)),
              }, t('previousPage')),
              h(Button, {
                variant: 'outline', size: 'sm',
                disabled: busy !== '' || (page + 1) * PAGE_SIZE >= records.total,
                onClick: () => setPage(value => value + 1),
              }, t('nextPage')),
            ),
          )
        : undefined,
    },
      h('div', { className: 'dsh-memory-manager-body' },
        h('div', { className: 'dsh-memory-manager-toolbar' },
          h('div', { className: 'dsh-memory-search-wrap' },
            h(Input, {
              ref: searchInputRef,
              type: 'search',
              className: query ? 'dsh-memory-search-input has-clear' : 'dsh-memory-search-input',
              icon: h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
              value: query,
              placeholder: t('searchMemory'),
              'aria-label': t('searchMemory'),
              'data-modal-autofocus': '',
              onChange: event => { setQuery(event.currentTarget.value); setPage(0) },
            }),
            query !== '' && h(Button, {
              type: 'button',
              variant: 'ghost',
              size: 'sm',
              className: 'dsh-memory-search-clear',
              'aria-label': t('clearSearch'),
              title: t('clearSearch'),
              onMouseDown: event => event.preventDefault(),
              onClick: () => {
                searchInputRef.current?.focus()
                setQuery('')
                setPage(0)
              },
            }, h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true })),
          ),
          !showPagination && !loadingRecords && h('span', { className: 'dsh-memory-toolbar-count' }, pageStatusText),
        ),
        (error || message) && h('div', { style: { flex: 'none', paddingBottom: 12 } },
          error && h('p', { role: 'alert', style: { margin: 0, color: 'var(--dsw-alias-state-error-primary, #c63b3b)', fontSize: 12 } }, error),
          message && h('div', { role: 'status', className: 'dsh-memory-status-msg', style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 } },
            h('span', null, message),
            undoToken && h(Button, { variant: 'outline', size: 'sm', disabled: busy !== '', onClick: undoDelete }, t('undo')),
          ),
        ),
        h('div', { className: 'dsh-memory-manager-list' },
          loadingRecords && records.items.length === 0
            ? h('p', { role: 'status', style: { margin: '18px 0', color: secondary, fontSize: 12 } }, t('loadingRecords'))
            : records.items.length === 0
              ? h('p', { style: { margin: '18px 0', color: secondary, fontSize: 12 } }, t('empty'))
              : h('div', { style: { display: 'grid', gap: 10 } }, records.items.map(record => h(MemoryCard, {
                  key: record.id, record, t, busy, editing: editingId === record.id, draft,
                  forgetArmed: forgetArmed === record.id,
                  onEdit: () => editRecord(record), onDraft: setDraft, onSave: () => saveRecord(record),
                  onCancel: () => { setEditingId(''); setDraft('') }, onUndoEdit: () => undoRecordUpdate(record),
                  onRetention: () => setRecordRetention(record),
                  onDelete: () => removeRecord(record, 'delete'), onForget: () => removeRecord(record, 'forget'),
                }))),
        ),
      ),
    ),
  )
}

export async function apply(ctx) {
  const disposeRemote = await ctx.remote.$mount(memoryRemote)
  ctx.effect(() => attachMemoryStyles(), 'memory-native: ui styles')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'memory-native: personalization dictionaries')
  ctx.inject(['sessions', 'workspaces', 'uiWorkspace'], scope => {
    scope.effect(() => bindMemoryCitations(document, scope), 'memory-native: session citations')
  })
  ctx.inject(['remote.localMemories'], surface => {
    const settings = surface.configForms.get(SETTINGS_NAMESPACE)
    const service = {
      settings,
      stats: () => unwrap(surface.remote.localMemories.stats()),
      listRecords: request => unwrap(surface.remote.localMemories.listRecords(request)),
      updateRecord: request => unwrap(surface.remote.localMemories.updateRecord(request)),
      setRecordPinned: request => unwrap(surface.remote.localMemories.setRecordPinned(request)),
      undoRecordUpdate: id => unwrap(surface.remote.localMemories.undoRecordUpdate(id)),
      deleteRecord: request => unwrap(surface.remote.localMemories.deleteRecord(request)),
      undoDelete: token => unwrap(surface.remote.localMemories.undoDelete(token)),
      deleteAll: confirmation => unwrap(surface.remote.localMemories.deleteAll(confirmation)),
      exportData: () => unwrap(surface.remote.localMemories.exportData()),
      importData: document => unwrap(surface.remote.localMemories.importData(document)),
    }
    surface.slots.inject('settings.section', () => surface.slots.register({
      name: 'settings.section', id: 'personalization', order: 15,
      label: () => surface.locale.bind(NS)('nav'), locale: NS,
      inject: () => ({ service }),
    }, MemorySection))
  })
  return async () => { await disposeRemote() }
}

export { MemorySection }
