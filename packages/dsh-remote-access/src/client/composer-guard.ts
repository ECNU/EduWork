/**
 * Pure composer insertion, Enter-mode persistence, and remote keyboard/beforeinput
 * guards for `data-eduwork-remote` sessions. Kept free of JSX so Node can test it
 * directly without a transpiler while `device.tsx` mounts the React slot UI.
 */

export interface ComposerInsertionSpan {
  start: number
  end: number
  draftRev: number
}

export interface ComposerInputActions {
  captureInsertion?(): ComposerInsertionSpan | undefined
  insertText?(text: string, span: ComposerInsertionSpan): boolean
}

export interface ComposerInputState {
  phase?: string
}

export interface ComposerRegistryEntry {
  getContainer(): HTMLElement | null
  actions: ComposerInputActions
  isFrozen(): boolean
}

export interface ComposerRegistry {
  register(entry: ComposerRegistryEntry): () => void
  forEditor(editor: HTMLElement): ComposerRegistryEntry | undefined
}

export type RemoteEnterMode = 'send' | 'newline'

export interface EnterModeStorage {
  getItem?(key: string): string | null
  setItem?(key: string, value: string): void
}

export interface EnterModeStore {
  get(): RemoteEnterMode
  set(mode: RemoteEnterMode): void
  toggle(): RemoteEnterMode
  subscribe(listener: (mode: RemoteEnterMode) => void): () => void
}

export const REMOTE_ENTER_MODE_KEY = 'eduwork.remote.enterMode'

const FROZEN_PHASES = new Set(['adjudicating', 'submitting', 'sending'])
const LINE_BREAK_DEDUPE_MS = 50
const COMPOSITION_END_GRACE_MS = 50
const SHIFT_HELD_TTL_MS = 2500
export const COMPOSER_SELECTOR = '[data-composer-input], [data-input-scroll] [contenteditable="true"], [contenteditable="true"][data-phase]'

export const composerCss = `
.eduwork-remote-composer-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.eduwork-remote-newline,
.eduwork-remote-enter-mode {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2, #e7dfda);
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #666);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  flex: none;
  touch-action: manipulation;
}
.eduwork-remote-enter-mode[aria-pressed="true"] {
  border-color: var(--dsw-alias-state-business-primary, #9f2636);
  background: var(--dsw-alias-interactive-bg-active, rgba(159, 38, 54, .08));
  color: var(--dsw-alias-state-business-primary, #9f2636);
}
@media (hover: hover) {
  .eduwork-remote-newline:hover:not(:disabled),
  .eduwork-remote-enter-mode:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .05));
    color: var(--dsw-alias-label-primary, #191919);
  }
  .eduwork-remote-enter-mode[aria-pressed="true"]:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-active, rgba(159, 38, 54, .12));
    color: var(--dsw-alias-state-business-primary, #9f2636);
  }
}
.eduwork-remote-newline:focus-visible,
.eduwork-remote-enter-mode:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #9f2636);
  outline-offset: 1px;
}
.eduwork-remote-newline:disabled,
.eduwork-remote-enter-mode:disabled {
  opacity: .5;
  cursor: default;
}
@media (pointer: coarse) {
  .eduwork-remote-newline,
  .eduwork-remote-enter-mode {
    min-height: 36px;
    min-width: 36px;
    padding: 0 10px;
  }
}
@media (max-width: 420px) {
  .eduwork-remote-composer-controls {
    gap: 4px;
  }
  .eduwork-remote-newline {
    min-width: 28px;
    padding: 0 6px;
  }
  .eduwork-remote-newline-label {
    display: none;
  }
  .eduwork-remote-enter-mode {
    padding: 0 6px;
    font-size: 11px;
  }
}
@media (max-width: 420px) and (pointer: coarse) {
  .eduwork-remote-newline {
    min-width: 36px;
    padding: 0 8px;
  }
}`

export function isComposerFrozen(phase: string | undefined): boolean {
  return phase !== undefined && FROZEN_PHASES.has(phase)
}

function defaultStorage(): EnterModeStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function readRemoteEnterMode(storage: EnterModeStorage | undefined = defaultStorage()): RemoteEnterMode {
  try {
    return storage?.getItem?.(REMOTE_ENTER_MODE_KEY) === 'newline' ? 'newline' : 'send'
  } catch {
    return 'send'
  }
}

export function writeRemoteEnterMode(mode: RemoteEnterMode, storage: EnterModeStorage | undefined = defaultStorage()): void {
  try {
    storage?.setItem?.(REMOTE_ENTER_MODE_KEY, mode)
  } catch {
    // Private browsing or blocked storage: keep in-memory setting for the session.
  }
}

