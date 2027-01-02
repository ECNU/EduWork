import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Toast, Tooltip, IconWarningOutlineRegular } from './primitives.jsx'
import { SideChatRegistry, SIDE_CHAT_PATH, SIDE_KIND, addressOf } from './controller.js'
import { SideChatNavigation } from './navigation.js'
import { messageActionSlots, messageBoundary } from './message-boundary.js'
import { sideSession } from './side-session.js'
import { alignComposerDocks } from './composer-alignment.js'
import { inheritedHistory, hideInheritedHistory } from './inherited-history.js'

const h = React.createElement
const NS = 'eduworkSideChat'
// Remote reconnection may remount plugins without closing the window. Keep
// ownership in this window's memory, never in browser persistence.
const WINDOW_CONTROLLER = Symbol.for('@eduwork/dsh-side-chat/window-controllers')
const EMPTY_STATE = { phase: 'idle', references: [] }
const COPY = {
  zh: { open: '开启侧边聊天', title: '侧边聊天', emptyHint: '关闭后归档，可在归档会话中查看', ask: '在侧边聊天提问', append: '追加到当前侧聊', onlyOne: '已有侧聊。请先关闭，再从这里开启。', failed: '操作失败，请重试。', dismiss: '关闭' },
  en: { open: 'Open side chat', title: 'Side chat', emptyHint: 'Closing archives this chat. You can find it in archived conversations.', ask: 'Ask in side chat', append: 'Add to current side chat', onlyOne: 'A side chat is already open. Close it to start one here.', failed: 'Something went wrong. Try again.', dismiss: 'Dismiss' },
}

const actionFallback = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  width: 'calc(28px + var(--dsh-content-font-delta, 0px))', height: 'calc(28px + var(--dsh-content-font-delta, 0px))',
  border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary)',
  cursor: 'pointer', padding: 6, borderRadius: 'var(--dsw-radius-sm)',
}

function SideChatIcon({ size = 16 }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M8.5 1.5h5a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-5M8.5 1.5v13M1.5 3.5h4M1.5 8h4M1.5 12.5h4' }))
}

const SideCopy = React.createContext(key => COPY.en[key])
const SideSeedLength = React.createContext(0)

// Two-stage naming: a placeholder from the selected text at open time, then a
// model-written title once the side chat's first turn settles.
const TOPIC_CJK_MAX = 12
const TOPIC_LATIN_MAX = 24

function topicFromQuote(text) {
  if (typeof text !== 'string') return ''
  const line = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .split(/\r?\n/).map(part => part.trim()).find(part => part !== '')
  if (line === undefined) return ''
  const budget = /[぀-ヿ一-鿿]/.test(line) ? TOPIC_CJK_MAX : TOPIC_LATIN_MAX
  return line.length <= budget ? line : `${line.slice(0, budget)}…`
}

// Older annotation builds carry the selected text in their reference payload
// but do not pass the separate quote property yet.
function referenceQuote(reference, quote) {
  if (typeof quote === 'string') return quote
  try { return JSON.parse(reference?.ref)?.q } catch { return undefined }
}

function sideChatTitle(topic, t) {
  return topic ? `${t('title')} · ${topic}` : t('title')
}

function SideViews(props) {
  // Without the conversation store there is no reliable way to tell an empty
  // side chat apart from an inherited one; render the native body untouched.
  if (props.useConversation === undefined) return props.renderSlot('conversation.session', { view: 'chat' })
  return h(SideViewsWithHint, props)
}

/**
 * Render the native session body exactly as the factory would. Everything the
 * side chat inherited from its source is hidden by node key, and the
 * "temporary chat" hint floats over the body only while the side chat has no
 * node of its own. The hint is portalled into the tab so it never takes part
 * in the scroll layout.
 */
