import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import {
  createComposerRegistry,
  insertComposerLineBreak,
  insertNewline,
  installRemoteComposerGuard,
  isComposerFrozen,
  type ComposerInputActions,
  type ComposerInsertionSpan,
} from '../../src/client/composer-guard.ts'
import { dictionaries } from '../../src/client/locale.ts'

/** In-memory draft model matching DSH's captureInsertion/insertText span semantics. */
function createDraftModel(initial: string, caret = initial.length, end = caret) {
  let draft = initial
  let start = caret
  let selEnd = end
  let draftRev = 1
  let frozen = false
  const actions: ComposerInputActions = {
    captureInsertion: () => ({ start, end: selEnd, draftRev }),
    insertText: (text: string, span: ComposerInsertionSpan) => {
      if (frozen || span.draftRev !== draftRev) return false
      draft = draft.slice(0, span.start) + text + draft.slice(span.end)
      start = span.start + text.length
      selEnd = start
      draftRev++
      return true
    },
  }
  return {
    actions,
    get draft() { return draft },
    get caret() { return start },
    get selectionEnd() { return selEnd },
    get draftRev() { return draftRev },
    setSelection(s: number, e = s) { start = s; selEnd = e },
    setFrozen(value: boolean) { frozen = value },
    isFrozen: () => frozen,
  }
}

interface StubEditor {
  closest(selector: string): StubEditor | null
  hasAttribute(name: string): boolean
  contains(node: unknown): boolean
}

function createStubComposer(inComposer = true) {
  const editor: StubEditor = {
    closest(selector: string) {
      if (selector.includes('[contenteditable="true"]')) return editor
      if (selector.includes('[data-input-scroll]')) return inComposer ? editor : null
      return null
    },
    hasAttribute: (name: string) => inComposer && (name === 'data-phase' || name === 'data-composer-input'),
    contains: (node: unknown) => node === editor,
  }
  const container = {
    contains: (node: unknown) => node === editor,
  } as unknown as HTMLElement
  return { editor: editor as unknown as HTMLElement, container }
}

function createEventBus() {
  const listeners = new Map<string, Set<EventListener>>()
  let visibilityState = 'visible'
  const addEventListener = (type: string, fn: EventListener): void => {
    let set = listeners.get(type)
    if (set === undefined) {
      set = new Set()
      listeners.set(type, set)
    }
    set.add(fn)
  }
  const removeEventListener = (type: string, fn: EventListener): void => {
    listeners.get(type)?.delete(fn)
  }
  const emit = (type: string, init: Record<string, unknown> = {}) => {
    let defaultPrevented = false
    let propagationStopped = false
    const event = {
      type,
      target: null,
      key: '',
      code: '',
      keyCode: 0,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      inputType: '',
      data: null,
      getModifierState: () => false,
      ...init,
      get defaultPrevented() { return defaultPrevented },
      preventDefault() { defaultPrevented = true },
      stopPropagation() { propagationStopped = true },
    }
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event as unknown as Event)
    return { defaultPrevented, propagationStopped }
  }
  return {
    target: {
      get visibilityState() { return visibilityState },
      addEventListener,
      removeEventListener,
    },
    setVisibility(state: string) { visibilityState = state },
    emit,
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  }
}

