/**
 * DSH's own interface on a remote device. DSH fits itself to a phone (from
 * 0.2.2 its sidebar opens as a drawer below 768px and settings fill the
 * screen), so this keeps settings view-only on remote devices, prevents iOS
 * input zoom, adds visible newline / Enter-mode controls plus remote
 * IME/Shift+Enter guards for tablet external keyboards, and the device's own
 * notices (notices.tsx). Everything else is DSH's, unchanged.
 */
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import {
  COMPOSER_SELECTOR,
  composerCss,
  createComposerRegistry,
  createEnterModeStore,
  findComposerContainer,
  insertComposerLineBreak,
  installRemoteComposerGuard,
  isComposerFrozen,
  type ComposerInputActions,
  type ComposerInputState,
  type ComposerRegistry,
  type EnterModeStore,
  type RemoteEnterMode,
} from './composer-guard.ts'
import { NS, type Key } from './locale.ts'
import type { RemotePush } from '../web/bridge.ts'
import { notices, type NoticesSurface } from './notices.tsx'

/** Set by the preamble in the document of a remote device. */
export const REMOTE = 'data-eduwork-remote'

const css = `
/* iOS zooms into a field whose text is under 16px as it takes focus, and stays zoomed. */
@supports (-webkit-touch-callout: none) { input, textarea, select, [contenteditable="true"] { font-size: 16px !important } }
/* The other header actions act on the Host's desktop. */
[data-shortcut-modal="settings"] [data-slot="settings.action"] > :not(.eduwork-remote-view-only) { display: none }
.eduwork-remote-view-only { font-size: 12px; line-height: 28px; white-space: nowrap; color: var(--dsw-alias-label-secondary) }
${composerCss}`

interface ViewOnlyProps { t(key: Key): string }

interface NewlineButtonProps {
  sessionId?: string
  t(key: Key): string
  inputActions?: ComposerInputActions
  useInput?: <T>(selector: (state: ComposerInputState) => T) => T
  registry?: ComposerRegistry
  enterModeStore?: EnterModeStore
  syntheticEvents?: WeakSet<Event>
  focusComposer?: (sessionId?: string, anchor?: HTMLElement | null) => void
}

interface SessionsService {
  scope?(sessionId: string): unknown
}

interface ConversationService {
  input?: {
    for?(actx: unknown): { focus?(): void } | undefined
  }
}

export interface DeviceSurface extends NoticesSurface {
  effect(execute: () => () => void, label?: string): void
  get?(service: string): unknown
}

/** The gate refuses every settings change from a device, which DSH would show only as the control springing back. */
function ViewOnly({ t }: ViewOnlyProps) {
  return <span className="eduwork-remote-view-only">{t('settingsViewOnly')}</span>
}

function keepComposerFocus(event: SyntheticEvent<HTMLButtonElement>): void {
  // Keep focus and caret inside the composer draft (prevents tablet keyboard dismissal).
  event.preventDefault()
}