function SideViewsWithHint({ renderSlot, useConversation }) {
  const seedLength = React.useContext(SideSeedLength)
  const t = React.useContext(SideCopy)
  const marker = useRef(null)
  const [host, setHost] = useState(null)
  // Native folding leaves the end-seed divider in the chat. Hide it along
  // with any inherited rows exposed by older clients.
  // Serialized projection metadata keeps the selector stable during streaming.
  const serialized = useConversation(snapshot => JSON.stringify(inheritedHistory(snapshot, seedLength)))
  const history = React.useMemo(() => JSON.parse(serialized), [serialized])
  const empty = history.empty
  useLayoutEffect(() => {
    const root = marker.current?.closest('[data-eduwork-side-chat]') ?? null
    setHost(empty ? root : null)
    if (root === null) return
    return hideInheritedHistory(root, history)
  }, [history, empty])
  return h(React.Fragment, null,
    h('style', null, '[data-eduwork-side-chat] [data-side-inherited-history]{display:none!important}'),
    h('span', { ref: marker, hidden: true }),
    renderSlot('conversation.session', { view: 'chat' }),
    host === null ? null : createPortal(h('div', {
      'data-side-chat-empty': '',
      style: {
        position: 'absolute', inset: '0 0 120px 0', display: 'flex', alignItems: 'center',
        justifyContent: 'center', padding: '32px 24px', boxSizing: 'border-box', pointerEvents: 'none',
      },
    },
    h('div', { style: { maxWidth: 340, textAlign: 'center', color: 'var(--dsw-alias-label-secondary, #777)' } },
      h('svg', { width: 32, height: 32, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M20 11.5a8.5 8.5 0 1 0-4 7.2l5 1.3-1.3-5a8.5 8.5 0 0 0 .3-3.5ZM12 7v8M8 11h8' })),
      h('h2', { style: { margin: '14px 0 8px', fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #222)' } }, t('title')),
      h('p', { style: { margin: 0, fontSize: 13, lineHeight: 1.65 } }, t('emptyHint')))), host))
}

function SideConversation({ renderFactorySlot, t, seedLength }) {
  return h(SideCopy.Provider, { value: t },
    h(SideSeedLength.Provider, { value: seedLength ?? 0 },
      renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false }, { slots: { views: SideViews } })))
}

function SideChatTab({ useResource, useTabInfo, SessionProvider, renderSlot, controller, t }) {
  const info = useTabInfo()
  const resource = useResource(info.tab.contentId)
  useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const state = controller.findAddress(info.tab.contentId)?.snapshot ?? EMPTY_STATE
  const chat = state.chat
  const seedLength = chat?.seedLength ?? 0
  const root = useRef(null)
  useEffect(() => chat && root.current ? alignComposerDocks(root.current, chat.sourceSessionId) : undefined,
    [chat?.sessionId, chat?.sourceSessionId])
  // The right sidebar persists tabs per Session, but a side chat only lives in
  // window memory. A restored tab with no chat behind it would be an empty
  // pane, so it closes itself instead.
  const closeTab = info.tab.actions.close
  useEffect(() => { if (!chat) closeTab() }, [chat, closeTab])
  return h('section', {
    ref: root,
    'data-eduwork-side-chat': '', 'data-side-source': chat?.sourceSessionId, 'data-side-session': chat?.sessionId, 'aria-label': t('title'),
    style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' },
  },
  h('style', null, '[data-eduwork-side-chat] [data-conversation-content]{flex:1;min-height:0;width:100%}[data-eduwork-side-chat] [data-composer-seat]{margin-top:auto}[data-eduwork-side-chat] button:is([aria-label="在新对话中分支"],[aria-label="Branch into a new conversation"]){display:none}'),
  state.phase === 'closing' || !chat
    ? null
    : resource.value === undefined ? null
      : h(SessionProvider, { session: resource.value.reference }, renderSlot('eduwork.side.conversation', { seedLength })))
}

function SideDraftDelivery({ sessionId, controller, sessions, conversation, sidebarRight, inputActions, useInput, t }) {
  useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const owner = controller.findSession(sessionId)
  const state = owner?.snapshot ?? EMPTY_STATE
  const activeSource = useSyncExternalStore(sidebarRight.mounted.subscribe, sidebarRight.mounted.getSnapshot)
  const openTabs = useSyncExternalStore(sidebarRight.openTabs.subscribe, sidebarRight.openTabs.getSnapshot)
  const [focusRevision, setFocusRevision] = useState(0)
  const inputState = useInput(value => value)
  useEffect(() => {
    if (!state.references.length) return undefined
    const wake = () => setFocusRevision(value => value + 1)
    document.addEventListener('focusin', wake)
    document.addEventListener('pointerup', wake)
    document.addEventListener('keyup', wake)
    return () => {
      document.removeEventListener('focusin', wake)
      document.removeEventListener('pointerup', wake)
      document.removeEventListener('keyup', wake)
    }
  }, [state.references.length])
  useEffect(() => {
    const pending = state.references.find(item => item.sessionId === sessionId)
    if (!pending || activeSource !== state.chat?.sourceSessionId || sidebarRight.active()?.contentId !== addressOf(sessionId) || state.phase !== 'open' || inputState.phase !== 'plain' || inputState.claim
      || !owner.getSnapshot().references.some(item => item.id === pending.id)) return
    // InputBar's parent mount effect restores focus after this child effect.
    // Insert on the next frame so that restoration cannot overwrite the
    // native insertion's trailing caret on the first open.
    const frame = requestAnimationFrame(() => {
      const live = owner.getSnapshot()
      if (live.phase !== 'open' || live.chat?.sessionId !== sessionId || sidebarRight.mounted.getSnapshot() !== live.chat.sourceSessionId || sidebarRight.active()?.contentId !== addressOf(sessionId)
        || !live.references.some(item => item.id === pending.id)) return
      const actx = sessions.scope(sessionId)
      if (!actx) return
      const input = conversation.input.for(actx)
      const current = input.state.getSnapshot()
      if (current.phase !== 'plain' || current.claim) return
      // Restore Lexical's saved selection before editing. A DOM focus after
      // insertion can overwrite the new trailing caret when this existing
      // composer lost focus to a selection in the source conversation.
      input.focus()
      const caret = inputActions.captureInsertion()
      const accepted = actx.bail(actx, 'slash/input-insert-reference', {
        reference: pending.reference, span: { start: caret.end, end: caret.end, draftRev: caret.draftRev },
      }) === true
      if (accepted) owner.consumeReference(pending.id)
      else input.notify('error', t('failed'))
    })
    return () => cancelAnimationFrame(frame)
  }, [state, activeSource, openTabs, focusRevision, inputState.phase, inputState.claim, inputState.draftRev, sessionId, owner, sessions, conversation, sidebarRight, inputActions, t])
  return null
}

function SideAction({ sessionId, seq, messageId, useConversation, controller, open, t }) {
  const boundary = useConversation(snapshot => messageBoundary(snapshot, seq, messageId))
  const button = useRef(null)
  const [actionClass, setActionClass] = useState(undefined)
  useLayoutEffect(() => {
    // The native slot does not export its action CSS. Reuse the adjacent
    // button's live class instead of pinning a generated class name. This
    // also tracks native user/assistant icon sizes and content-font scaling.
    const native = button.current?.closest('[data-clock]')?.querySelector('button:not([data-eduwork-side-action])')
    setActionClass(native?.className || undefined)
  }, [sessionId, boundary])
  useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  if (sessionId.startsWith('side-') || !Number.isSafeInteger(boundary)) return null
  return h(Tooltip, { label: t('open'), side: 'bottom' }, h('button', {
    ref: button, type: 'button', className: actionClass, style: actionClass ? undefined : actionFallback,
    'data-eduwork-side-action': '', 'aria-label': t('open'),
    onClick: () => { void open(sessionId, boundary) },
  }, h(SideChatIcon)))
}

function Notice({ controller, sidebarRight, t }) {
  useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const source = useSyncExternalStore(sidebarRight.mounted.subscribe, sidebarRight.mounted.getSnapshot)
  const owner = controller.findSource(source)
  const state = owner?.snapshot ?? EMPTY_STATE
  if (!state.error) return null
  const dismiss = () => owner.update({ error: undefined })
  return h(Toast, {
    key: `${source}:${state.noticeSequence}`,
    text: t(state.error), icon: h(IconWarningOutlineRegular),
    // Two seconds to read, then the native one-second fade: three total.
    holdMs: 2000, onDone: dismiss,
    actions: [{ label: t('dismiss'), onClick: dismiss }],
  })
}

/**
 * Rename the side session once one of its own turns settles: the host distills
 * the side chat's own question and answer into a short title. Inherited turns
 * never count, and a failed pass retries on the next settled turn. Best effort
 * — a failure keeps the placeholder written at open time.
 */
function SideRetitle({ sessionId, controller, locale, t, useConversation }) {
  useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const owner = sessionId.startsWith('side-') ? controller.findSession(sessionId) : undefined
  const ownTurns = useConversation(snapshot => {
    if (!owner) return 0
    const seedLength = owner.getSnapshot().chat?.seedLength ?? 0
    let count = 0
    for (const node of snapshot?.views.get('chat')?.nodes.values() ?? []) {
      if (node.kind === 'turn-tail' && Number(node.anchorSeq) >= seedLength) count++
    }
    return count
  })
  const attempted = useRef(0)
  useEffect(() => {
    if (!owner || ownTurns <= attempted.current) return
    attempted.current = ownTurns
    void owner.title(locale(), t('title')).catch(() => {
      // The placeholder title stays; the chat itself is unaffected.
    })
  }, [ownTurns, owner, locale, t])
  return null
}

export const inject = ['slots', 'sessions', 'locale', 'resources', 'sidebarRight', 'sidebarRightTabs']

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, COPY), 'side-chat: dictionaries')
  const t = ctx.locale.bind(NS)
  const controller = globalThis[WINDOW_CONTROLLER] ??= new SideChatRegistry({
    owner: () => crypto.randomUUID().replaceAll('-', ''),
    request: async input => {
      const response = await fetch(SIDE_CHAT_PATH.slice(1), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store' })
      if (!response.ok) { const error = new Error('failed'); error.status = response.status; throw error }
      const result = await response.json()
      // Releasing the live Agent removes its resident list entry. Pull the
      // public durable baseline so the archived row is available immediately.
      if (input.action === 'close') await ctx.sessions.refresh()
      return result
    },
  })
  const localeId = () => (ctx.locale.getSnapshot?.().active === 'en' ? 'en' : 'zh')
  const navigation = new SideChatNavigation({ registry: controller, sidebar: ctx.sidebarRight,
    title: topic => sideChatTitle(topic, t) })
  const open = async (sessionId, atSeq, topic) => {
    try {
      await navigation.open({ sourceSessionId: sessionId, atSeq, topic })
    } catch (error) {
      if (error.message !== 'expired') (controller.findSource(sessionId) ?? controller.forSource(sessionId)).update({ error: 'failed' })
    }
  }
  ctx.inject(['annotationSelection'], scope => {
    scope.effect(() => scope.annotationSelection.register({
      id: 'eduwork-side-chat', icon: 'side-chat', label: () => t('ask'),
      renderIcon: () => h(SideChatIcon),
      available: sessionId => !sessionId.startsWith('side-'),
      async run({ sourceSessionId, atSeq, reference, quote, liveSnapshot }) {
        await navigation.open({ sourceSessionId, atSeq, reference, liveSnapshot,
          topic: topicFromQuote(referenceQuote(reference, quote)) })
      },
    }), 'side-chat: selected-text action')
    scope.effect(() => scope.annotationSelection.register({
      id: 'eduwork-side-chat-append', icon: 'side-chat', label: () => t('append'),
      renderIcon: () => h(SideChatIcon),
      available: sessionId => !!navigation.focused(sessionId),
      run: payload => navigation.append(payload),
    }), 'side-chat: append to focused chat')
  })
  ctx.effect(() => {
    const timer = setInterval(() => { void controller.retryCleanup().catch(() => {}) }, 10_000)
    const closeOnPageExit = () => {
      for (const owner of controller.all()) {
        const chat = owner.snapshot.chat
        if (!chat) continue
        const body = JSON.stringify({ action: 'close', owner: chat.owner, sessionId: chat.sessionId })
        // Electron's secure dsh-app scheme supports fetch, but not sendBeacon.
        try { if (navigator.sendBeacon(SIDE_CHAT_PATH.slice(1), new Blob([body], { type: 'text/plain' }))) continue } catch {}
        void fetch(SIDE_CHAT_PATH.slice(1), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true }).catch(() => {})
      }
    }
    window.addEventListener('pagehide', closeOnPageExit)
    // Disposing a plugin scope is also part of connection recovery. Only the
    // tab close, real page exit or Host shutdown owns session destruction.
    return () => { clearInterval(timer); window.removeEventListener('pagehide', closeOnPageExit) }
  }, 'side-chat: window ownership')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: '@eduwork/dsh-side-chat', kind: SIDE_KIND, keepMounted: true,
    patterns: ['dsh-resource://sidechat/**'], title: address => controller.findAddress(address)?.snapshot.chat?.title || t('title'),
  }), 'side-chat: native Sidebar type')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(SIDE_KIND, (_sessionId, tab) => {
    const owner = controller.findAddress(tab.contentId)
    if (owner) void owner.close().catch(() => owner.update({ error: 'failed' }))
  }), 'side-chat: explicit tab close')
  ctx.effect(() => ctx.resources.register({
    protocol: 'sidechat',
    async *open(address, { signal }) {
      const chat = controller.findAddress(address)?.snapshot.chat
      // A tab restored after a window restart has no memory owner. Its tab
      // component closes it; ending the resource quietly avoids an unhandled
      // rejection while that cleanup is being mounted.
      if (!chat?.sessionId || address !== addressOf(chat.sessionId)) return
      yield* sideSession(ctx.sessions, ctx.get('uiConversation'), chat.sessionId, signal)
    },
  }), 'side-chat: owned chat resource')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: '@eduwork/dsh-side-chat', locale: NS,
    children: { 'eduwork.side.conversation': { kind: 'single', scope: 'session' } },
    inject: () => ({ controller }),
  }, SideChatTab))
  ctx.slots.inject('eduwork.side.conversation', () => ctx.slots.register({ name: 'eduwork.side.conversation', locale: NS }, SideConversation))
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'eduwork-side-chat-reference', order: 20, locale: NS,
    inject: sessionId => ({ sessionId, controller, sessions: ctx.sessions, conversation: ctx.get('conversation'), sidebarRight: ctx.sidebarRight }),
  }, SideDraftDelivery))
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'eduwork-side-chat-title', order: 21, locale: NS,
    inject: sessionId => ({ sessionId, controller, locale: localeId, t }),
  }, SideRetitle))
  for (const name of messageActionSlots) {
    ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'eduwork-side-chat', order: 20, locale: NS, inject: () => ({ controller, open }) }, SideAction))
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'eduwork-side-chat-notice', order: 90, locale: NS, inject: () => ({ controller, sidebarRight: ctx.sidebarRight }) }, Notice))
}
