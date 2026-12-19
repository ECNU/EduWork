import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import * as React from 'react'

const h = React.createElement

async function loadClient(primitives) {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registration
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { registration = value } } } })
  // Inject only the fixture hooks through the bundle's public module
  // boundary. Keep React's real element helpers and its global state intact.
  return hooks => registration.factory(name => {
    if (name === 'react') return { ...React, ...hooks }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected module request: ${name}`)
  })
}

function collectElements(node, predicate, out = []) {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out)
    return out
  }
  if (React.isValidElement(node)) {
    if (predicate(node)) out.push(node)
    if (node.props?.footer) collectElements(node.props.footer, predicate, out)
    if (node.props?.icon) collectElements(node.props.icon, predicate, out)
    if (node.props?.children) collectElements(node.props.children, predicate, out)
  }
  return out
}

function expandLocalComponents(node, primitives) {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map(item => expandLocalComponents(item, primitives))
  if (!React.isValidElement(node)) return node
  if (typeof node.type === 'function' && !Object.values(primitives).includes(node.type)) {
    return expandLocalComponents(node.type(node.props), primitives)
  }
  const nextProps = { ...node.props }
  if (nextProps.children !== undefined) nextProps.children = expandLocalComponents(nextProps.children, primitives)
  if (nextProps.footer !== undefined) nextProps.footer = expandLocalComponents(nextProps.footer, primitives)
  if (nextProps.icon !== undefined) nextProps.icon = expandLocalComponents(nextProps.icon, primitives)
  return React.cloneElement(node, nextProps)
}

function renderWithState(createClient, states, primitives) {
  let stateIndex = 0
  const { MemorySection } = createClient({
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    useState: initial => [states[stateIndex++] ?? initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
  })
  const settingsSnapshot = {
    status: 'ready',
    writable: true,
    value: { enabled: true, search_prior_chats: true, disable_on_external_context: true },
  }
  const service = {
    settings: { subscribe: () => () => {}, getSnapshot: () => settingsSnapshot, set: async () => {} },
    stats: async () => states[0],
    listRecords: async () => states[6],
  }
  const labels = new Proxy({}, { get: (_, key) => String(key) })
  return expandLocalComponents(MemorySection({ t: key => labels[key], service }), primitives)
}

// useState order in MemorySection:
// 0: stats, 1: busy, 2: message, 3: error, 4: deleteArmed, 5: managing,
// 6: records, 7: loadingRecords, 8: query, 9: page, 10: editingId, 11: draft,
// 12: forgetArmed, 13: undoToken
test('MemorySection delegates switches, buttons, search input, tags and modal to @deepseek-ai/dsh-client-ui-primitives', async () => {
  const Switch = props => h('mock-switch', props)
  const Button = props => h('mock-button', props)
  const Input = props => h('mock-input', props)
  const Modal = props => h('mock-modal', props)
  const Tag = props => h('mock-tag', props)
  const IconCloseOutlineRegular = props => h('mock-close-icon', props)
  const IconSearchOutlineRegular = props => h('mock-search-icon', props)
  const primitives = { Button, IconCloseOutlineRegular, IconSearchOutlineRegular, Input, Modal, Switch, Tag }
  const createClient = await loadClient(primitives)

  const records = {
    total: 2,
    offset: 0,
    limit: 10,
    items: [
      {
        id: 'mem-1',
        kind: 'preference',
        scope: 'project',
        content: 'Prefer concise answers',
        userEditedAt: '2026-12-01T00:00:00Z',
        userPinnedAt: '2026-12-01T00:00:00Z',
        previousContent: 'Old answer',
        sources: [{ kind: 'manual', label: 'synthetic' }],
      },
      {
        id: 'mem-2',
        kind: 'fact',
        scope: 'user',
        content: 'Uses macOS',
        sources: [],
      },
    ],
  }
  const expanded = renderWithState(createClient, [
    { total: 2, suppressed: 0 }, '', '', '', false, true, records, false, 'concise', 0, '', '', '', '',
  ], primitives)

  const switches = collectElements(expanded, el => el.type === Switch)
  assert.equal(switches.length, 3, 'three settings toggles must render via shared Switch')
  assert.deepEqual(switches.map(el => el.props.checked), [true, true, false])

  // Single-page results hide redundant pagination footer and show compact count in toolbar.
  const modals = collectElements(expanded, el => el.type === Modal)
  assert.equal(modals.length, 1, 'memory manager must render via shared Modal')
  assert.equal(modals[0].props.open, true)
  assert.equal(modals[0].props.title, 'manageTitle')
  assert.equal(modals[0].props.closeLabel, 'closeManager')
  assert.equal(modals[0].props.description, 'manageHint')
  assert.equal(typeof modals[0].props.onClose, 'function')
  assert.equal(modals[0].props.footer, undefined, 'single-page results should hide redundant pagination footer')
  const toolbarCount = collectElements(expanded, el => el.props?.className === 'dsh-memory-toolbar-count')
  assert.equal(toolbarCount.length, 1, 'compact count must appear in toolbar when pages <= 1')

  // Multi-page results render pagination controls in Modal footer.
  const multiPage = renderWithState(createClient, [
    { total: 25, suppressed: 0 }, '', '', '', false, true, { ...records, total: 25 }, false, '', 0, '', '', '', '',
  ], primitives)
  const multiModals = collectElements(multiPage, el => el.type === Modal)
  assert.ok(multiModals[0].props.footer, 'multi-page pagination controls must live in Modal footer')

  const inputs = collectElements(expanded, el => el.type === Input)
  assert.equal(inputs.length, 1, 'memory search box must render via shared Input')
  assert.equal(inputs[0].props.type, 'search')
  assert.equal(inputs[0].props['data-modal-autofocus'], '')
  assert.equal(inputs[0].props.icon.type, IconSearchOutlineRegular)

  // Non-empty query exposes themed clear button using IconCloseOutlineRegular.
  const clearButtons = collectElements(expanded, el => el.type === Button && el.props.className === 'dsh-memory-search-clear')
  assert.equal(clearButtons.length, 1)
  assert.equal(clearButtons[0].props['aria-label'], 'clearSearch')

  // Kind and project scope tags use localized i18n keys instead of raw English enums.
  const tags = collectElements(expanded, el => el.type === Tag)
  assert.deepEqual(
    tags.map(el => [el.props.tone, el.props.children]),
    [['neutral', 'kindPreference'], ['quiet', 'scopeProject'], ['info', 'corrected'], ['info', 'retained'], ['neutral', 'kindFact']],
  )

  const buttons = collectElements(expanded, el => el.type === Button)
  assert.ok(buttons.length >= 10, 'section, card and search actions must render via shared Button')
  assert.equal(collectElements(expanded, el => el.type === 'button').length, 0, 'no hand-rolled <button> controls should remain in MemorySection')
  assert.equal(collectElements(expanded, el => el.props?.role === 'dialog').length, 0, 'no hand-rolled role="dialog" container should remain in MemorySection')

  // Row actions stay visually calm at rest (ghost) and escalate to outline danger only when armed.
  const rowEdit = buttons.find(el => el.props.children === 'edit')
  const rowRemove = buttons.find(el => el.props.children === 'remove')
  const rowForget = buttons.find(el => el.props.children === 'forgetOne')
  assert.equal(rowEdit?.props.variant, 'ghost')
  assert.equal(rowEdit?.props.className, 'dsh-memory-row-btn')
  assert.equal(rowRemove?.props.variant, 'ghost')
  assert.equal(rowRemove?.props.className, 'dsh-memory-row-danger-btn')
  assert.equal(rowForget?.props.variant, 'ghost')
  assert.equal(rowForget?.props.className, 'dsh-memory-row-danger-btn')

  const armedTree = renderWithState(createClient, [
    { total: 2, suppressed: 0 }, '', '', '', false, true, records, false, '', 0, '', '', 'mem-1', '',
  ], primitives)
  const armedForget = collectElements(armedTree, el => el.type === Button && el.props.children === 'confirmForget')
  assert.equal(armedForget.length, 1)
  assert.equal(armedForget[0].props.variant, 'outline')
  assert.equal(armedForget[0].props.className, 'dsh-memory-danger-btn')

  // Loading state prevents flashing "empty" copy before first listRecords response arrives.
  const loadingTree = renderWithState(createClient, [
    { total: 2, suppressed: 0 }, '', '', '', false, true, { total: 0, offset: 0, limit: 10, items: [] }, true, '', 0, '', '', '', '',
  ], primitives)
  const loadingStatus = collectElements(loadingTree, el => el.type === 'p' && el.props.children === 'loadingRecords')
  assert.equal(loadingStatus.length, 1)
  assert.equal(collectElements(loadingTree, el => el.type === 'p' && el.props.children === 'empty').length, 0)

  // Verify built CSS hygiene: native search cancel hidden, semantic :has() selectors (no :last-child), no royal-blue fallback.
  const builtClient = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(builtClient, /min-height:\s*220px/)
  assert.match(builtClient, /max-height:\s*min\(68vh,\s*560px\)/)
  assert.match(builtClient, /-webkit-search-cancel-button/)
  assert.match(builtClient, /:has\(\.dsh-memory-manager-footer\)/)
  assert.match(builtClient, /:has\(\.dsh-memory-manager-body\)/)
  assert.doesNotMatch(builtClient, /:last-child/)
  assert.doesNotMatch(builtClient, /#4d6bfe/i)

  // Editing mode renders primary Save button, outline Cancel button, and autoFocus themed textarea.
  const editingTree = renderWithState(createClient, [
    { total: 2, suppressed: 0 }, '', '', '', false, true, records, false, '', 0, 'mem-1', 'Updated preference', '', '',
  ], primitives)
  const saveButtons = collectElements(editingTree, el => el.type === Button && el.props.variant === 'primary' && el.props.children === 'save')
  assert.equal(saveButtons.length, 1)
  const textareas = collectElements(editingTree, el => el.type === 'textarea')
  assert.equal(textareas.length, 1)
  assert.equal(textareas[0].props.className, 'dsh-memory-textarea')
  assert.equal(textareas[0].props.autoFocus, true)
})