function RemoteNewlineControls({
  sessionId,
  t,
  inputActions,
  useInput,
  registry,
  enterModeStore,
  syntheticEvents,
  focusComposer,
}: NewlineButtonProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const phase = useInput ? useInput(state => state?.phase) : 'plain'
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const [enterMode, setEnterMode] = useState<RemoteEnterMode>(enterModeStore?.get() ?? 'send')
  const available = typeof inputActions?.captureInsertion === 'function' && typeof inputActions?.insertText === 'function'
  const disabled = !available || isComposerFrozen(phase)

  useEffect(() => {
    if (enterModeStore === undefined) return
    setEnterMode(enterModeStore.get())
    return enterModeStore.subscribe(setEnterMode)
  }, [enterModeStore])

  useEffect(() => {
    if (!available || registry === undefined || inputActions === undefined) return
    return registry.register({
      getContainer: () => findComposerContainer(buttonRef.current),
      actions: inputActions,
      isFrozen: () => isComposerFrozen(phaseRef.current),
    })
  }, [available, registry, inputActions])

  if (!available) return null

  const onNewlineClick = (): void => {
    if (disabled) return
    const container = findComposerContainer(buttonRef.current)
    const editor = container?.querySelector<HTMLElement>(COMPOSER_SELECTOR) ?? null
    const alreadyFocused = editor !== null && (document.activeElement === editor || editor.contains(document.activeElement))
    if (alreadyFocused || editor === null) {
      insertComposerLineBreak(editor, inputActions, syntheticEvents)
      return
    }
    // Restore Lexical's saved selection first, then dispatch `beforeinput` (`insertLineBreak`)
    // on the next microtask so touch taps that moved focus still insert at the exact draft caret.
    focusComposer?.(sessionId, buttonRef.current)
    queueMicrotask(() => {
      if (!isComposerFrozen(phaseRef.current)) {
        insertComposerLineBreak(editor, inputActions, syntheticEvents)
      }
    })
  }

  const onToggleEnterMode = (): void => {
    if (disabled || enterModeStore === undefined) return
    const next = enterModeStore.toggle()
    setEnterMode(next)
  }

  const enterNewline = enterMode === 'newline'
  const modeLabel = t(enterNewline ? 'enterNewline' : 'enterSend')
  const modeTitle = t(enterNewline ? 'enterNewlineTitle' : 'enterSendTitle')

  return (
    <span className="eduwork-remote-composer-controls">
      <button
        ref={buttonRef}
        type="button"
        className="eduwork-remote-newline"
        data-eduwork-remote-newline=""
        aria-label={t('newlineTitle')}
        title={t('newlineTitle')}
        disabled={disabled}
        onPointerDown={keepComposerFocus}
        onMouseDown={keepComposerFocus}
        onClick={onNewlineClick}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M19 7v4a3 3 0 0 1-3 3H5" />
          <path d="m9 10-4 4 4 4" />
        </svg>
        <span className="eduwork-remote-newline-label">{t('newline')}</span>
      </button>
      <button
        type="button"
        className="eduwork-remote-enter-mode"
        data-eduwork-remote-enter-mode={enterMode}
        aria-pressed={enterNewline}
        aria-label={modeTitle}
        title={modeTitle}
        disabled={disabled}
        onPointerDown={keepComposerFocus}
        onMouseDown={keepComposerFocus}
        onClick={onToggleEnterMode}
      >
        {modeLabel}
      </button>
    </span>
  )
}

export function device(ctx: DeviceSurface, t: (key: Key) => string): void {
  const registry = createComposerRegistry()
  const enterModeStore = createEnterModeStore()
  const syntheticEvents = new WeakSet<Event>()
  const focusComposer = (sessionId?: string, anchor?: HTMLElement | null): void => {
    if (sessionId !== undefined) {
      const sessions = ctx.get?.('sessions') as SessionsService | undefined
      const conversation = ctx.get?.('conversation') as ConversationService | undefined
      const actx = sessions?.scope?.(sessionId)
      const input = actx === undefined ? undefined : conversation?.input?.for?.(actx)
      if (typeof input?.focus === 'function') {
        input.focus()
        return
      }
    }
    const editor = findComposerContainer(anchor ?? null)?.querySelector<HTMLElement>(COMPOSER_SELECTOR)
    editor?.focus({ preventScroll: true })
  }

  ctx.effect(() => {
    const style = document.head.appendChild(document.createElement('style'))
    style.textContent = css
    return () => style.remove()
  }, 'remote-access: remote device styles')
  ctx.effect(
    () => installRemoteComposerGuard(document, window, registry, undefined, syntheticEvents, () => enterModeStore.get()),
    'remote-access: remote composer keyboard guard',
  )
  ctx.slots.inject('settings.action', () => ctx.slots.register({
    name: 'settings.action', id: 'remote-access.view-only', inject: () => ({ t }),
  }, ViewOnly))
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'remote-access.newline', order: 20, locale: NS,
    inject: (sessionId?: string) => ({ sessionId, t, registry, enterModeStore, syntheticEvents, focusComposer }),
  }, RemoteNewlineControls))
  // The loader page carries out notices; one from a relay older than this plugin has none.
  const push = (window.parent as { remotePush?: RemotePush }).remotePush
  if (push !== undefined) notices(ctx, t, push)
}
