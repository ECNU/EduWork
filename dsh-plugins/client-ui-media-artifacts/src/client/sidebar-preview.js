import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { parseFileAddress, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { basename, extension, resolveSessionFilePath } from './deliverable-utils.js'

const h = React.createElement
const id = '@eduwork/workspace-artifact-preview'
// The pinned official document preview owns Office as well as PDF, images,
// HTML and text. Only register the audio/video formats it does not render.
const renderedExtensions = ['mp3', 'wav', 'ogg', 'opus', 'm4a', 'aac', 'flac', 'mp4', 'webm', 'mov']
const button = { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 7, padding: '5px 9px', background: 'var(--dsw-alias-bg-base)', color: 'inherit', cursor: 'pointer', fontSize: 12 }

function detectLocale(explicit) {
  const raw = typeof explicit === 'string' && explicit.trim()
    ? explicit
    : (typeof document !== 'undefined' ? document.documentElement?.lang : '')
  return /^en\b/iu.test(String(raw || '')) ? 'en' : 'zh'
}

export function formatPreviewError(error, locale) {
  const lang = detectLocale(locale)
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = typeof error?.message === 'string'
    ? error.message
    : typeof error === 'string'
      ? error
      : ''
  const limitMatch = /exceeds the (\d+)\s*MB inline preview limit/iu.exec(message)
  const limitMB = Number.isFinite(error?.details?.limitMB)
    ? error.details.limitMB
    : limitMatch ? Number(limitMatch[1]) : undefined

  if (code === 'ARTIFACT_PREVIEW_TOO_LARGE' || limitMatch) {
    if (lang === 'en') {
      return limitMB
        ? `File exceeds the ${limitMB} MB inline preview limit; use Open with app instead.`
        : 'File exceeds the inline preview size limit; use Open with app instead.'
    }
    return limitMB
      ? `文件超过 ${limitMB} MB 内联预览上限，请改用本机应用打开。`
      : '文件超过内联预览大小上限，请改用本机应用打开。'
  }
  if (code === 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE' || /does not support inline preview/iu.test(message)) {
    return lang === 'en'
      ? 'This file type does not support inline preview; use Open with app instead.'
      : '当前文件类型暂不支持内联预览，请改用本机应用打开。'
  }
  if (code === 'ARTIFACT_PREVIEW_OUTSIDE_WORKSPACE' || /must stay inside the current workspace/iu.test(message)) {
    return lang === 'en'
      ? 'Preview target must stay inside the current workspace.'
      : '预览目标必须位于当前工作区内。'
  }
  if (code === 'ARTIFACT_PREVIEW_NOT_REGULAR_FILE' || /is not a regular file/iu.test(message)) {
    return lang === 'en'
      ? 'Preview target is not a regular file.'
      : '预览目标不是普通文件，无法直接预览。'
  }
  if (code === 'ARTIFACT_PREVIEW_WORKSPACE_UNAVAILABLE' || /session workspace is unavailable/iu.test(message)) {
    return lang === 'en'
      ? 'The current session workspace is unavailable.'
      : '当前会话的工作区不可用。'
  }
  if (code === 'ARTIFACT_PREVIEW_REQUEST_INCOMPLETE' || /preview request is incomplete/iu.test(message)) {
    return lang === 'en'
      ? 'Preview request is incomplete.'
      : '文件预览请求缺少必要参数。'
  }
  if (code === 'ARTIFACT_PREVIEW_TRANSPORT_UNAVAILABLE' || /preview transport is unavailable/iu.test(message)) {
    return lang === 'en'
      ? 'File preview transport is currently unavailable.'
      : '文件预览传输通道当前不可用，请稍后重试。'
  }
  if (code === 'FS_NOT_FOUND') {
    return lang === 'en' ? 'The target file does not exist.' : '目标文件不存在或已被移动。'
  }
  if (message) return message
  return lang === 'en' ? 'File preview is temporarily unavailable.' : '文件预览暂时不可用'
}

// DSH owns tabs, navigation, splitting and fullscreen. This extension only
// supplies playback for formats the official document viewer does not render.
export const artifactTabDefinition = {
  id, kind: 'eduwork-artifact', priority: 'extension',
  patterns: renderedExtensions.map(value => `*.${value}`),
  canOpen: address => {
    const file = parseFileAddress(address)
    return file?.scope === 'session' && renderedExtensions.includes(extension(file.path))
  },
  title: address => basename(parseFileAddress(address)?.path || address),
}

function readSessionRemote(ctx) {
  if (typeof ctx?.get === 'function') {
    const injected = ctx.get('remote.session')
    if (injected) return injected
  }
  try {
    return ctx?.remote?.session
  } catch {
    return undefined
  }
}

function readSessionsService(ctx) {
  if (typeof ctx?.get === 'function') return ctx.get('sessions')
  try {
    return ctx?.sessions
  } catch {
    return undefined
  }
}

export function createSessionOpenFile(ctx) {
  const openWorkspacePath = readSessionRemote(ctx)?.openWorkspacePath
  const sessions = readSessionsService(ctx)
  if (typeof openWorkspacePath !== 'function' || typeof sessions?.list?.getSnapshot !== 'function') return undefined
  return async (sessionId, filePath) => {
    const open = readSessionRemote(ctx)?.openWorkspacePath
    if (typeof open !== 'function') throw new Error('当前宿主不支持使用本机应用打开文件')
    const cwd = readSessionsService(ctx)?.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd
    const target = resolveSessionFilePath(cwd, filePath)
    const result = await open({ path: target })
    if (result?.ok !== true) throw new Error(result?.error?.message || '无法使用本机应用打开文件')
  }
}

const EMPTY_OPEN_FILE_STORE = Object.freeze({
  subscribe: () => () => {},
  getSnapshot: () => undefined,
})

export function observeSessionOpenFile(ctx) {
  let current = typeof ctx?.inject === 'function' ? undefined : createSessionOpenFile(ctx)
  const listeners = new Set()
  const notify = next => {
    if (current === next) return
    current = next
    for (const listener of [...listeners]) listener()
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['remote.session', 'sessions'], inner => {
      const next = createSessionOpenFile(inner)
      notify(next)
      if (typeof inner?.effect === 'function') {
        inner.effect(() => () => {
          if (current === next) notify(undefined)
        }, 'eduwork: sidebar open-file availability')
      }
    })
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      notify(undefined)
      listeners.clear()
    }, 'eduwork: clear sidebar open-file observer')
  }
  return {
    getSnapshot: () => current,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function MediaPreviewContent({ preview, onRetry, onOpen, onReveal, busyAction = null }) {
  const [error, setError] = useState('')
  useEffect(() => setError(''), [preview])
  const video = preview.mime?.startsWith('video/')
  const actionBusy = busyAction !== null
  if (preview.encoding !== 'url' || (!video && !preview.mime?.startsWith('audio/')))
    return h('p', { role: 'alert' }, '此文件不是可播放的音视频，请使用文件预览。')
  if (error) {
    return h('div', { 'data-media-preview-error': '', style: { display: 'grid', placeItems: 'center', height: '100%', padding: 20 } },
      h('div', { style: { maxWidth: 420, textAlign: 'center' } },
        h('p', { role: 'alert', style: { margin: '0 0 12px' } }, error),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 } },
          onRetry && h('button', { type: 'button', style: button, disabled: actionBusy, onClick: () => { setError(''); onRetry() } }, '重试'),
          onOpen && h('button', { type: 'button', style: button, disabled: actionBusy, onClick: onOpen }, busyAction === 'open' ? '正在打开…' : '使用本机应用打开'),
          onReveal && h('button', { type: 'button', style: button, disabled: actionBusy, onClick: onReveal }, busyAction === 'reveal' ? '正在定位…' : '在文件夹中显示'),
          preview.downloadUrl && h('a', { href: preview.downloadUrl, download: preview.name, style: { ...button, textDecoration: 'none' } }, '下载'))))
  }
  return h('div', { style: { display: 'grid', placeItems: 'center', height: '100%', padding: 16 } },
    h(video ? 'video' : 'audio', {
      key: preview.data, src: preview.data, controls: true, preload: 'metadata',
      'aria-label': preview.name,
      onError: () => setError('无法播放此文件，可重试、使用本机应用打开或下载后查看。'),
      style: { display: 'block', width: '100%', maxHeight: '100%', objectFit: 'contain' },
    }))
}

