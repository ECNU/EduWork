import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import {
  ACTIVE_HIGHLIGHT_NAME,
  HIGHLIGHT_NAME,
  anchorQuote,
  classifyDomMutations,
  collectSessionAnnotations,
  collectTextSegments,
  createHighlightRegistry,
  createLayoutCache,
  findAnchorAtPoint,
  isAnchorLive,
  layoutOverlay,
  messageRowKeys,
  resolveSessionAnchors,
  scrollToAnchoredRange,
  supportsCustomHighlights,
} from '../src/client/highlights.js'
import { reference, encode } from '../src/client/reference.js'
import { envelope } from '../src/protocol.js'
import { createModelSerializer } from '../src/client/prompt.js'
import { sentAnnotationMeta, sentAnnotationRule } from '../src/client/sent.js'

// Lightweight read-only DOM tree + TreeWalker + Range harness for Node unit tests.
function createFakeDocument() {
  const head = makeElement('head', {}, [])
  const body = makeElement('body', {}, [])
  const doc = {
    nodeType: 9,
    head,
    body,
    documentElement: makeElement('html', {}, [head, body]),
    createElement(tag) {
      const el = makeElement(tag, {}, [])
      el.ownerDocument = doc
      return el
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector) {
      return queryAll(this.documentElement, selector)
    },
    createRange() {
      const range = {
        startContainer: null,
        startOffset: 0,
        endContainer: null,
        endOffset: 0,
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset },
        toString() { return extractRangeText(this) },
        getClientRects() { return this._rects ?? [] },
        getBoundingClientRect() { return this._rects?.[0] ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
      }
      return range
    },
    createTreeWalker(root, whatToShow, filter) {
      const nodes = []
      const walk = node => {
        for (const child of node.childNodes ?? []) {
          const isEl = child.nodeType === 1
          const isText = child.nodeType === 3
          const matchesMask = (isEl && (whatToShow & 1)) || (isText && (whatToShow & 4))
          let decision = 3
          if (matchesMask) decision = filter ? filter.acceptNode(child) : 1
          if (decision === 2) continue // FILTER_REJECT: skip subtree
          if (decision === 1) nodes.push(child) // FILTER_ACCEPT
          if (isEl) walk(child)
        }
      }
      walk(root)
      let index = -1
      return {
        nextNode() {
          index += 1
          return index < nodes.length ? nodes[index] : null
        },
      }
    },
  }
  const attachDoc = node => {
    node.ownerDocument = doc
    for (const child of node.childNodes ?? []) attachDoc(child)
  }
  attachDoc(doc.documentElement)
  return doc
}

function makeText(data) {
  return { nodeType: 3, data, nodeValue: data, parentNode: null, parentElement: null, ownerDocument: null, isConnected: true }
}

function makeElement(tag, attrs = {}, children = [], rect = null) {
  const attrMap = new Map(Object.entries(attrs))
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childNodes: [],
    parentNode: null,
    parentElement: null,
    ownerDocument: null,
    isConnected: true,
    _rect: rect,
    _style: {},
    textContent: '',
    getAttribute(name) { return attrMap.has(name) ? attrMap.get(name) : null },
    hasAttribute(name) { return attrMap.has(name) },
    setAttribute(name, value) { attrMap.set(name, String(value)) },
    appendChild(child) {
      child.parentNode = el
      child.parentElement = el
      if (el.ownerDocument) {
        const setDoc = n => { n.ownerDocument = el.ownerDocument; for (const c of n.childNodes ?? []) setDoc(c) }
        setDoc(child)
      }
      el.childNodes.push(child)
      return child
    },
    remove() {
      if (!el.parentNode) return
      const idx = el.parentNode.childNodes.indexOf(el)
      if (idx >= 0) el.parentNode.childNodes.splice(idx, 1)
      el.parentNode = null
      el.parentElement = null
      const markDisconnected = n => { n.isConnected = false; for (const c of n.childNodes ?? []) markDisconnected(c) }
      markDisconnected(el)
    },
    contains(target) {
      let cur = target
      while (cur) {
        if (cur === el) return true
        cur = cur.parentNode
      }
      return false
    },
    matches(selector) {
      return selector.split(',').some(part => matchSimpleSelector(el, part.trim()))
    },
    closest(selector) {
      let cur = el
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    },
    querySelector(selector) { return queryAll(el, selector)[0] ?? null },
    querySelectorAll(selector) { return queryAll(el, selector) },
    getBoundingClientRect() { return el._rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
  }
  for (const child of children) el.appendChild(typeof child === 'string' ? makeText(child) : child)
  return el
}

function matchSimpleSelector(el, selector) {
  const tagAttr = /^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector)
  if (tagAttr) {
    if (tagAttr[1] && el.tagName !== tagAttr[1].toUpperCase()) return false
    if (!el.hasAttribute(tagAttr[2])) return false
    if (tagAttr[3] !== undefined && el.getAttribute(tagAttr[2]) !== tagAttr[3]) return false
    return true
  }
  return el.tagName === selector.toUpperCase()
}

function queryAll(root, selector) {
  const out = []
  const visit = node => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType === 1) {
        if (child.matches(selector)) out.push(child)
        visit(child)
      }
    }
  }
  visit(root)
  return out
}

function extractRangeText(range) {
  if (!range.startContainer || !range.endContainer) return ''
  if (range.startContainer === range.endContainer) {
    return range.startContainer.data.slice(range.startOffset, range.endOffset)
  }
  let root = range.startContainer
  while (root.parentNode) root = root.parentNode
  const texts = []
  const collect = n => {
    if (n.nodeType === 3) texts.push(n)
    else for (const c of n.childNodes ?? []) collect(c)
  }
  collect(root)
  const startIdx = texts.indexOf(range.startContainer)
  const endIdx = texts.indexOf(range.endContainer)
  if (startIdx < 0 || endIdx < startIdx) return ''
  let out = ''
  for (let i = startIdx; i <= endIdx; i += 1) {
    const t = texts[i].data
    if (i === startIdx) out += t.slice(range.startOffset)
    else if (i === endIdx) out += t.slice(0, range.endOffset)
    else out += t
  }
  return out
}