test('insertNewline inserts at caret, replaces selections, and rejects invalid or stale spans', () => {
  const model = createDraftModel('第一行第二行', 3)
  assert.equal(insertNewline(model.actions), true)
  assert.equal(model.draft, '第一行\n第二行')
  assert.equal(model.caret, 4)

  model.setSelection(1, 3)
  assert.equal(insertNewline(model.actions), true)
  assert.equal(model.draft, '第\n\n第二行')
  assert.equal(model.caret, 2)

  model.setFrozen(true)
  assert.equal(insertNewline(model.actions), false)
  assert.equal(model.draft, '第\n\n第二行')

  assert.equal(insertNewline(undefined), false)
  assert.equal(insertNewline({}), false)
  assert.equal(insertNewline({ captureInsertion: () => ({ start: 5, end: 2, draftRev: 1 }), insertText: () => true }), false)
  assert.equal(insertNewline({ captureInsertion: () => undefined, insertText: () => true }), false)

  assert.equal(isComposerFrozen('plain'), false)
  assert.equal(isComposerFrozen('claimed'), false)
  assert.equal(isComposerFrozen('adjudicating'), true)
  assert.equal(isComposerFrozen('submitting'), true)
  assert.equal(isComposerFrozen('sending'), true)

  // insertComposerLineBreak prefers Lexical's beforeinput('insertLineBreak') when supported,
  // falling back to insertNewline(inputActions) when no Lexical handler prevents default.
  const origInputEvent = Reflect.get(globalThis, 'InputEvent')
  class FakeInputEvent {
    readonly type: string
    readonly inputType: string
    defaultPrevented = false
    constructor(type: string, init?: { inputType?: string }) {
      this.type = type
      this.inputType = init?.inputType ?? ''
    }
    preventDefault() { this.defaultPrevented = true }
  }
  try {
    Reflect.set(globalThis, 'InputEvent', FakeInputEvent)
    const received: FakeInputEvent[] = []
    const synthetic = new WeakSet<Event>()
    const lexicalEditor = {
      dispatchEvent(ev: FakeInputEvent) {
        received.push(ev)
        ev.preventDefault()
        return false
      },
    } as unknown as HTMLElement
    const fallbackModel = createDraftModel('ab', 1)
    assert.equal(insertComposerLineBreak(lexicalEditor, fallbackModel.actions, synthetic), true)
    assert.equal(received.length, 1)
    assert.equal(received[0]!.inputType, 'insertLineBreak')
    assert.equal(synthetic.has(received[0] as unknown as Event), true)
    assert.equal(fallbackModel.draft, 'ab', 'Lexical handled beforeinput so span fallback must not double-insert')

    const nonLexicalEditor = { dispatchEvent: () => true } as unknown as HTMLElement
    assert.equal(insertComposerLineBreak(nonLexicalEditor, fallbackModel.actions, synthetic), true)
    assert.equal(fallbackModel.draft, 'a\nb', 'fallback inserts newline via inputActions when beforeinput is unhandled')
  } finally {
    if (origInputEvent === undefined) Reflect.deleteProperty(globalThis, 'InputEvent')
    else Reflect.set(globalThis, 'InputEvent', origInputEvent)
  }
})

test('remote composer guard blocks IME composition Enter without preventing default and permits post-composition Enter', () => {
  const docBus = createEventBus()
  const winBus = createEventBus()
  const registry = createComposerRegistry()
  const { editor, container } = createStubComposer(true)
  const model = createDraftModel('你好', 2)
  registry.register({ getContainer: () => container, actions: model.actions, isFrozen: model.isFrozen })
  const dispose = installRemoteComposerGuard(docBus.target, winBus.target, registry)

  const imeIsComposing = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13, isComposing: true })
  assert.equal(imeIsComposing.propagationStopped, true)
  assert.equal(imeIsComposing.defaultPrevented, false)

  const ime229 = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 229, isComposing: false })
  assert.equal(ime229.propagationStopped, true)
  assert.equal(ime229.defaultPrevented, false)

  const imeProcess = docBus.emit('keydown', { target: editor, key: 'Process', code: 'Enter', keyCode: 229, isComposing: true })
  assert.equal(imeProcess.propagationStopped, true)
  assert.equal(imeProcess.defaultPrevented, false)

  docBus.emit('compositionstart', { target: editor })
  const duringComposition = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(duringComposition.propagationStopped, true)
  assert.equal(duringComposition.defaultPrevented, false)

  docBus.emit('compositionend', { target: editor })
  const plainEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(plainEnter.propagationStopped, false)
  assert.equal(plainEnter.defaultPrevented, false)
  assert.equal(model.draft, '你好')

  dispose()
  assert.equal(docBus.listenerCount(), 0)
  assert.equal(winBus.listenerCount(), 0)
})