export function ArtifactTab({ useTabInfo, previewFile, revealFile, openFile, openFileStore }) {
  const store = openFileStore ?? EMPTY_OPEN_FILE_STORE
  const observedOpenFile = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const effectiveOpenFile = typeof openFile === 'function' ? openFile : observedOpenFile
  const { tab } = useTabInfo()
  const file = parseFileAddress(tab.contentId)
  const ownerSession = file?.scope === 'session' ? file.sessionId : undefined
  const path = file?.path
  const canAct = Boolean(ownerSession && path)
  const [read, setRead] = useState({ busy: true })
  const [retry, setRetry] = useState(0)
  const [actionError, setActionError] = useState('')
  const [busyAction, setBusyAction] = useState(null)
  const actionRequest = useRef(0)
  useEffect(() => {
    let disposed = false
    actionRequest.current += 1
    setRead({ busy: true }); setActionError(''); setBusyAction(null)
    if (!path || !ownerSession) { setRead({ error: '文件地址不可用' }); return }
    // Tabs persisted by older versions can still carry this type's identity.
    // Reopen their original address through the current official resolver.
    if (!renderedExtensions.includes(extension(path))) {
      tab.actions.openResource(tab.contentId, { replaceTab: true })
      return
    }
    previewFile(ownerSession, path).then(
      preview => { if (!disposed && !tab.signal.aborted) setRead({ preview }) },
      error => { if (!disposed && !tab.signal.aborted) setRead({ error: formatPreviewError(error) }) },
    )
    return () => { disposed = true; actionRequest.current += 1 }
  }, [ownerSession, path, tab.navigation.revision, tab.signal, retry])
  const runAction = async (kind, action) => {
    const id = ++actionRequest.current
    setBusyAction(kind)
    setActionError('')
    try { await action() }
    catch (error) {
      if (actionRequest.current === id) setActionError(formatPreviewError(error))
    } finally {
      if (actionRequest.current === id) setBusyAction(null)
    }
  }
  const actionBusy = busyAction !== null
  const reveal = () => runAction('reveal', () => revealFile(ownerSession, path))
  const open = typeof effectiveOpenFile === 'function' ? () => runAction('open', () => effectiveOpenFile(ownerSession, path)) : undefined
  const reload = () => setRetry(value => value + 1)
  return h('section', { 'data-eduwork-artifact-tab': '', 'aria-label': `预览 ${path || ''}`, 'aria-busy': Boolean(read.busy || actionBusy), style: { height: '100%', minHeight: 0, display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)' } },
    h('header', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: 10, borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
      h('span', { title: path, style: { flex: 1, minWidth: 60, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 } }, path),
      h('button', { type: 'button', style: button, disabled: !canAct || actionBusy, onClick: reveal }, busyAction === 'reveal' ? '定位中…' : '定位'),
      open && h('button', { type: 'button', style: button, disabled: !canAct || actionBusy, onClick: open }, busyAction === 'open' ? '打开中…' : '打开'),
      read.preview?.downloadUrl && h('a', { href: read.preview.downloadUrl, download: basename(path), style: { ...button, textDecoration: 'none' } }, '下载'),
      h('button', { type: 'button', style: button, disabled: Boolean(read.busy), onClick: reload, 'aria-label': '刷新文件预览' }, read.busy ? '刷新中…' : '刷新'),
      actionError && h('p', { role: 'alert', style: { width: '100%', margin: 0 } }, actionError)),
    h('div', { style: { height: '100%', minHeight: 0, overflow: 'hidden' } },
      read.busy ? h('p', { role: 'status', style: { padding: 20 } }, '正在读取预览…')
        : read.error ? h('div', { style: { padding: 20 } },
          h('p', { role: 'alert' }, read.error),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
            h('button', { type: 'button', style: button, disabled: actionBusy, onClick: reload }, '重试'),
            canAct && open && h('button', { type: 'button', style: button, disabled: actionBusy, onClick: open }, busyAction === 'open' ? '正在打开…' : '使用本机应用打开'),
            canAct && h('button', { type: 'button', style: button, disabled: actionBusy, onClick: reveal }, busyAction === 'reveal' ? '正在定位…' : '在文件夹中显示')))
          : h(MediaPreviewContent, { preview: read.preview, busyAction, onRetry: reload, onOpen: canAct ? open : undefined, onReveal: canAct ? reveal : undefined })))
}

export function installSidebarPreview(ctx, { previewFile, revealFile, openFile, openFileStore }) {
  const sidebar = ctx.get('sidebarRight')
  const tabs = ctx.get('sidebarRightTabs')
  if (!sidebar || !tabs) return undefined
  const resolvedStore = openFile === undefined ? (openFileStore ?? observeSessionOpenFile(ctx)) : openFileStore
  ctx.effect(() => tabs.register(artifactTabDefinition), 'eduwork: rendered file type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: id,
    inject: () => ({
      previewFile,
      revealFile,
      ...(openFile !== undefined ? { openFile } : {}),
      ...(resolvedStore !== undefined ? { openFileStore: resolvedStore } : {}),
    }),
  }, ArtifactTab)), 'eduwork: shared file renderer')
  return (path, sessionId) => {
    sidebar.openResource(sessionFileAddress(sessionId, path))
    return true
  }
}