function snapshotTree(node) {
  if (node.nodeType === 3) return { text: node.data }
  return { tag: node.tagName, children: node.childNodes.map(snapshotTree) }
}

const t = key => ({ notePrefix: '批注：', noted: '批注', number: '批注', jumpToSource: '定位原文', invalid: 'invalid' })[key] ?? key

test('anchors multi-node spans across bold, italic and inline code without mutating DOM', () => {
  const doc = createFakeDocument()
  const row = makeElement('div', { 'data-chat-node-key': 'row-1' }, [
    makeElement('p', {}, [
      'Use ',
      makeElement('strong', {}, ['fast ', makeElement('em', {}, ['vector'])]),
      ' ',
      makeElement('code', {}, ['search()']),
      ' to locate matches.',
    ]),
  ])
  doc.body.appendChild(row)
  const before = snapshotTree(row)

  const anchored = anchorQuote(row, {
    quote: 'vector search()',
    context: { before: 'Use fast ', after: ' to locate matches.' },
  })
  assert.ok(anchored)
  assert.equal(anchored.range.toString(), 'vector search()')
  assert.equal(anchored.range.startContainer.data, 'vector')
  assert.equal(anchored.range.startOffset, 0)
  assert.equal(anchored.range.endContainer.data, 'search()')
  assert.equal(anchored.range.endOffset, 8)
  assert.deepEqual(snapshotTree(row), before, 'anchoring must never mutate DOM nodes')
})

test('deterministically disambiguates duplicate quotes via context.before, context.after and usedSpans', () => {
  const doc = createFakeDocument()
  const row = makeElement('div', { 'data-chat-node-key': 'row-dup' }, [
    makeElement('p', {}, ['Alpha token one. Beta token two. Gamma token three.']),
  ])
  doc.body.appendChild(row)

  const second = anchorQuote(row, { quote: 'token', context: { before: 'Beta', after: 'two.' } })
  const third = anchorQuote(row, { quote: 'token', context: { before: 'Gamma', after: 'three.' } })
  const first = anchorQuote(row, { quote: 'token', context: { before: 'Alpha', after: 'one.' } })
  assert.equal(first.start, 6)
  assert.equal(second.start, 22)
  assert.equal(third.start, 39)

  // Two distinct annotations without context claim consecutive occurrences deterministically.
  const used = new Set()
  const a = anchorQuote(row, { quote: 'token' }, { usedSpans: used })
  const b = anchorQuote(row, { quote: 'token' }, { usedSpans: used })
  assert.equal(a.start, 6)
  assert.equal(b.start, 22)

  // Two annotations with identical context pointing to the 2nd occurrence both anchor to the 2nd.
  const usedSame = new Set()
  const c1 = anchorQuote(row, { quote: 'token', context: { before: 'Beta', after: 'two.' } }, { usedSpans: usedSame })
  const c2 = anchorQuote(row, { quote: 'token', context: { before: 'Beta', after: 'two.' } }, { usedSpans: usedSame })
  assert.equal(c1.start, 22)
  assert.equal(c2.start, 22)
})

test('anchors multi-paragraph and line-break quotes and skips plugin UI / style nodes', () => {
  const doc = createFakeDocument()
  const row = makeElement('div', { 'data-chat-node-key': 'row-blocks' }, [
    makeElement('style', {}, ['p { color: red }']),
    makeElement('p', {}, ['First paragraph.']),
    makeElement('p', {}, ['Second ', makeElement('br'), 'line.']),
    makeElement('span', { 'data-eduwork-annotation-ui': '' }, ['First paragraph.']),
  ])
  doc.body.appendChild(row)

  const segs = collectTextSegments(row)
  assert.ok(!segs.text.includes('color: red'))
  assert.equal(segs.text.split('First paragraph.').length, 2, 'plugin UI text must be excluded')

  const crossPara = anchorQuote(row, { quote: 'First paragraph.\nSecond line.' })
  assert.ok(crossPara)
  assert.equal(crossPara.range.startContainer.data, 'First paragraph.')
  assert.equal(crossPara.range.startOffset, 0)
  assert.equal(crossPara.range.endContainer.data, 'line.')
  assert.equal(crossPara.range.endOffset, 5)
})

test('handles missing rows, stale quotes, wrong sessions and legacy sent records cleanly', async () => {
  const doc = createFakeDocument()
  const row = makeElement('div', { 'data-chat-node-key': 'k-ans' }, [
    makeElement('p', {}, ['Current answer text with key insight.']),
  ])
  doc.body.appendChild(row)

  const refValid = reference('key insight', 'clarify', t, { sessionId: 's1', messageId: 'm1' }, { before: 'with ', after: '.' })
  const refStale = reference('removed phrase', 'stale', t, { sessionId: 's1', messageId: 'm1' }, { before: '', after: '' })
  const refMissingRow = reference('other text', '', t, { sessionId: 's1', messageId: 'm-missing' }, { before: '', after: '' })
  const refOtherSession = reference('key insight', '', t, { sessionId: 's2', messageId: 'm1' }, { before: 'with ', after: '.' })

  const legacySerialize = createModelSerializer(() => 'invalid')
  const legacyWire = await legacySerialize(encode('Current answer', 'legacy note', { sessionId: 's1', messageId: 'm1' }), new AbortController().signal)
  const v1Wire = envelope([{ text: 'key insight', comment: 'sent note', source: { sessionId: 's1', messageId: 'm1' }, context: { before: 'with ', after: '.' } }], 'follow-up')

  const chat = {
    nodes: new Map([
      ['k-ans', { kind: 'assistant-step', data: { status: 'settled', turn: 1, finalNode: { messageId: 'm1' } } }],
      ['k-tail', { kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'm1' } } } }],
      ['k-user-1', { kind: 'user', data: { content: [{ type: 'text', text: v1Wire }] } }],
      ['k-user-2', { kind: 'user', data: { content: [{ type: 'text', text: legacyWire }] } }],
    ]),
    locations: { getTurn: () => ['k-ans', 'k-tail'] },
  }
  const occurrences = [
    { ...refValid, occurrenceId: 1 },
    { ...refStale, occurrenceId: 2 },
    { ...refMissingRow, occurrenceId: 3 },
    { ...refOtherSession, occurrenceId: 4 },
  ]

  const collected = collectSessionAnnotations(chat, occurrences, 's1')
  assert.deepEqual(collected.map(item => [item.kind, item.number, item.quote]), [
    ['pending', 1, 'key insight'],
    ['pending', 2, 'removed phrase'],
    ['pending', 3, 'other text'],
    ['sent', 1, 'key insight'],
    ['sent', 1, 'Current answer'],
  ])

  const resolved = resolveSessionAnchors(doc, chat, collected)
  assert.equal(resolved.length, 3, 'stale and missing rows are dropped gracefully without throwing')
  assert.deepEqual(resolved.map(r => [r.item.kind, r.range.toString()]), [
    ['pending', 'key insight'],
    ['sent', 'key insight'],
    ['sent', 'Current answer'],
  ])

  // Verify WeakMap metadata preserves source without breaking sentAnnotationRule.match shape.
  const legacyMatch = sentAnnotationRule.match(legacyWire, 0)
  assert.deepEqual(Object.keys(legacyMatch.data).sort(), ['index', 'note', 'quote'])
  assert.deepEqual(sentAnnotationMeta(legacyMatch.data), { source: { messageId: 'm1' } })
})