test('remote composer guard converts secondary Shift+Enter and beforeinput line breaks into single newlines without submitting', () => {
  let clock = 1000
  const docBus = createEventBus()
  const winBus = createEventBus()
  const registry = createComposerRegistry()
  const { editor, container } = createStubComposer(true)
  const model = createDraftModel('abcdef', 3)
  registry.register({ getContainer: () => container, actions: model.actions, isFrozen: model.isFrozen })
  const dispose = installRemoteComposerGuard(docBus.target, winBus.target, registry, () => clock)

  // Case 1: HarmonyOS/tablet external keyboard drops shiftKey while getModifierState('Shift') is true.
  const modStateEnter = docBus.emit('keydown', {
    target: editor, key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: false,
    getModifierState: (name: string) => name === 'Shift',
  })
  assert.equal(modStateEnter.defaultPrevented, true)
  assert.equal(modStateEnter.propagationStopped, true)
  assert.equal(model.draft, 'abc\ndef')
  assert.equal(model.caret, 4)

  // Paired beforeinput fired immediately after guarded Shift+Enter must be deduplicated (no double newline).
  const dupBeforeInput = docBus.emit('beforeinput', { target: editor, inputType: 'insertLineBreak' })
  assert.equal(dupBeforeInput.defaultPrevented, true)
  assert.equal(dupBeforeInput.propagationStopped, true)
  assert.equal(model.draft, 'abc\ndef')

  // Case 2: Tracked Shift keydown + Enter where both shiftKey and getModifierState('Shift') are false.
  clock += 200
  docBus.emit('keydown', { target: editor, key: 'Shift', code: 'ShiftLeft', keyCode: 16 })
  const heldShiftEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: false })
  assert.equal(heldShiftEnter.defaultPrevented, true)
  assert.equal(heldShiftEnter.propagationStopped, true)
  assert.equal(model.draft, 'abc\n\ndef')
  assert.equal(model.caret, 5)

  // Case 3: Held Shift + IME Process 229 + beforeinput insertParagraph inserts one newline.
  clock += 200
  docBus.emit('keydown', { target: editor, key: 'Process', code: '', keyCode: 229, shiftKey: false })
  const shiftedPara = docBus.emit('beforeinput', { target: editor, inputType: 'insertParagraph' })
  assert.equal(shiftedPara.defaultPrevented, true)
  assert.equal(shiftedPara.propagationStopped, true)
  assert.equal(model.draft, 'abc\n\n\ndef')

  // Releasing Shift restores normal plain Enter submission.
  clock += 200
  docBus.emit('keyup', { target: editor, key: 'Shift', code: 'ShiftLeft', keyCode: 16 })
  const normalEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(normalEnter.defaultPrevented, false)
  assert.equal(normalEnter.propagationStopped, false)

  // Case 4: Explicit beforeinput insertLineBreak inserts newline and blocks trailing unshifted Enter within dedupe window.
  clock += 200
  const explicitLineBreak = docBus.emit('beforeinput', { target: editor, inputType: 'insertLineBreak' })
  assert.equal(explicitLineBreak.defaultPrevented, true)
  assert.equal(explicitLineBreak.propagationStopped, true)
  assert.equal(model.draft, 'abc\n\n\n\ndef')
  const trailingEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(trailingEnter.defaultPrevented, true)
  assert.equal(trailingEnter.propagationStopped, true)

  // Case 5: blur/visibilitychange resets held Shift so it never sticks across tab switches.
  clock += 200
  docBus.emit('keydown', { target: editor, key: 'Shift', code: 'ShiftLeft', keyCode: 16 })
  winBus.emit('blur')
  const afterBlurEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(afterBlurEnter.defaultPrevented, false)
  assert.equal(afterBlurEnter.propagationStopped, false)

  // Case 6: Non-composer targets are untouched, and Ctrl/Meta/Alt+Enter are untouched.
  const other = createStubComposer(false)
  docBus.emit('keydown', { target: other.editor, key: 'Shift', code: 'ShiftLeft', keyCode: 16 })
  const nonComposerEnter = docBus.emit('keydown', { target: other.editor, key: 'Enter', code: 'Enter', keyCode: 13 })
  assert.equal(nonComposerEnter.defaultPrevented, false)
  assert.equal(nonComposerEnter.propagationStopped, false)
  const ctrlEnter = docBus.emit('keydown', { target: editor, key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: true })
  assert.equal(ctrlEnter.defaultPrevented, false)
  assert.equal(ctrlEnter.propagationStopped, false)

  dispose()
})

