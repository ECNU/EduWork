/**
 * Pure composer insertion and remote keyboard/beforeinput guards for
 * `data-eduwork-remote` sessions. Kept free of JSX so Node can test it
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

const FROZEN_PHASES = new Set(['adjudicating', 'submitting', 'sending'])
const LINE_BREAK_DEDUPE_MS = 50
export const COMPOSER_SELECTOR = '[data-composer-input], [data-input-scroll] [contenteditable="true"], [contenteditable="true"][data-phase]'

export const composerCss = `
.eduwork-remote-newline {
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
}
@media (hover: hover) {
  .eduwork-remote-newline:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .05));
    color: var(--dsw-alias-label-primary, #191919);
  }
}
.eduwork-remote-newline:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #9f2636);
  outline-offset: 1px;
}
.eduwork-remote-newline:disabled {
  opacity: .5;
  cursor: default;
}
@media (max-width: 420px) {
  .eduwork-remote-newline {
    min-width: 28px;
    padding: 0 6px;
  }
}`

export function isComposerFrozen(phase: string | undefined): boolean {
  return phase !== undefined && FROZEN_PHASES.has(phase)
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
): () => void {
  let shiftHeld = false
  let composing = false
  let lastHandledShiftEnterAt = -Infinity
  let lastLineBreakBeforeInputAt = -Infinity

  const resetState = (): void => {
    shiftHeld = false
    composing = false
  }

  const onVisibilityChange: EventListener = () => {
    if (doc.visibilityState === 'hidden') resetState()
  }

  const onCompositionStart: EventListener = event => {
    if (findComposerEditor(event.target, registry) !== null) composing = true
  }

  const onCompositionEnd: EventListener = () => {
    composing = false
  }

  const onKeyUp: EventListener = event => {
    const keyEvent = event as KeyboardEvent
    if (isShiftKey(keyEvent)) shiftHeld = false
  }

  const onKeyDown: EventListener = event => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.defaultPrevented || syntheticEvents.has(keyEvent)) return

    if (isShiftKey(keyEvent)) {
      shiftHeld = true
      return
    }
    if (!isEnterKey(keyEvent) && !isImePendingKey(keyEvent)) {
      shiftHeld = hasShiftModifier(keyEvent)
    }

    const editor = findComposerEditor(keyEvent.target, registry)
    if (editor === null || !isEnterKey(keyEvent)) return

    // Guard 1: Never allow IME composition confirmation Enter to submit.
    // Do not preventDefault so the browser/IME can still commit the candidate.
    if (keyEvent.isComposing || keyEvent.keyCode === 229 || composing) {
      keyEvent.stopPropagation()
      return
    }

    // Guard 2: Tablet external keyboards (e.g. HarmonyOS 5) may drop `shiftKey`
    // on Shift+Enter while Shift is still active via `getModifierState('Shift')`
    // or a held Shift keydown. Intercept before DSH submits and insert a real
    // Lexical line break (falling back to `insertNewline` / synthetic Shift+Enter).
    const secondaryShift = !keyEvent.shiftKey && !hasOtherModifier(keyEvent) && (hasShiftModifier(keyEvent) || shiftHeld)
    if (secondaryShift) {
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      lastHandledShiftEnterAt = now()
      const entry = registry.forEditor(editor)
      if (entry !== undefined) {
        if (!entry.isFrozen()) insertComposerLineBreak(editor, entry.actions, syntheticEvents)
      } else if (!insertComposerLineBreak(editor, undefined, syntheticEvents) && typeof KeyboardEvent === 'function') {
        const synthetic = new KeyboardEvent('keydown', {
          key: 'Enter',
          code: keyEvent.code || 'Enter',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
        syntheticEvents.add(synthetic)
        editor.dispatchEvent(synthetic)
      }
      return
    }

    // Guard 3: If `beforeinput` (`insertLineBreak` / shifted `insertParagraph`)
    // just ran for this stroke, block a trailing unshifted Enter from submitting.
    if (!keyEvent.shiftKey && !hasOtherModifier(keyEvent) && now() - lastLineBreakBeforeInputAt <= LINE_BREAK_DEDUPE_MS) {
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
    }
  }

  const onBeforeInput: EventListener = event => {
    const inputEvent = event as InputEvent
    if (inputEvent.defaultPrevented || syntheticEvents.has(inputEvent)) return
    const editor = findComposerEditor(inputEvent.target, registry)
    if (editor === null) return

    const isExplicitLineBreak = inputEvent.inputType === 'insertLineBreak'
    if (inputEvent.isComposing && !isExplicitLineBreak) return
    const isShiftedParagraph = inputEvent.inputType === 'insertParagraph' && shiftHeld
    const isShiftedNewlineText = inputEvent.inputType === 'insertText' && inputEvent.data === '\n' && shiftHeld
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

    if (isShiftedNewlineText) {
      // Lexical's mobile reconciliation can turn trailing '\n' text insertion
      // into KEY_ENTER_COMMAND(null) -> submit. Convert into a real line break.
      inputEvent.preventDefault()
      inputEvent.stopPropagation()
      insertComposerLineBreak(editor, entry?.actions, syntheticEvents)
      return
    }

    // For genuine `insertLineBreak` / shifted `insertParagraph`: let Lexical's
    // own `beforeinput` handler insert a real `LineBreakNode` when running in a
    // browser DOM; if `editor` has no DOM dispatcher (Node stub tests), route
    // directly through `entry.actions`.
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