test('CSS custom highlight registry isolates concurrent sessions and cleans up style tag', () => {
  const doc = createFakeDocument()
  const store = new Map()
  class FakeHighlight extends Set {
    constructor(...ranges) { super(ranges); this.priority = 0 }
  }
  const win = { CSS: { highlights: store }, Highlight: FakeHighlight }
  assert.equal(supportsCustomHighlights(win), true)
  assert.equal(supportsCustomHighlights({}), false)

  const registry = createHighlightRegistry(win, doc)
  const r1 = { id: 'r1' }, r2 = { id: 'r2' }, r3 = { id: 'r3' }
  assert.equal(registry.update('s1', [r1], [r1]), true)
  assert.equal(registry.update('s2', [r2, r3], []), true)
  assert.equal(doc.querySelectorAll('style[data-eduwork-annotation-highlights]').length, 1)
  assert.equal(store.get(HIGHLIGHT_NAME).size, 3)
  assert.equal(store.get(HIGHLIGHT_NAME).priority, 1)
  assert.equal(store.get(ACTIVE_HIGHLIGHT_NAME).size, 1)
  assert.equal(store.get(ACTIVE_HIGHLIGHT_NAME).priority, 2)

  registry.clear('s1')
  assert.equal(store.get(HIGHLIGHT_NAME).size, 2, 'clearing one session must preserve sibling sessions')
  assert.equal(store.has(ACTIVE_HIGHLIGHT_NAME), false)

  registry.clear('s2')
  assert.equal(store.size, 0)
  assert.equal(doc.querySelectorAll('style[data-eduwork-annotation-highlights]').length, 0)
})

test('overlay layout clips to scroll container, avoids drag regions/inputs, resolves badge collisions and builds fallback rects', () => {
  const doc = createFakeDocument()
  const dragBar = makeElement('div', { 'data-window-drag-region': '' }, [], { left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40 })
  const scroller = makeElement('div', {}, [], { left: 20, top: 40, right: 800, bottom: 600, width: 780, height: 560 })
  scroller._style = { overflowY: 'auto', overflowX: 'visible' }
  const row = makeElement('div', { 'data-chat-node-key': 'row-1' }, [], { left: 40, top: 80, right: 760, bottom: 500, width: 720, height: 420 })
  const composer = makeElement('textarea', {}, [], { left: 40, top: 540, right: 760, bottom: 620, width: 720, height: 80 })
  scroller.appendChild(row)
  doc.body.appendChild(dragBar)
  doc.body.appendChild(scroller)
  doc.body.appendChild(composer)

  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    getComputedStyle(el) {
      if (el === doc.documentElement) return { getPropertyValue: () => '' }
      return el._style ?? { overflowY: 'visible', overflowX: 'visible' }
    },
  }

  const makeAnchor = (id, number, kind, rects) => ({
    item: { id, number, kind, quote: 'q', note: '' },
    row,
    range: { getClientRects: () => rects },
  })

  const anchors = [
    // Two overlapping anchors at same position -> badges must separate horizontally.
    makeAnchor('pending:1', 1, 'pending', [{ left: 100, top: 120, right: 240, bottom: 140, width: 140, height: 20 }]),
    makeAnchor('pending:2', 2, 'pending', [{ left: 100, top: 120, right: 240, bottom: 140, width: 140, height: 20 }]),
    // Scrolled above the drag bar -> must be hidden.
    makeAnchor('pending:3', 3, 'pending', [{ left: 100, top: 10, right: 200, bottom: 30, width: 100, height: 20 }]),
    // Inside composer exclusion area -> must be excluded.
    makeAnchor('pending:4', 4, 'pending', [{ left: 100, top: 550, right: 200, bottom: 570, width: 100, height: 20 }]),
  ]

  const result = layoutOverlay(anchors, new Set(['pending:2']), doc.body, true, win)
  assert.equal(result.badges.length, 2)
  assert.equal(result.badges[0].id, 'pending:1')
  assert.equal(result.badges[1].id, 'pending:2')
  assert.equal(result.badges[1].active, true)
  assert.ok(result.badges[1].left >= result.badges[0].left + 16, 'colliding badges must offset cleanly')
  assert.ok(result.badges.every(b => b.top >= 40), 'badges must stay below drag region')
  assert.equal(result.fallbackRects.length, 2, 'fallback highlight rects exclude hidden and composer-overlapping spans')
})