export function createEnterModeStore(storage: EnterModeStorage | undefined = defaultStorage()): EnterModeStore {
  let mode: RemoteEnterMode = readRemoteEnterMode(storage)
  const listeners = new Set<(next: RemoteEnterMode) => void>()
  const set = (next: RemoteEnterMode): void => {
    if (next === mode) return
    mode = next
    writeRemoteEnterMode(mode, storage)
    for (const listener of listeners) listener(mode)
  }
  return {
    get: () => mode,
    set,
    toggle: () => {
      const next: RemoteEnterMode = mode === 'newline' ? 'send' : 'newline'
      set(next)
      return next
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/**
 * Insert a line break into the DSH composer.
 *
 * DSH's Lexical composer handles `beforeinput` (`insertLineBreak`) by invoking
 * `INSERT_LINE_BREAK_COMMAND` -> `RangeSelection.insertLineBreak()`, which
 * inserts a real `LineBreakNode` (`<br>`) that both renders visually on a new
 * line and serializes as `\n`. Calling `inputActions.insertText('\n', span)`
 * splices raw `\n` into a `TextNode` without creating a `LineBreakNode`, so we
 * prefer a guarded `beforeinput` (`insertLineBreak`) on the Lexical editor and
 * fall back to `insertNewline(inputActions)` when no editor intercepts it.
 */
export function insertComposerLineBreak(
  editor: HTMLElement | null,
  inputActions: ComposerInputActions | undefined,
  syntheticEvents?: WeakSet<Event>,
): boolean {
  if (editor !== null && typeof InputEvent === 'function' && typeof editor.dispatchEvent === 'function') {
    const beforeInput = new InputEvent('beforeinput', {
      inputType: 'insertLineBreak',
      bubbles: true,
      cancelable: true,
    })
    syntheticEvents?.add(beforeInput)
    editor.dispatchEvent(beforeInput)
    if (beforeInput.defaultPrevented) return true
  }
  return insertNewline(inputActions)
}

/** Insert a single newline at the current composer caret/selection via DSH's public span API. */
export function insertNewline(inputActions: ComposerInputActions | undefined): boolean {
  if (typeof inputActions?.captureInsertion !== 'function' || typeof inputActions?.insertText !== 'function') {
    return false
  }
  const span = inputActions.captureInsertion()
  if (
    span === undefined
    || !Number.isSafeInteger(span.start)
    || !Number.isSafeInteger(span.end)
    || !Number.isSafeInteger(span.draftRev)
    || span.start < 0
    || span.end < span.start
  ) {
    return false
  }
  return inputActions.insertText('\n', { start: span.start, end: span.end, draftRev: span.draftRev }) === true
}

export function createComposerRegistry(): ComposerRegistry {
  const entries = new Set<ComposerRegistryEntry>()
  return {
    register(entry) {
      entries.add(entry)
      return () => { entries.delete(entry) }
    },
    forEditor(editor) {
      for (const entry of entries) {
        const container = entry.getContainer()
        if (container !== null && container.contains(editor)) return entry
      }
      if (entries.size === 1) {
        const [only] = entries
        if (only !== undefined && only.getContainer() === null) return only
      }
      return undefined
    },
  }
}

/** Nearest ancestor wrapping both the toolbar button and its composer editor. */
export function findComposerContainer(anchor: HTMLElement | null): HTMLElement | null {
  let node = anchor?.parentElement ?? null
  while (node !== null && node !== document.body && node !== document.documentElement) {
    if (node.querySelector(COMPOSER_SELECTOR) !== null) return node
    node = node.parentElement
  }
  return null
}

function asElement(target: EventTarget | null): Element | null {
  if (target === null || typeof target !== 'object') return null
  if (typeof Element !== 'undefined') {
    if (target instanceof Element) return target
    if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement
    return null
  }
  const candidate = target as { closest?: unknown; parentElement?: Element | null }
  if (typeof candidate.closest === 'function') return candidate as unknown as Element
  return candidate.parentElement ?? null
}

/** Find the DSH composer `[contenteditable="true"]` element containing an event target, if any. */
export function findComposerEditor(target: EventTarget | null, registry?: ComposerRegistry): HTMLElement | null {
  const element = asElement(target)
  if (element === null) return null
  const editable = element.closest<HTMLElement>('[data-composer-input], [contenteditable="true"]')
  if (editable === null) return null
  if (
    editable.hasAttribute('data-composer-input')
    || editable.closest('[data-input-scroll]') !== null
    || editable.hasAttribute('data-phase')
  ) return editable
  if (registry?.forEditor(editable) !== undefined) return editable
  return null
}

function isShiftKey(event: Pick<KeyboardEvent, 'key' | 'code'>): boolean {
  return event.key === 'Shift' || event.code === 'ShiftLeft' || event.code === 'ShiftRight'
}

function isEnterKey(event: Pick<KeyboardEvent, 'key' | 'code' | 'keyCode'>): boolean {
  return event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter' || event.keyCode === 13
}

function isImePendingKey(event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'isComposing'>): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Unidentified'
}

function hasShiftModifier(event: Pick<KeyboardEvent, 'shiftKey' | 'getModifierState'>): boolean {
  if (event.shiftKey) return true
  return typeof event.getModifierState === 'function' && event.getModifierState('Shift')
}

function hasOtherModifier(event: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'getModifierState'>): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return true
  return typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')
}

export interface GuardDocumentLike {
  readonly visibilityState?: string
  addEventListener(type: string, listener: EventListener, capture?: boolean): void
  removeEventListener(type: string, listener: EventListener, capture?: boolean): void
}

export interface GuardWindowLike {
  addEventListener(type: string, listener: EventListener, capture?: boolean): void
  removeEventListener(type: string, listener: EventListener, capture?: boolean): void
}

/**
 * Guard remote composer keyboard/beforeinput events in capture phase before
 * DSH's Lexical composer handles them.
 */
export function installRemoteComposerGuard(
  doc: GuardDocumentLike,
  win: GuardWindowLike,
  registry: ComposerRegistry,
  now: () => number = () => Date.now(),
  syntheticEvents: WeakSet<Event> = new WeakSet<Event>(),
  getEnterMode: () => RemoteEnterMode = () => 'send',
): () => void {
  let shiftHeld = false
  let shiftHeldAt = -Infinity
  let composing = false
  let lastCompositionEndAt = -Infinity
  let lastHandledShiftEnterAt = -Infinity
  let lastLineBreakBeforeInputAt = -Infinity

  const clearShiftHeld = (): void => {
    shiftHeld = false
    shiftHeldAt = -Infinity
  }

  const isShiftHeldFresh = (): boolean => {
    if (!shiftHeld) return false
    if (now() - shiftHeldAt > SHIFT_HELD_TTL_MS) {
      clearShiftHeld()
      return false
    }
    return true
  }

  const resetState = (): void => {
    clearShiftHeld()
    composing = false
  }

  const onVisibilityChange: EventListener = () => {
    if (doc.visibilityState === 'hidden') resetState()
  }

  const onCompositionStart: EventListener = event => {
    if (findComposerEditor(event.target, registry) !== null) {
      composing = true
      // Single-tap Shift often toggles CJK IME without delivering keyup; never leave it stuck.
      clearShiftHeld()
    }
  }

  const onCompositionEnd: EventListener = () => {
    composing = false
    clearShiftHeld()
    lastCompositionEndAt = now()
  }

  const onKeyUp: EventListener = event => {
    const keyEvent = event as KeyboardEvent
    if (isShiftKey(keyEvent)) clearShiftHeld()
  }

  const insertLineBreakForKey = (editor: HTMLElement, code: string): void => {
    lastHandledShiftEnterAt = now()
    const entry = registry.forEditor(editor)
    if (entry !== undefined) {
      if (!entry.isFrozen()) insertComposerLineBreak(editor, entry.actions, syntheticEvents)
    } else if (!insertComposerLineBreak(editor, undefined, syntheticEvents) && typeof KeyboardEvent === 'function') {
      const synthetic = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: code || 'Enter',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      syntheticEvents.add(synthetic)
      editor.dispatchEvent(synthetic)
    }
  }

  const onKeyDown: EventListener = event => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.defaultPrevented || syntheticEvents.has(keyEvent)) return

    if (isShiftKey(keyEvent)) {
      shiftHeld = true
      shiftHeldAt = now()
      return
    }
    if (!isEnterKey(keyEvent)) {
      if (isImePendingKey(keyEvent)) {
        if (composing) clearShiftHeld()
      } else if (hasShiftModifier(keyEvent)) {
        shiftHeld = true
        shiftHeldAt = now()
      } else {
        clearShiftHeld()
      }
    }

    const editor = findComposerEditor(keyEvent.target, registry)
    if (editor === null || !isEnterKey(keyEvent)) return

    // Guard 1: Never allow IME composition confirmation Enter to submit.
    // Do not preventDefault so the browser/IME can still commit the candidate.
    if (isImePendingKey(keyEvent) || composing) {
      keyEvent.stopPropagation()
      return
    }

    // Guard 1b: WebKit / HarmonyOS WebView can dispatch `compositionend` right before
    // the same candidate-commit `keydown(Enter)`. Ignore plain Enter inside the grace window.
    if (!keyEvent.shiftKey && !hasOtherModifier(keyEvent) && now() - lastCompositionEndAt <= COMPOSITION_END_GRACE_MS) {
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      return
    }

    // Guard 2: Convert Enter to a real Lexical line break when either:
    // (a) the user switched to persistent "Enter newline" mode (Ctrl/Cmd+Enter still sends), or
    // (b) a tablet external keyboard dropped `shiftKey` while Shift is active via
    //     `getModifierState('Shift')` or a fresh held `Shift` keydown.
    const modifierShift = hasShiftModifier(keyEvent)
    const heldShift = isShiftHeldFresh()
    const plainUnmodified = !keyEvent.shiftKey && !hasOtherModifier(keyEvent)
    const enterNewlineMode = plainUnmodified && getEnterMode() === 'newline'
    const secondaryShift = plainUnmodified && (modifierShift || heldShift)
    if (enterNewlineMode || secondaryShift) {
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      insertLineBreakForKey(editor, keyEvent.code)
      return
    }

    // Guard 3: If `beforeinput` (`insertLineBreak` / shifted `insertParagraph`)
    // just ran for this stroke, block a trailing unshifted Enter from submitting.
    if (plainUnmodified && now() - lastLineBreakBeforeInputAt <= LINE_BREAK_DEDUPE_MS) {
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
    }
  }

  const onBeforeInput: EventListener = event => {
    const inputEvent = event as InputEvent
    if (inputEvent.defaultPrevented || syntheticEvents.has(inputEvent)) return
    const editor = findComposerEditor(inputEvent.target, registry)
    if (editor === null) return

    if (inputEvent.inputType === 'insertCompositionText') {
      clearShiftHeld()
      return
    }

    const shiftActive = isShiftHeldFresh()
    const isExplicitLineBreak = inputEvent.inputType === 'insertLineBreak'
    if (inputEvent.isComposing && !isExplicitLineBreak) return
    const isShiftedParagraph = inputEvent.inputType === 'insertParagraph' && shiftActive
    const isShiftedNewlineText = inputEvent.inputType === 'insertText' && inputEvent.data === '\n' && shiftActive
    if (!isExplicitLineBreak && !isShiftedParagraph && !isShiftedNewlineText) return

    if (now() - lastHandledShiftEnterAt <= LINE_BREAK_DEDUPE_MS) {
      inputEvent.preventDefault()
      inputEvent.stopPropagation()
      return
    }

    const entry = registry.forEditor(editor)
    if (entry?.isFrozen()) {
      inputEvent.preventDefault()
      inputEvent.stopPropagation()
      return
    }

    lastLineBreakBeforeInputAt = now()

    if (isShiftedParagraph || isShiftedNewlineText) {
      // Shifted `insertParagraph` or `insertText('\n')` can trigger paragraph splits
      // or Lexical mobile Enter-to-submit reconciliation; normalize to a real line break.
      inputEvent.preventDefault()
      inputEvent.stopPropagation()
      insertComposerLineBreak(editor, entry?.actions, syntheticEvents)
      return
    }

    // For genuine `insertLineBreak`: let Lexical's own `beforeinput` handler insert
    // a real `LineBreakNode` in a browser DOM; in Node stub tests without a DOM
    // dispatcher, route directly through `entry.actions`.
    if (typeof editor.dispatchEvent !== 'function' && entry !== undefined) {
      if (insertNewline(entry.actions)) {
        inputEvent.preventDefault()
        inputEvent.stopPropagation()
      }
    }
  }

  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('keyup', onKeyUp, true)
  doc.addEventListener('beforeinput', onBeforeInput, true)
  doc.addEventListener('compositionstart', onCompositionStart, true)
  doc.addEventListener('compositionend', onCompositionEnd, true)
  doc.addEventListener('visibilitychange', onVisibilityChange)
  win.addEventListener('blur', resetState)

  return () => {
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('keyup', onKeyUp, true)
    doc.removeEventListener('beforeinput', onBeforeInput, true)
    doc.removeEventListener('compositionstart', onCompositionStart, true)
    doc.removeEventListener('compositionend', onCompositionEnd, true)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    win.removeEventListener('blur', resetState)
  }
}