test('remote composer guard isolates multiple composers and respects frozen phase', () => {
  const docBus = createEventBus()
  const winBus = createEventBus()
  const registry = createComposerRegistry()
  const main = createStubComposer(true)
  const side = createStubComposer(true)
  const mainModel = createDraftModel('main', 4)
  const sideModel = createDraftModel('side', 4)
  registry.register({ getContainer: () => main.container, actions: mainModel.actions, isFrozen: mainModel.isFrozen })
  registry.register({ getContainer: () => side.container, actions: sideModel.actions, isFrozen: sideModel.isFrozen })
  const dispose = installRemoteComposerGuard(docBus.target, winBus.target, registry)

  docBus.emit('beforeinput', { target: side.editor, inputType: 'insertLineBreak' })
  assert.equal(mainModel.draft, 'main')
  assert.equal(sideModel.draft, 'side\n')

  sideModel.setFrozen(true)
  const frozenEv = docBus.emit('beforeinput', { target: side.editor, inputType: 'insertLineBreak' })
  assert.equal(frozenEv.defaultPrevented, true)
  assert.equal(sideModel.draft, 'side\n')

  dispose()
})

test('built client bundle registers newline slot only in remote mode and leaves desktop untouched', async () => {
  const bundle = await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8')
  const loadClient = (isRemote: boolean) => {
    let factory: ((req: (id: string) => unknown) => { apply(ctx: unknown): Promise<unknown> }) | undefined
    const docBus = createEventBus()
    const winBus = createEventBus()
    const styles: { textContent: string; removed: boolean; remove(): void }[] = []
    const documentStub = {
      documentElement: { hasAttribute: (name: string) => isRemote && name === 'data-eduwork-remote' },
      head: {
        appendChild: (node: { textContent: string; removed: boolean; remove(): void }) => {
          styles.push(node)
          return node
        },
      },
      createElement: () => {
        const node = { textContent: '', removed: false, remove() { node.removed = true } }
        return node
      },
      activeElement: null,
      ...docBus.target,
    }
    const windowStub = {
      ...winBus.target,
      __ModuleLoader__: {
        load: (entry: { factory: typeof factory }) => { factory = entry.factory },
      },
    }
    vm.runInNewContext(bundle, { window: windowStub, document: documentStub })
    assert.ok(factory !== undefined)
    const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
    const React = {
      useEffect: () => {},
      useRef: <T,>(initial: T) => ({ current: initial }),
      useState: <T,>(initial: T) => [initial, () => {}],
      useCallback: <T,>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useId: () => 'id',
      useSyncExternalStore: () => ({ status: 'ready', value: undefined, writable: true }),
    }
    const plugin = factory(id => {
      if (id === 'react') return React
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: Symbol('Fragment') }
      throw new Error(`unexpected require: ${id}`)
    })
    return { plugin, docBus, winBus, styles }
  }

  // Desktop mode (no data-eduwork-remote): mounts host settings, never touches composer slot or keyboard guard.
  const desktop = loadClient(false)
  const desktopSlots: string[] = []
  let mountedRemote = 0
  await desktop.plugin.apply({
    effect: (fn: () => () => void) => fn(),
    locale: { register: () => () => {}, bind: () => (k: string) => k },
    remote: { $mount: async () => { mountedRemote++; return async () => {} } },
    inject: () => {},
    slots: {
      inject: (name: string, fn: () => () => void) => { desktopSlots.push(name); fn() },
      register: () => () => {},
    },
  })
  assert.equal(mountedRemote, 1)
  assert.deepEqual(desktopSlots, [])
  assert.equal(desktop.styles.length, 0)
  assert.equal(desktop.docBus.listenerCount(), 0)

  // Remote mode (data-eduwork-remote): registers settings.action + conversation.input.left + keyboard guard.
  const remote = loadClient(true)
  const registered: { spec: Record<string, unknown>; component: (props: Record<string, unknown>) => { props: Record<string, unknown> } | null }[] = []
  const disposers: (() => void)[] = []
  await remote.plugin.apply({
    effect: (fn: () => () => void) => { disposers.push(fn()) },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => dictionaries.zh[key as keyof typeof dictionaries.zh] ?? key,
    },
    remote: { $mount: async () => { assert.fail('remote device must not mount host settings') } },
    inject: () => {},
    slots: {
      inject: (_name: string, fn: () => () => void) => { disposers.push(fn()) },
      register: (spec: Record<string, unknown>, component: (props: Record<string, unknown>) => { props: Record<string, unknown> } | null) => {
        registered.push({ spec, component })
        return () => {}
      },
    },
  })
  assert.deepEqual(registered.map(r => r.spec.name), ['settings.action', 'conversation.input.left'])
  assert.equal(registered[1]!.spec.id, 'remote-access.newline')
  assert.ok(remote.styles[0]!.textContent.includes('.eduwork-remote-newline'))
  assert.ok(remote.docBus.listenerCount() > 0)

  const newlineSlot = registered[1]!
  const injected = (newlineSlot.spec.inject as (id: string) => Record<string, unknown>)('session-1')
  const model = createDraftModel('第一行第二行', 3)
  const tree = newlineSlot.component({ ...injected, inputActions: model.actions, useInput: (sel: (s: { phase: string }) => string) => sel({ phase: 'plain' }) })
  assert.ok(tree !== null)
  assert.equal(tree.props['aria-label'], dictionaries.zh.newlineTitle)
  assert.equal(tree.props.disabled, false)
  let mouseDownPrevented = false
  ;(tree.props.onMouseDown as (ev: { preventDefault(): void }) => void)({ preventDefault() { mouseDownPrevented = true } })
  assert.equal(mouseDownPrevented, true)
  ;(tree.props.onClick as () => void)()
  assert.equal(model.draft, '第一行\n第二行')
  assert.equal(model.caret, 4)

  // Missing inputActions hides button cleanly.
  assert.equal(newlineSlot.component({ ...injected, inputActions: undefined }), null)
  // Frozen phase disables button.
  const frozenTree = newlineSlot.component({ ...injected, inputActions: model.actions, useInput: (sel: (s: { phase: string }) => string) => sel({ phase: 'sending' }) })
  assert.equal(frozenTree!.props.disabled, true)
  // English locale labels match en dictionary.
  const enTree = newlineSlot.component({
    ...injected,
    t: (key: keyof typeof dictionaries.en) => dictionaries.en[key],
    inputActions: model.actions,
    useInput: (sel: (s: { phase: string }) => string) => sel({ phase: 'plain' }),
  })
  assert.equal(enTree!.props['aria-label'], 'Insert a new line')

  for (const dispose of disposers) dispose()
  assert.equal(remote.styles[0]!.removed, true)
  assert.equal(remote.docBus.listenerCount(), 0)
  assert.equal(remote.winBus.listenerCount(), 0)
})