test('scrollToAnchoredRange scrolls container smoothly to exact range and falls back to row.scrollIntoView', () => {
  const doc = createFakeDocument()
  const scrollCalls = []
  const scroller = makeElement('div', {}, [], { left: 0, top: 50, right: 800, bottom: 550, width: 800, height: 500 })
  scroller._style = { overflowY: 'auto', overflowX: 'visible' }
  scroller.scrollTop = 100
  scroller.scrollHeight = 2000
  scroller.clientHeight = 500
  scroller.scrollTo = opts => scrollCalls.push(opts)

  const rowScrollCalls = []
  const row = makeElement('div', { 'data-chat-node-key': 'row-1' })
  row.scrollIntoView = opts => rowScrollCalls.push(opts)
  scroller.appendChild(row)
  doc.body.appendChild(scroller)

  const win = {
    innerHeight: 700,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: el => el._style ?? { overflowY: 'visible' },
  }
  const range = { getClientRects: () => [{ left: 60, top: 900, right: 200, bottom: 920, width: 140, height: 20 }] }
  assert.equal(scrollToAnchoredRange(row, range, win), true)
  assert.equal(scrollCalls.length, 1)
  assert.equal(scrollCalls[0].behavior, 'smooth')
  assert.ok(scrollCalls[0].top > 600)

  // Reduced motion switches to auto behavior.
  const winReduced = { ...win, matchMedia: () => ({ matches: true }) }
  assert.equal(scrollToAnchoredRange(row, range, winReduced), true)
  assert.equal(scrollCalls[1].behavior, 'auto')

  // Missing range (stale quote) falls back to scrolling the row itself.
  assert.equal(scrollToAnchoredRange(row, null, win), true)
  assert.deepEqual(rowScrollCalls, [{ behavior: 'smooth', block: 'center' }])
})

test('bundled client wires jump-back across composer chips, bottom badges and sent annotation cards', async () => {
  let factory
  const window = { __ModuleLoader__: { load: entry => { factory = entry.factory } } }
  const document = { getSelection: () => ({ isCollapsed: true }), body: {} }
  vm.runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), { window, document })
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useEffect() {}, useLayoutEffect() {}, useRef: () => ({ current: null }),
    useState: initial => [initial, () => {}],
    useSyncExternalStore: (_s, snap) => snap?.(),
  }
  const plugin = factory(name => ({
    react: { default: React, ...React },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { useDismissOnOutsidePointer() {} },
  })[name])

  const sources = [], slots = []
  const origin = { sessionId: 's1', messageId: 'm1' }
  const ctx = { before: 'before ', after: ' after' }
  const value = reference('highlighted quote', 'note text', t, origin, ctx)
  const occurrences = [{ ...value, occurrenceId: 7 }]
  const scope = {
    uiConversation: { userText: { register: () => () => {} } },
    effect: fn => fn(),
    inputTriggers: { registerSource: src => { sources.push(src); return () => {} } },
    slots: { inject: (_name, fn) => fn(), register: (spec, component) => { slots.push({ spec, component }); return () => {} } },
    sessions: { scope: id => id === 's1' ? { bail: () => true } : undefined },
    get: () => ({ input: { for: () => ({ state: { getSnapshot: () => ({ occurrences }) } }) } }),
  }
  plugin.apply({ provide() {}, effect: fn => fn(), locale: { register: () => () => {}, bind: () => t }, inject: (_d, fn) => fn(scope) })

  const overlaySlot = slots.find(s => s.spec.name === 'conversation.input.overlay')
  const overlayInjected = overlaySlot.spec.inject('s1')
  const jumps = []
  overlayInjected.navigators.set('s1', { jumpTo: target => { jumps.push(target); return true } })

  // 1. Composer reference chip click -> openReference triggers jump-back.
  assert.equal(sources[0].openReference({ sessionId: 's1' }, { ref: value.ref }), true)
  assert.equal(jumps.length, 1)
  assert.equal(jumps[0].occurrenceId, 7)
  assert.equal(jumps[0].origin.messageId, 'm1')

  // 2. Bottom turnTail badge click -> triggers jump-back.
  const tailSlot = slots.find(s => s.spec.name === 'conversation.chat.turnTail')
  const tailTree = tailSlot.component({
    ...tailSlot.spec.inject('s1'),
    turn: { turn: 1 },
    t,
    useInput: sel => sel({ occurrences }),
    useConversation: sel => sel({
      views: new Map([['chat', {
        nodes: new Map([['tail', { kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'm1' } } } }]]),
        locations: { getTurn: () => ['tail'] },
      }]]),
    }),
  })
  const badgeBtn = tailTree.children[1]
  badgeBtn.props.onClick()
  assert.equal(jumps.length, 2)
  assert.equal(jumps[1].id, 'pending:7')

  // 3. SentAnnotation card click + explicit jump button -> triggers jump-back.
  const sentSlot = slots.find(s => s.spec.name === 'conversation.user.text.node')
  const sentData = { index: 1, quote: 'highlighted quote', note: 'note text', source: origin, context: ctx }
  const sentWrapper = sentSlot.component({
    ...sentSlot.spec.inject('s1'),
    node: { data: sentData },
    interactive: true,
    t,
  })
  const sentCard = sentWrapper.type(sentWrapper.props)
  sentCard.props.onClick({ target: {} })
  assert.equal(jumps.length, 3)
  assert.equal(jumps[2].quote, 'highlighted quote')
  assert.equal(jumps[2].origin.messageId, 'm1')
  const jumpBtn = sentCard.children[0].children[1]
  let stopped = 0
  jumpBtn.props.onClick({ stopPropagation() { stopped += 1 } })
  assert.equal(stopped, 1)
  assert.equal(jumps.length, 4)

  // 4. AnnotationHighlights attaches zero observers/listeners when there are no annotations.
  const listenerAdds = []
  let observerCount = 0
  const idleDoc = {
    getSelection: () => ({ isCollapsed: true }),
    body: {},
    addEventListener: name => listenerAdds.push(name),
    removeEventListener() {},
  }
  const idleWin = {
    __ModuleLoader__: { load: entry => { factory = entry.factory } },
    addEventListener: name => listenerAdds.push(name),
    removeEventListener() {},
    MutationObserver: class { constructor() { observerCount += 1 } observe() {} disconnect() {} },
    ResizeObserver: class { constructor() { observerCount += 1 } observe() {} disconnect() {} },
  }
  const idleEffects = []
  const IdleReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useEffect: fn => { idleEffects.push(fn) },
    useLayoutEffect() {},
    useRef: () => ({ current: null }),
    useState: initial => [initial, () => {}],
    useSyncExternalStore: (_s, snap) => snap?.(),
  }
  vm.runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: idleWin, document: idleDoc, MutationObserver: idleWin.MutationObserver, ResizeObserver: idleWin.ResizeObserver,
  })
  const idlePlugin = factory(name => ({
    react: { default: IdleReact, ...IdleReact },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { useDismissOnOutsidePointer() {} },
  })[name])
  let idleOverlay = null
  const idleScope = {
    uiConversation: { userText: { register: () => () => {} } },
    effect: fn => fn(),
    inputTriggers: { registerSource() {} },
    slots: { inject: (_n, fn) => fn(), register: (spec, comp) => { if (spec.name === 'conversation.input.overlay') idleOverlay = comp } },
  }
  idlePlugin.apply({ provide() {}, effect: fn => fn(), locale: { register: () => () => {}, bind: () => t }, inject: (_d, fn) => fn(idleScope) })
  const overlayTree = idleOverlay({
    sessionId: 'idle', previews: { subscribe() {}, get: () => undefined },
    selectionActions: { subscribe() {}, getSnapshot: () => [] },
    navigators: new Map(), t,
    useInput: sel => sel({ occurrences: [] }),
    useConversation: sel => sel({ views: new Map([['chat', { nodes: new Map(), locations: { getTurn: () => [] } }]]) }),
  })
  const highlightsNode = overlayTree.children[3]
  idleEffects.length = 0
  const renderedHighlights = highlightsNode.type(highlightsNode.props)
  assert.equal(renderedHighlights, null)
  for (const eff of idleEffects) eff()
  assert.deepEqual(listenerAdds, [], 'idle session with 0 annotations must not attach scroll/resize listeners')
  assert.equal(observerCount, 0, 'idle session with 0 annotations must not start MutationObserver/ResizeObserver')
})

test('supports live DSH ChatSnapshot facade (order + nodes.get + nodes.values without entries())', () => {
  const doc = createFakeDocument()
  const row = makeElement('div', { 'data-chat-node-key': '14:assistant-step1:1' }, [
    makeElement('p', {}, ['Native ', makeElement('strong', {}, ['CSS Custom Highlight']), ' anchoring works.']),
  ])
  doc.body.appendChild(row)

  const v1Wire = envelope([{
    text: 'CSS Custom Highlight',
    comment: 'keep DOM read-only',
    source: { sessionId: 's-live', messageId: 'm-live-1' },
    context: { before: 'Native ', after: ' anchoring works.' },
  }], 'confirm')

  const backing = new Map([
    ['14:assistant-step1:1', { key: '14:assistant-step1:1', kind: 'assistant-step', data: { status: 'settled', turn: 1, finalNode: { messageId: 'm-live-1' } } }],
    ['9:turn-tail1', { key: '9:turn-tail1', kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'm-live-1' } } } }],
    ['13:input-message-u1', { key: '13:input-message-u1', kind: 'user', data: { content: [{ type: 'text', text: v1Wire }] } }],
  ])
  // Mirror @deepseek-ai/dsh-client-ui-chat ChatSnapshot: no `.entries()` method.
  const liveSnapshot = {
    order: ['14:assistant-step1:1', '9:turn-tail1', '13:input-message-u1'],
    nodes: {
      get: key => backing.get(key),
      values: () => backing.values(),
    },
    locations: { getTurn: () => ['14:assistant-step1:1', '9:turn-tail1'] },
  }

  const keys = messageRowKeys(liveSnapshot)
  assert.equal(keys.get('m-live-1'), '14:assistant-step1:1')

  const collected = collectSessionAnnotations(liveSnapshot, [], 's-live')
  assert.equal(collected.length, 1)
  assert.equal(collected[0].kind, 'sent')
  assert.equal(collected[0].quote, 'CSS Custom Highlight')

  const resolved = resolveSessionAnchors(doc, liveSnapshot, collected)
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].nodeKey, '14:assistant-step1:1')
  assert.equal(resolved[0].range.toString(), 'CSS Custom Highlight')
})

test('positions code-block first-line, inline-code and CJK prose badges without glyph overlap and supports hover hit-testing', () => {
  const doc = createFakeDocument()
  const scroller = makeElement('div', {}, [], { left: 0, top: 40, right: 1000, bottom: 700, width: 1000, height: 660 })
  scroller._style = { overflowY: 'auto', overflowX: 'visible' }
  const proseText = makeText('实现非侵入式逐字高亮，完全不改动')
  const inlineCodeText = makeText('context.before')
  const preFirstLineText = makeText('computeHighlightBounds')
  const preHiddenText = makeText('scrolledOutToken')
  const pre = makeElement('pre', {}, [makeElement('code', {}, [preFirstLineText, preHiddenText])], {
    left: 60, top: 240, right: 640, bottom: 380, width: 580, height: 140,
  })
  const row = makeElement('div', { 'data-chat-node-key': 'row-code' }, [
    makeElement('p', {}, [proseText, makeElement('code', {}, [inlineCodeText])]),
    pre,
  ], { left: 40, top: 80, right: 800, bottom: 500, width: 760, height: 420 })
  scroller.appendChild(row)
  doc.body.appendChild(scroller)

  const win = {
    innerWidth: 1000,
    innerHeight: 720,
    getComputedStyle(el) {
      if (el === doc.documentElement) return { getPropertyValue: () => '' }
      return el._style ?? { overflowY: 'visible', overflowX: 'visible' }
    },
  }

  const makeRange = (node, rect) => ({
    startContainer: node,
    endContainer: node,
    getClientRects: () => [rect],
  })

  const proseRect = { left: 100, top: 120, right: 240, bottom: 140, width: 140, height: 20 }
  const inlineRect = { left: 300, top: 180, right: 410, bottom: 198, width: 110, height: 18 }
  const preFirstRect = { left: 180, top: 260, right: 340, bottom: 278, width: 160, height: 18 }
  const preScrolledOutRect = { left: 700, top: 260, right: 820, bottom: 278, width: 120, height: 18 }

  const anchors = [
    { item: { id: 'p:prose', number: 1, kind: 'pending', quote: '非侵入式逐字高亮', note: '' }, row, range: makeRange(proseText, proseRect) },
    { item: { id: 'p:code', number: 2, kind: 'pending', quote: 'context.before', note: '' }, row, range: makeRange(inlineCodeText, inlineRect) },
    { item: { id: 'p:pre', number: 3, kind: 'pending', quote: 'computeHighlightBounds', note: '' }, row, range: makeRange(preFirstLineText, preFirstRect) },
    { item: { id: 'p:pre-out', number: 4, kind: 'pending', quote: 'scrolledOutToken', note: '' }, row, range: makeRange(preHiddenText, preScrolledOutRect) },
  ]

  const { badges, hitRects } = layoutOverlay(anchors, new Set(), doc.body, false, win)
  assert.equal(badges.length, 3, 'horizontally scrolled-out <pre> badge must be hidden')

  const proseBadge = badges.find(b => b.id === 'p:prose')
  assert.equal(proseBadge.codeKind, 'prose')
  assert.ok(proseBadge.left >= proseRect.right + 2, 'prose badge must clear right edge of CJK highlight')
  assert.equal(proseBadge.top, proseRect.top - 8, 'prose badge vertical offset must stay compact above line without colliding upward')

  const inlineBadge = badges.find(b => b.id === 'p:code')
  assert.equal(inlineBadge.codeKind, 'code')
  assert.equal(inlineBadge.left, inlineRect.right - 2, 'inline code badge perches cleanly on top-right pill corner')
  assert.equal(inlineBadge.top, inlineRect.top - 11, 'inline code badge clears both line above and following glyph')

  const preBadge = badges.find(b => b.id === 'p:pre')
  assert.equal(preBadge.codeKind, 'pre')
  assert.ok(preBadge.left >= preFirstRect.right + 2, 'code-block badge must sit right of highlighted token')
  assert.ok(preBadge.top + 14 <= preFirstRect.top, 'first-line code-block badge bottom must sit above line-1 glyphs')

  // Pointer hit-testing against cached hitRects causes zero range.getClientRects() calls!
  let reflowCalls = 0
  const hitEntries = hitRects.map(entry => ({
    anchor: { ...entry.anchor, range: { getClientRects() { reflowCalls += 1; return [] } } },
    rects: entry.rects,
  }))
  assert.equal(findAnchorAtPoint(hitEntries, 200, 130)?.item.id, 'p:prose')
  assert.equal(findAnchorAtPoint(hitEntries, 260, 268)?.item.id, 'p:pre')
  assert.equal(findAnchorAtPoint(hitEntries, 10, 10), null)
  assert.equal(reflowCalls, 0, 'cached hitRects hit-testing must never trigger range.getClientRects()')

  const detached = { ...anchors[0], row: { isConnected: false } }
  assert.equal(findAnchorAtPoint([detached], 200, 130), null)

  // Cached layout skips repeated getComputedStyle / querySelectorAll on scroll frames.
  let computedCalls = 0
  const countingWin = {
    ...win,
    getComputedStyle(el) {
      computedCalls += 1
      return win.getComputedStyle(el)
    },
  }
  const cache = createLayoutCache()
  layoutOverlay(anchors, new Set(), doc.body, false, countingWin, cache)
  const firstPassCalls = computedCalls
  assert.ok(firstPassCalls > 0)
  layoutOverlay(anchors, new Set(), doc.body, false, countingWin, cache)
  assert.equal(computedCalls, firstPassCalls, 'scroll relayout with layoutCache must not re-run getComputedStyle')

  // Highlight stylesheet includes cursor: pointer hover rule, dark-mode boost, composer chip styling, and fast updateActive.
  const store = new Map()
  class FakeHighlight extends Set { constructor(...ranges) { super(ranges); this.priority = 0 } }
  const reg = createHighlightRegistry({ CSS: { highlights: store }, Highlight: FakeHighlight }, doc)
  const rNormal = { id: 'r-normal' }
  const rActive = { id: 'r-active' }
  reg.update('hover-css-check', [rNormal], [])
  const normalObjBefore = store.get(HIGHLIGHT_NAME)
  reg.updateActive('hover-css-check', [rActive])
  assert.equal(store.get(HIGHLIGHT_NAME), normalObjBefore, 'updateActive must not rebuild normal Highlight object')
  assert.equal(store.get(ACTIVE_HIGHLIGHT_NAME).size, 1)
  const cssText = doc.querySelector('style[data-eduwork-annotation-highlights]')?.textContent ?? ''
  assert.match(cssText, /data-eduwork-highlight-hover="true"[\s\S]*cursor:\s*pointer/)
  assert.match(cssText, /body\[data-ds-dark-theme\][\s\S]*--eduwork-hl-bg/)
  assert.match(cssText, /\[data-composer-chip="eduwork-annotation"\]/)
  assert.match(cssText, /text-underline-offset:\s*2px/)
  reg.clear('hover-css-check')

  // Numbered composer chip labels correlate with pending badge numbers while preserving unnumbered default.
  assert.equal(reference('context.before', 'note', t, undefined, undefined, 1).label, '① “context.before” · 批注')
  assert.equal(reference('computeHighlightBounds', '', t, undefined, undefined, 2).label, '② “computeHighlight…”')
})

test('built client bundle eliminates setInterval polling in useFloating', async () => {
  const built = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(!built.includes('setInterval('), 'built annotation client must not use setInterval polling')
})

test('classifyDomMutations and isAnchorLive distinguish watched row unmount/remount/recycle from unrelated scroll churn', () => {
  const doc = createFakeDocument()
  const list = makeElement('div', {})
  const watchedRow = makeElement('div', { 'data-chat-node-key': 'row-1' }, [makeElement('p', {}, ['Annotated sentence.'])])
  const wrappedRow = makeElement('div', {}, [makeElement('div', { 'data-chat-node-key': 'row-1' }, [makeElement('p', {}, ['Annotated sentence.'])])])
  const otherRow = makeElement('div', { 'data-chat-node-key': 'row-99' }, [makeElement('p', {}, ['Other row.'])])
  const ownLayer = makeElement('div', { 'data-eduwork-annotation-ui': '' }, [])
  list.appendChild(watchedRow)
  doc.body.appendChild(list)

  const watched = new Set(['row-1'])
  assert.equal(classifyDomMutations([{ type: 'childList', target: list, addedNodes: [], removedNodes: [watchedRow] }], watched), 'resolve')
  assert.equal(classifyDomMutations([{ type: 'childList', target: list, addedNodes: [watchedRow], removedNodes: [] }], watched), 'resolve')
  assert.equal(classifyDomMutations([{ type: 'childList', target: list, addedNodes: [wrappedRow], removedNodes: [] }], watched), 'resolve')
  assert.equal(classifyDomMutations([{ type: 'childList', target: list, addedNodes: [otherRow], removedNodes: [] }], watched), 'relayout')
  assert.equal(classifyDomMutations([{ type: 'childList', target: doc.body, addedNodes: [ownLayer], removedNodes: [] }], watched), 'ignore')
  assert.equal(classifyDomMutations([{ type: 'attributes', target: otherRow, attributeName: 'data-chat-node-key', oldValue: 'row-1' }], watched), 'resolve')
  assert.equal(classifyDomMutations([{ type: 'attributes', target: watchedRow, attributeName: 'data-chat-node-key', oldValue: 'row-99' }], watched), 'resolve')
  assert.equal(classifyDomMutations([{ type: 'attributes', target: otherRow, attributeName: 'data-chat-node-key', oldValue: 'row-98' }], watched), 'ignore')

  // Collapsed Range or detached startContainer/endContainer is NOT live.
  const anchored = anchorQuote(watchedRow, { quote: 'Annotated' })
  assert.equal(isAnchorLive({ row: watchedRow, range: anchored.range }), true)
  assert.equal(isAnchorLive({ row: watchedRow, range: { startContainer: list } }), false)
  assert.equal(isAnchorLive({ row: watchedRow, range: { startContainer: anchored.range.startContainer, endContainer: list } }), false)
  assert.equal(isAnchorLive({ row: watchedRow, range: { startContainer: anchored.range.startContainer, endContainer: anchored.range.endContainer, collapsed: true } }), false)
  watchedRow.remove()
  assert.equal(isAnchorLive({ row: watchedRow, range: anchored.range }), false)
})

test('re-anchors single resolved pending annotation when its virtual-list row unmounts and remounts without chat/draft changes', async () => {
  const doc = createFakeDocument()
  const session = makeElement('div', { 'data-conversation-session': 's-virt' }, [], { left: 0, top: 0, right: 900, bottom: 700, width: 900, height: 700 })
  const scroller = makeElement('div', {}, [], { left: 0, top: 40, right: 900, bottom: 640, width: 900, height: 600 })
  scroller._style = { overflowY: 'auto', overflowX: 'visible' }
  const list = makeElement('div', {}, [])
  const markerEl = makeElement('span', { 'data-eduwork-annotation-marker': '' }, [])
  scroller.appendChild(list)
  session.appendChild(scroller)
  session.appendChild(markerEl)
  doc.body.appendChild(session)

  const makeRow = (key, text) => {
    const textNode = makeText(text)
    const p = makeElement('p', {}, [textNode])
    return makeElement('div', { 'data-chat-node-key': key }, [p], { left: 24, top: 80, right: 760, bottom: 130, width: 736, height: 50 })
  }
  const origCreateRange = doc.createRange.bind(doc)
  doc.createRange = () => {
    const r = origCreateRange()
    r._rects = [{ left: 80, top: 90, right: 240, bottom: 110, width: 160, height: 20 }]
    return r
  }
  let treeWalkerCalls = 0
  const origWalk = doc.createTreeWalker.bind(doc)
  doc.createTreeWalker = (...args) => { treeWalkerCalls += 1; return origWalk(...args) }

  const scrollListeners = []
  doc.addEventListener = (name, fn) => { if (name === 'scroll') scrollListeners.push(fn) }
  doc.removeEventListener = () => {}
  doc.getSelection = () => ({ isCollapsed: true })

  const highlightStore = new Map()
  let normalSetCalls = 0
  const cssHighlights = {
    set(name, value) {
      if (name === HIGHLIGHT_NAME) normalSetCalls += 1
      highlightStore.set(name, value)
    },
    get: name => highlightStore.get(name),
    has: name => highlightStore.has(name),
    delete: name => highlightStore.delete(name),
  }
  class FakeHighlight extends Set { constructor(...ranges) { super(ranges); this.priority = 0 } }
  let observerCallback = null
  let observerOptions = null
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb }
    observe(_target, opts) { observerOptions = opts }
    disconnect() {}
  }

  let factory
  const win = {
    __ModuleLoader__: { load: entry => { factory = entry.factory } },
    innerWidth: 960,
    innerHeight: 720,
    CSS: { highlights: cssHighlights },
    Highlight: FakeHighlight,
    getComputedStyle: el => el === doc.documentElement ? { getPropertyValue: () => '' } : (el._style ?? { overflowY: 'visible', overflowX: 'visible' }),
    addEventListener() {},
    removeEventListener() {},
  }
  const pendingRafs = new Map()
  let nextRafId = 1
  const flushRafs = () => {
    for (const [id, fn] of Array.from(pendingRafs.entries())) {
      pendingRafs.delete(id)
      fn()
    }
  }
  const pendingTimers = new Map()
  let nextTimerId = 1
  const flushTimers = () => {
    for (const [id, fn] of Array.from(pendingTimers.entries())) {
      pendingTimers.delete(id)
      fn()
    }
  }
  let fakeNow = 1000

  vm.runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: win,
    document: doc,
    Date: { now: () => fakeNow },
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame: fn => { const id = nextRafId++; pendingRafs.set(id, fn); return id },
    cancelAnimationFrame: id => { pendingRafs.delete(id) },
    setTimeout: fn => { const id = nextTimerId++; pendingTimers.set(id, fn); return id },
    clearTimeout: id => { pendingTimers.delete(id) },
  })

  let latestOverlay = { badges: [], fallbackRects: [] }
  const refs = []
  const effects = []
  const MockReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useRef: initial => { const r = { current: initial }; refs.push(r); return r },
    useState: initial => [initial, update => {
      const next = typeof update === 'function' ? update(latestOverlay) : update
      if (next && typeof next === 'object' && Array.isArray(next.badges)) latestOverlay = next
    }],
    useEffect: fn => { effects.push(fn) },
    useLayoutEffect() {},
    useSyncExternalStore: (_s, snap) => snap?.(),
  }
  const plugin = factory(name => ({
    react: { default: MockReact, ...MockReact },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { useDismissOnOutsidePointer() {} },
  })[name])

  let overlayComp = null
  const scope = {
    uiConversation: { userText: { register: () => () => {} } },
    effect: fn => fn(),
    inputTriggers: { registerSource() {} },
    slots: { inject: (_n, fn) => fn(), register: (spec, comp) => { if (spec.name === 'conversation.input.overlay') overlayComp = comp } },
  }
  plugin.apply({ provide() {}, effect: fn => fn(), locale: { register: () => () => {}, bind: () => t }, inject: (_d, fn) => fn(scope) })

  const origin = { sessionId: 's-virt', messageId: 'm-1' }
  const pending = { ...reference('target phrase', 'note', t, origin, { before: 'Prefix ', after: ' suffix.' }, 1), occurrenceId: 1 }
  const chat = {
    nodes: new Map([
      ['row-1', { kind: 'assistant-step', data: { status: 'settled', turn: 1, finalNode: { messageId: 'm-1' } } }],
      ['tail-1', { kind: 'turn-tail', data: { closing: { finalNode: { messageId: 'm-1' } } } }],
    ]),
    locations: { getTurn: () => ['row-1', 'tail-1'] },
  }

  const initialRow = makeRow('row-1', 'Prefix target phrase suffix.')
  list.appendChild(initialRow)

  const overlayTree = overlayComp({
    sessionId: 's-virt',
    previews: { subscribe() {}, get: () => undefined },
    selectionActions: { subscribe() {}, getSnapshot: () => [] },
    editors: new Map(),
    navigators: new Map(),
    t,
    useInput: sel => sel({ occurrences: [pending] }),
    useConversation: sel => sel({ views: new Map([['chat', chat]]) }),
  })
  const highlightsNode = overlayTree.children[3]
  highlightsNode.props.marker.current = markerEl
  effects.length = 0
  highlightsNode.type(highlightsNode.props)
  for (const eff of effects) eff()

  // 1. Initial single pending annotation is resolved and highlighted (unresolvedCount === 0).
  assert.equal(observerOptions?.attributes, true)
  assert.deepEqual([...(observerOptions?.attributeFilter ?? [])], ['data-chat-node-key'])
  assert.equal(highlightStore.get(HIGHLIGHT_NAME)?.size, 1)
  assert.equal(latestOverlay.badges.length, 1)
  assert.equal(latestOverlay.badges[0].item.number, 1)
  assert.equal(treeWalkerCalls, 1)
  assert.equal(normalSetCalls, 1)

  // 2. Ordinary scroll and unrelated virtual-list rows must NOT run TreeWalker or CSS.highlights.set.
  for (const fn of scrollListeners) fn()
  const otherRow = makeRow('row-99', 'Unrelated reply')
  list.appendChild(otherRow)
  observerCallback([{ type: 'childList', target: list, addedNodes: [otherRow], removedNodes: [] }])
  flushRafs()
  flushTimers()
  assert.equal(treeWalkerCalls, 1, 'scroll + unrelated rows must keep TreeWalker count unchanged')
  assert.equal(normalSetCalls, 1, 'scroll + unrelated rows must not rewrite normal Highlight')

  // 3. Virtual list unmounts the only annotated row -> stale highlight & badge clear cleanly,
  //    while the highlight stylesheet stays mounted so live composer chips keep their styling.
  fakeNow += 200
  initialRow.remove()
  observerCallback([{ type: 'childList', target: list, addedNodes: [], removedNodes: [initialRow] }])
  assert.equal(pendingRafs.size, 1, 'after throttle window, unmount resolves on leading rAF')
  flushRafs()
  assert.equal(highlightStore.has(HIGHLIGHT_NAME), false, 'unmounted annotated row must clear stale Highlight')
  assert.equal(latestOverlay.badges.length, 0, 'unmounted annotated row must clear inline badge')
  assert.equal(doc.querySelectorAll('style[data-eduwork-annotation-highlights]').length, 1, 'composer chip stylesheet stays mounted while session has pending annotations')

  // 4. Virtual list remounts a brand-new row shortly after (<120ms trailing timer branch, chat/draft untouched).
  fakeNow += 30
  const remountedRow = makeRow('row-1', 'Prefix target phrase suffix.')
  list.appendChild(remountedRow)
  observerCallback([{ type: 'childList', target: list, addedNodes: [remountedRow], removedNodes: [] }])
  assert.equal(pendingTimers.size, 1, 'rapid remount inside throttle window uses trailing timer')
  flushTimers()
  const restored = Array.from(highlightStore.get(HIGHLIGHT_NAME) ?? [])
  assert.equal(restored.length, 1, 'remounted row must restore Highlight range')
  assert.equal(remountedRow.contains(restored[0].startContainer), true, 'restored Range must anchor to the new DOM row')
  assert.equal(restored[0].toString(), 'target phrase')
  assert.equal(latestOverlay.badges.length, 1, 'remounted row must restore inline badge ①')
  assert.equal(latestOverlay.badges[0].item.number, 1)

  // 5. jumpTo immediately after a fresh remount re-resolves once (no double TreeWalker) and binds to live row.
  remountedRow.remove()
  const thirdRow = makeRow('row-1', 'Prefix target phrase suffix.')
  list.appendChild(thirdRow)
  const walkersBeforeJump = treeWalkerCalls
  assert.equal(overlayTree.children[3].props.navigators.get('s-virt').jumpTo({
    quote: 'target phrase',
    origin,
    context: { before: 'Prefix ', after: ' suffix.' },
    pulseOnly: true,
  }), true)
  assert.equal(treeWalkerCalls - walkersBeforeJump, 1, 'jumpTo after remount must walk row only once')
  const afterJump = Array.from(highlightStore.get(HIGHLIGHT_NAME) ?? [])
  assert.equal(afterJump.length, 1)
  assert.equal(thirdRow.contains(afterJump[0].startContainer), true)
})
