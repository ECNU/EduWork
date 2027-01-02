import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

const loadSource = file => stripTypeScriptTypes(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'))
  .replace(/^import .*\n/gm, '').replace(/^export /gm, '')
const source = `const SameVersionMigration = (() => { ${loadSource('portable-migration-upgrade.ts')}; return SameVersionMigration })()\n${loadSource('updates.ts')}`
const loadComponent = new Function('React', 'useEffect', 'useSyncExternalStore', 'createPortal', 'window', 'document',
  `${source}\nreturn { createUpdateController, UpdatePanel, UpdateFooter }`)

const loadUpdates = (React, useEffect = () => {}, ...args) => loadComponent({
  useRef: current => ({ current }), useState: initial => [initial, () => {}],
  useId: () => 'test-preview-confirm', useLayoutEffect: () => {}, ...React,
}, useEffect, ...args)

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = find(child, predicate)
    if (found) return found
  }
}

const unsupportedMessage = '当前安装包未配置软件更新'
for (const [canToggle, userEnabled, contentEnabled, description] of [
  [false, true, true, unsupportedMessage],
  [false, false, true, unsupportedMessage],
  [true, true, true, '启动时在后台检查，发现新版本后提示。'],
  [true, false, true, '软件更新已关闭，内容更新不受影响。'],
  [true, false, false, '软件更新已关闭。'],
]) {
  test(`software update description with canToggle=${canToggle}, userEnabled=${userEnabled}, contentEnabled=${contentEnabled}`, () => {
    const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
    const { UpdatePanel } = loadUpdates(React, undefined, (_, snapshot) => snapshot())
    const enabled = canToggle && userEnabled
    const status = {
      shell: 'electron',
      message: canToggle ? undefined : unsupportedMessage,
      update: { enabled, canToggle, userEnabled, state: enabled ? 'idle' : 'disabled' },
      contentUpdate: { enabled: contentEnabled },
    }
    const panel = UpdatePanel({ controller: { getSnapshot: () => ({ status }) } })
    assert.ok(find(panel, node => node.children?.includes(description)))
    assert.equal(find(panel, node => node.props?.migration), undefined)
    if (!canToggle) {
      const misleading = /^(启动时在后台检查|软件更新已关闭)/
      assert.equal(find(panel, node => node.children?.some(child => typeof child === 'string' && misleading.test(child))), undefined)
    }
  })
}

const render = { createElement: (type, props, ...children) => typeof type === 'function'
  ? type({ ...props, children }) : { type, props, children } }
const updateButton = (panel, label) => find(panel, node => node.type === 'button' && node.children.includes(label))

for (const action of ['install-update', 'install-portable-migration', 'restart-content-update']) {
  test(`${action}: confirmed shutdown retires outstanding reads and stops polling even if the action returns ready`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let notify, reads = 0
    const window = Object.assign(new EventTarget(), { eduworkDesktop: {
      onHostStopping(listener) { notify = listener; return () => { notify = undefined } },
    } })
    const { createUpdateController, UpdatePanel } = loadUpdates(render, undefined, (_, get) => get(), undefined, window)
    const ready = { shell: 'electron', update: { state: 'ready', enabled: true, latestVersion: '1.2.3' } }
    const pending = Promise.withResolvers()
    const controller = createUpdateController(async name => {
      if (name === 'status') return ++reads === 1 ? ready : pending.promise
      assert.equal(name, action)
      notify?.(action === 'restart-content-update' ? 'restart' : 'install')
      return ready
    })
    t.after(() => controller.dispose())
    await nextTurn()
    t.mock.timers.tick(2500)
    await nextTurn()
    await controller.run(action)
    t.mock.timers.tick(10000)
    await nextTurn()
    pending.reject(Error('transport failure for /api/workbench/desktop: HTTP 503'))
    await nextTurn()
    t.mock.timers.tick(2500)
    await nextTurn()
    const panel = UpdatePanel({ controller })
    assert.equal(find(panel, node => node.props?.role === 'alert'), undefined)
    assert.equal(updateButton(panel, '立即重启更新'), undefined)
    assert.ok(find(panel, node => node.props?.role === 'status' && /正在退出/.test(node.children[0])))
    assert.equal(reads, 2)
    notify(null)
    await nextTurn()
    assert.equal(reads, 3, 'an aborted stop must refresh immediately')
    controller.dispose()
    assert.equal(notify, undefined)
  })
}

test('restart requests are single-flight and cancelling keeps the ready update usable', async t => {
  const { createUpdateController, UpdatePanel } = loadUpdates(render, undefined, (_, get) => get(), undefined, new EventTarget())
  const ready = { shell: 'electron', update: { state: 'ready', enabled: true } }
  const confirmation = Promise.withResolvers()
  let installs = 0
  const controller = createUpdateController(async action => {
    if (action === 'install-update') { installs++; await confirmation.promise }
    return ready
  })
  t.after(() => controller.dispose())
  await nextTurn()
  const click = updateButton(UpdatePanel({ controller }), '立即重启更新').props.onClick
  const both = Promise.all([click(), click()])
  confirmation.resolve()
  await both
  assert.equal(installs, 1)
  assert.ok(updateButton(UpdatePanel({ controller }), '立即重启更新'))
})

test('a timed-out workbench action keeps a localized retry message', async t => {
  const { createUpdateController } = loadUpdates(render, undefined, (_, get) => get(), undefined, new EventTarget())
  const controller = createUpdateController(async action => {
    if (action !== 'status') throw Error('The operation was aborted due to timeout')
    return { shell: 'electron', update: { state: 'ready', enabled: true } }
  })
  t.after(() => controller.dispose())
  await nextTurn()
  await controller.run('schedule-update')
  assert.match(controller.getSnapshot().error, /^.*超时.*重试。$/)
})

test('content restart keeps the button disabled while native confirmation is in progress', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const status = { shell: 'electron', update: { enabled: true, state: 'up_to_date' },
    contentUpdate: { enabled: true, configuration: true, state: 'ready', restarting: true } }
  const panel = UpdatePanel({ controller: { getSnapshot: () => ({ status }), run() {} } })
  const btn = updateButton(panel, '正在准备重启…')
  assert.ok(btn && btn.props.disabled === true)
  assert.equal(updateButton(panel, '重启使内容生效'), undefined)
})

test('a real service outage remains retryable without exposing transport details', async t => {
  const { createUpdateController, UpdatePanel } = loadUpdates(render, undefined, (_, get) => get(), undefined, new EventTarget())
  const controller = createUpdateController(async () => { throw Error('transport failure for /api/workbench/desktop: HTTP 503') })
  t.after(() => controller.dispose())
  await nextTurn()
  const panel = UpdatePanel({ controller })
  assert.ok(updateButton(panel, '重试读取状态'))
  assert.deepEqual(find(panel, node => node.props?.role === 'alert').children, ['暂时无法读取更新状态，请重试。'])
})

test('DataImportPanel does not keep polling every 800 ms while idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dataImportSource = loadSource('data-import.ts')
  const effects = []
  let stateSlot = 0, jobState = { id: '', state: 'idle' }
  const ReactMock = {
    ...render,
    useEffect: fn => { effects.push(fn) },
    useState: initial => [stateSlot++ === 0 ? jobState : initial, next => { if (typeof next === 'object') jobState = next }],
  }
  const DataImportPanel = new Function('React', 'useEffect', 'useState', `${dataImportSource}\nreturn DataImportPanel`)(
    ReactMock, ReactMock.useEffect, ReactMock.useState,
  )
  let statusCalls = 0
  DataImportPanel({ service: { status: async () => { statusCalls++; return jobState } } })
  const cleanups = effects.map(fn => fn()).filter(Boolean)
  t.after(() => cleanups.forEach(fn => fn()))
  await nextTurn()
  t.mock.timers.tick(5000)
  await nextTurn()
  assert.equal(statusCalls, 1, 'idle import panel must read once instead of polling continuously')
})

test('Linux in-app downloads require a click and describe only the subscribed channel', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const update = { enabled:true, canToggle:true, appImage:true, policy:'development', state:'available', latestVersion:'0.6.0-dev.20261224.1' }
  const actions = []
  const controller = {getSnapshot: () => ({ status: { shell:'electron', update } }), run: action => actions.push(action)}
  for (const settings of [true, false]) {
    const panel = UpdatePanel({controller, settings})
    assert.equal(panel.props['data-appimage-updates'], true)
    assert.ok(find(panel, node => node.children?.includes('仅检查开发预览版，切换渠道不会降级。')))
    assert.equal(updateButton(panel, '前往 GitHub 下载'), undefined)
    updateButton(panel, '下载更新').props.onClick()
  }
  assert.deepEqual(actions, ['download-update','download-update'])
})

test('Linux About and the update dialog open the release page without promising installation', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const update = { enabled: true, canToggle: true, manualDownload: true, policy:'development', state:'available', latestVersion:'0.6.0-dev.20261224.1' }
  const status = {shell:'electron', update}
  const actions = []
  const controller = {getSnapshot: () => ({status}), run: action => actions.push(action)}
  for (const settings of [true, false]) {
    const panel = UpdatePanel({controller, settings})
    assert.ok(find(panel, node => node.children?.some(child => typeof child === 'string' && child.includes('AppImage'))))
    assert.ok(find(panel, node => node.children?.includes('仅检查开发预览版，切换渠道不会降级。')))
    assert.equal(updateButton(panel, '下载更新'), undefined)
    updateButton(panel, '前往 GitHub 下载').props.onClick()
  }
  assert.deepEqual(actions, ['download-update','download-update'])
})

for (const result of ['saved', 'checked', 'rejected', 'unchanged']) {
  test(`About only checks a preview channel acknowledged by the Host (${result})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    let confirming = false
    const ui = { ...render, useState: () => [confirming, next => { confirming = next }] }
    const { createUpdateController, UpdatePanel } = loadUpdates(ui, undefined, (_, snapshot) => snapshot(),
      node => node, new EventTarget(), { body: {} })
    const actions = []
    let policy = 'stable'
    const controller = createUpdateController(async action => {
      if (action !== 'status') actions.push(action)
      if (action === 'use-development-updates') {
        if (result === 'rejected') throw new Error('渠道设置未保存')
        if (result === 'saved' || result === 'checked') policy = 'development'
        if (result === 'checked') return { shell: 'electron', update: { enabled: true, state: 'idle', policy, channelChecked: true } }
      }
      return { shell: 'electron', update: { enabled: true, state: 'idle', policy } }
    })
    t.after(() => controller.dispose())
    await nextTurn()
    const panel = () => UpdatePanel({ controller, settings: true })
    const preview = () => updateButton(panel(), '开发预览版')
    preview().props.onClick()
    assert.equal(preview().props['aria-checked'], false)
    assert.deepEqual(actions, [])
    const dialog = find(panel(), node => node.props?.role === 'alertdialog')
    assert.ok(dialog)
    updateButton(dialog, '切换到开发预览版').props.onClick()
    await nextTurn()
    t.mock.timers.tick(450)
    await nextTurn()
    assert.deepEqual(actions, result === 'saved'
      ? ['use-development-updates', 'check-updates'] : ['use-development-updates'])
    assert.equal(preview().props['aria-checked'], result === 'saved' || result === 'checked')
    if (result === 'rejected') assert.match(controller.getSnapshot().error, /渠道设置未保存/)
  })
}

test('same-version migration is only actionable from Settings and never adds a footer prompt', () => {
  const { UpdatePanel, UpdateFooter } = loadUpdates(render, () => {}, (_, snapshot) => snapshot())
  const actions = []
  const label = '下载安装器'
  const status = { shell: 'electron', update: { enabled: true, state: 'up_to_date' },
    portableMigration: { mode: 'same-version', version: '0.4.15', state: 'available' } }
  const controller = { getSnapshot: () => ({ status }), run: action => actions.push(action) }
  assert.equal(updateButton(UpdatePanel({ controller }), label), undefined)
  const settings = () => UpdatePanel({ controller, settings: true })
  updateButton(settings(), label).props.onClick()
  status.portableMigration.state = 'ready'
  assert.equal(updateButton(settings(), '立即重启更新'), undefined)
  updateButton(settings(), '重启并切换').props.onClick()
  assert.deepEqual(actions, ['download-portable-migration', 'install-portable-migration'])
  assert.equal(find(UpdateFooter({ controller }), node => node.props?.['data-chatecnu-update-prompt']), undefined)
})

test('an active same-version migration remains visible and cancellable outside Settings', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const actions = []
  const status = { shell: 'electron', update: { enabled: true, state: 'up_to_date' },
    portableMigration: { mode: 'same-version', version: '0.4.15', state: 'downloading', busy: true, cancellable: true,
      downloadedBytes: 512, totalBytes: 1024 } }
  const controller = { getSnapshot: () => ({ status }), run: action => actions.push(action) }
  const panel = UpdatePanel({ controller })
  assert.ok(find(panel, node => node.props?.['data-portable-migration']))
  assert.ok(find(panel, node => node.children?.includes('正在下载 0.4.15 标准安装器')))
  updateButton(panel, '取消下载').props.onClick()
  assert.deepEqual(actions, ['cancel-portable-migration'])
})

test('reopening an update panel preserves an actionable software or migration error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const window = new EventTarget()
  const { createUpdateController, UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot(),
    node => node, window, { body: {} })
  const actions = []
  const status = { shell: 'electron', update: { enabled: true, state: 'error', failedOperation: 'install',
      retryDownload: false, error: '安装失败', canToggle: true },
    portableMigration: { mode: 'same-version', version: '0.4.15', state: 'error', failedOperation: 'install',
      retryDownload: false, error: '迁移安装失败' } }
  const controller = createUpdateController(async action => {
    actions.push(action)
    return status
  })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  await nextTurn()
  assert.deepEqual(actions, ['status'])
  assert.ok(find(UpdatePanel({ controller, settings: true }), node => node.children?.includes('迁移安装失败')))
})

test('an installed update install preparation error keeps a retry-install action', async () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const actions = []
  const controller = {
    getSnapshot: () => ({
      status: { shell: 'electron', update: { enabled: true, state: 'error', latestVersion: '0.5.2',
        failedOperation: 'install', error: '正在运行的任务状态已变化，请重新确认后重试安装。' } },
      statusError: '', error: '', working: '', stopping: null,
    }),
    run: async action => { actions.push(action) },
  }
  const tree = UpdatePanel({ controller })
  const retry = find(tree, node => node.type === 'button' && node.children?.includes('重试安装'))
  assert.ok(retry, 'installed install preparation error must offer a retry-install action')
  await retry.props.onClick()
  assert.deepEqual(actions, ['install-update'])
})

test('reopening with a ready migration keeps the installer and does not start a new check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const window = new EventTarget()
  const { createUpdateController } = loadUpdates(render, undefined, (_, snapshot) => snapshot(), node => node, window, { body: {} })
  const actions = []
  const status = { shell: 'electron', update: { enabled: true, state: 'up_to_date' },
    portableMigration: { mode: 'same-version', version: '0.4.15', state: 'ready', busy: false } }
  const controller = createUpdateController(async action => { actions.push(action); return status })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  await nextTurn()
  assert.deepEqual(actions, ['status'])
  assert.equal(controller.getSnapshot().open, true)
})

test('only About shows non-actionable installer hints advertised by the native host', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const status = { shell: 'electron', update: { enabled: true, state: 'idle' } }
  const controller = { getSnapshot: () => ({ status }) }
  const settings = () => UpdatePanel({ controller, settings: true })
  const hint = panel => find(panel, node => node.props?.['data-portable-migration-hint'])
  assert.equal(hint(settings()), undefined)
  for (const [state, expected] of [['check', /检查更新/], ['restart', /重新打开/], ['offline', /网络连接/], ['unavailable', /暂无|暂时没有/]]) {
    status.portableMigrationHint = state
    assert.equal(hint(UpdatePanel({ controller })), undefined)
    assert.ok(find(hint(settings()), node => node.children?.some(child => expected.test(String(child)))))
    assert.equal(updateButton(settings(), '下载安装器'), undefined)
    assert.equal(updateButton(settings(), '重启并切换'), undefined)
  }
  status.portableMigrationHint = 'check'
  status.update.state = 'checking'
  assert.ok(find(hint(settings()), node => node.children?.includes('正在检查是否有同版本安装器…')))
  status.update.state = 'up_to_date'
  status.portableMigration = { mode: 'same-version', state: 'available' }
  assert.equal(hint(settings()), undefined)
  assert.ok(updateButton(settings(), '下载安装器'))
  status.shell = 'web'
  assert.equal(settings(), null)
})

test('upgrade reuses the main software panel and exposes only immediate restart when ready', () => {
  const { UpdatePanel } = loadUpdates(render, () => {}, (_, snapshot) => snapshot())
  const actions = []
  const update = { enabled: true, state: 'available', latestVersion: '0.4.15', canSchedule: false, migrationMode: 'upgrade' }
  const controller = { getSnapshot: () => ({ status: { update } }), run: action => actions.push(action) }
  const panel = () => UpdatePanel({ controller })
  assert.ok(find(panel(), node => node.children?.includes('此次更新会切换到标准安装版，保留原便携目录。若安装版已有数据，需要选择如何处理，数据不会自动合并。')))
  updateButton(panel(), '下载更新').props.onClick()
  update.state = 'ready'
  updateButton(panel(), '立即重启更新').props.onClick()
  assert.equal(updateButton(panel(), '稍后更新'), undefined)
  assert.deepEqual(actions, ['download-update', 'install-update'])
})

test('migration progress polls at 350 ms and cancel remains available during verification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const window = new EventTarget()
  const { createUpdateController, UpdatePanel } = loadUpdates(render, () => {}, (_, snapshot) => snapshot(), undefined, window)
  let update = { enabled: true, state: 'available', latestVersion: '0.4.15', migrationMode: 'upgrade' }
  const actions = []
  const controller = createUpdateController(async action => {
    actions.push(action)
    if (action === 'download-update') update = { ...update, state: 'downloading', totalBytes: 2048, downloadedBytes: 512, cancellable: true }
    if (action === 'cancel-portable-migration') update = { ...update, state: 'available', cancellable: false }
    return { update }
  })
  t.after(() => controller.dispose())
  await nextTurn()
  await controller.run('download-update')
  await nextTurn()
  const panel = () => UpdatePanel({ controller })
  assert.equal(find(panel(), node => node.props?.role === 'progressbar').props['aria-valuenow'], 25)
  update = { ...update, state: 'verifying' }
  const before = actions.length
  t.mock.timers.tick(349)
  await nextTurn()
  assert.equal(actions.length, before)
  t.mock.timers.tick(1)
  await nextTurn()
  assert.equal(controller.getSnapshot().status.update.state, 'verifying')
  controller.open()
  controller.close()
  assert.equal(controller.getSnapshot().open, false)
  await updateButton(panel(), '取消下载').props.onClick()
  assert.equal(actions.filter(action => action === 'cancel-portable-migration').length, 1)
  assert.equal(updateButton(panel(), '取消下载'), undefined)
})

test('a stale status response cannot overwrite a newer migration action snapshot', async t => {
  const { createUpdateController } = loadUpdates(render, undefined, undefined, undefined, new EventTarget())
  const first = Promise.withResolvers()
  const current = { update: { state: 'downloading', migrationMode: 'upgrade' } }
  let initial = true
  const controller = createUpdateController(action => {
    if (action === 'status' && initial) { initial = false; return first.promise }
    return Promise.resolve(current)
  })
  t.after(() => controller.dispose())
  await nextTurn()
  await controller.run('download-portable-migration')
  first.resolve({ update: { state: 'idle' } })
  await nextTurn()
  assert.equal(controller.getSnapshot().status, current)
})

for (const outcome of ['ready', 'error']) {
  test(`the installed verification panel stays busy until ${outcome}`, async t => {
    const timeouts = t.mock.timers
    timeouts.enable({ apis: ['setTimeout'] })
    const window = new EventTarget(), document = { body: {} }
    const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
    const { createUpdateController, UpdatePanel, UpdateFooter } = loadUpdates(React,
      effect => { const clear = effect(); if (clear) t.after(clear) }, (_, snapshot) => snapshot(), node => node, window, document)
    let state = 'verifying'
    const actions = []
    const controller = createUpdateController(async action => {
      actions.push(action)
      return { shell: 'electron', update: { state, enabled: true, canToggle: true, policy: 'stable', latestVersion: '1.1.0',
        downloadedBytes: 100, totalBytes: 100, ...(state === 'error' && { error: '校验失败' }) } }
    })
    t.after(() => controller.dispose())
    await nextTurn()
    controller.open()
    const panel = UpdatePanel({ controller })
    assert.ok(find(panel, node => node.children?.includes('正在校验安装包…')))
    const progress = find(panel, node => node.props?.['aria-label'] === '安装包校验进度')
    assert.ok(progress)
    assert.equal(progress.props['aria-valuenow'], undefined)
    assert.equal(find(panel, node => node.props?.type === 'checkbox').props.disabled, true)
    const channel = find(panel, node => node.props?.role === 'radio' && node.children.includes('开发预览版'))
    assert.equal(channel.props['aria-disabled'], true)
    await channel.props.onClick()
    assert.deepEqual(actions, ['status'])
    const footer = UpdateFooter({ controller })
    const close = find(footer, node => node.props?.['aria-label'] === '关闭更新面板')
    assert.equal(close.props.disabled, true)
    close.props.onClick()
    const escape = Object.assign(new Event('keydown'), { key: 'Escape' })
    window.dispatchEvent(escape)
    assert.equal(controller.getSnapshot().open, true)
    state = outcome
    timeouts.tick(350)
    await nextTurn()
    const next = UpdatePanel({ controller })
    assert.equal(find(next, node => node.props?.role === 'progressbar'), undefined)
    assert.ok(find(next, node => node.children?.includes(outcome === 'ready' ? '版本 1.1.0 已下载并校验。' : '校验失败')))
    assert.equal(find(next, node => node.props?.type === 'checkbox').props.disabled, outcome === 'ready')
    window.dispatchEvent(escape)
    assert.equal(controller.getSnapshot().open, false)
  })
}

test('unreadable verification status allows dismissal and recovers without unlocking update actions', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const window = new EventTarget(), document = { body: {} }
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController, UpdatePanel, UpdateFooter } = loadUpdates(React,
    effect => { const clear = effect(); if (clear) t.after(clear) }, (_, snapshot) => snapshot(), node => node, window, document)
  let reachable = true, state = 'verifying'
  const actions = []
  const controller = createUpdateController(async action => {
    actions.push(action)
    if (!reachable) throw Error('后台连接已断开')
    return { shell: 'electron', update: { state, enabled: true, canToggle: true, latestVersion: '1.1.0' } }
  })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  reachable = false
  timeouts.tick(350)
  await nextTurn()
  timeouts.tick(350)
  await nextTurn()
  assert.equal(actions.length, 2, 'stale verification must not keep polling every 350 ms')
  timeouts.tick(2150)
  await nextTurn()
  assert.equal(actions.length, 3)

  const panel = UpdatePanel({ controller })
  assert.ok(find(panel, node => node.props?.role === 'alert' && node.children.includes('无法读取更新状态：后台连接已断开')))
  assert.equal(find(panel, node => node.props?.role === 'progressbar'), undefined)
  assert.equal(find(panel, node => node.props?.type === 'checkbox').props.disabled, true)
  const channel = find(panel, node => node.props?.role === 'radio' && node.children.includes('开发预览版'))
  assert.equal(channel.props['aria-disabled'], true)
  await channel.props.onClick()
  assert.equal(find(panel, node => node.children?.includes('立即重启更新')), undefined)

  const footer = UpdateFooter({ controller })
  const close = find(footer, node => node.props?.['aria-label'] === '关闭更新面板')
  assert.equal(close.props.disabled, false)
  close.props.onClick()
  assert.equal(controller.getSnapshot().open, false)
  controller.open()
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))
  assert.equal(controller.getSnapshot().open, false)
  controller.open()
  const backdrop = find(footer, node => node.props?.onMouseDown)
  backdrop.props.onMouseDown({ target: backdrop, currentTarget: backdrop })
  assert.equal(controller.getSnapshot().open, false)
  assert.deepEqual(actions, ['status', 'status', 'status'])

  reachable = true
  await find(panel, node => node.children?.includes('重试读取状态')).props.onClick()
  assert.equal(actions.at(-1), 'status')
  assert.equal(find(UpdatePanel({ controller }), node => node.props?.role === 'alert'), undefined)
  controller.open()
  controller.close()
  assert.equal(controller.getSnapshot().open, true, 'reconnection restores the verified lock')
  state = 'ready'
  timeouts.tick(2500)
  await nextTurn()
  assert.ok(find(UpdatePanel({ controller }), node => node.children?.includes('立即重启更新')))
})

test('a hung status read stays bounded and retry reuses it until success', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const window = new EventTarget(), document = { body: {} }
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController, UpdatePanel, UpdateFooter } = loadUpdates(React,
    effect => { const clear = effect(); if (clear) t.after(clear) }, (_, snapshot) => snapshot(), node => node, window, document)
  let finishFirstStatus, statusCalls = 0
  const controller = createUpdateController(async action => {
    if (action === 'status') {
      const call = statusCalls++
      if (call === 0) return new Promise(resolve => { finishFirstStatus = resolve })
      return { shell: 'electron', update: { state: call === 1 ? 'verifying' : 'ready', enabled: true, canToggle: true, latestVersion: '1.1.0' } }
    }
    if (action === 'check-updates') return { shell: 'electron', update: { state: 'verifying', enabled: true, canToggle: true } }
    throw Error(`unexpected action: ${action}`)
  })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  await nextTurn()

  for (let elapsed = 0; elapsed < 120_000; elapsed += 2_500) {
    timeouts.tick(2_500)
    await nextTurn()
  }
  const failed = UpdatePanel({ controller })
  assert.match(controller.getSnapshot().statusError, /超时/)
  assert.ok(find(failed, node => node.props?.role === 'alert' && /超时/.test(node.children[0])))
  assert.ok(find(failed, node => node.children?.includes('重试读取状态')))
  assert.equal(find(UpdateFooter({ controller }), node => node.props?.['aria-label'] === '关闭更新面板').props.disabled, false)
  assert.equal(controller.getSnapshot().open, true)
  assert.equal(statusCalls, 1)

  const retry = find(failed, node => node.children?.includes('重试读取状态')).props.onClick()
  assert.equal(statusCalls, 1, 'retry must reuse the pending request')

  finishFirstStatus({ shell: 'electron', update: { state: 'verifying', enabled: true } })
  await retry
  assert.equal(controller.getSnapshot().statusError, '')
  assert.equal(controller.getSnapshot().status?.update?.state, 'verifying')

  timeouts.tick(2_500)
  await nextTurn()
  assert.equal(statusCalls, 2)
  assert.equal(controller.getSnapshot().status?.update?.state, 'verifying')
  timeouts.tick(350)
  await nextTurn()
  assert.equal(statusCalls, 3, 'polling resumes at the active-update interval')
  assert.equal(controller.getSnapshot().statusError, '')
  assert.equal(controller.getSnapshot().status?.update?.state, 'ready')
})

test('a timed-out status request rejection is ignored after a newer snapshot and polling recovers', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const window = new EventTarget(), document = { body: {} }
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController, UpdatePanel } = loadUpdates(React,
    effect => { const clear = effect(); if (clear) t.after(clear) }, (_, snapshot) => snapshot(), node => node, window, document)
  let rejectFirstStatus, statusCalls = 0
  const controller = createUpdateController(async action => {
    if (action === 'status' && statusCalls++ === 0) return new Promise((_, reject) => { rejectFirstStatus = reject })
    if (action === 'check-updates') return { shell: 'electron', update: { state: 'verifying', enabled: true, canToggle: true } }
    return { shell: 'electron', update: { state: 'ready', enabled: true, canToggle: true, latestVersion: '1.1.0' } }
  })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  timeouts.tick(10_000)
  await nextTurn()
  assert.equal(statusCalls, 1)
  const { status, statusError } = controller.getSnapshot()
  assert.equal(status.update.state, 'verifying')
  assert.match(statusError, /超时/)
  rejectFirstStatus(Error('后台连接已断开'))
  await nextTurn()
  assert.equal(controller.getSnapshot().status, status)
  assert.equal(controller.getSnapshot().statusError, statusError)

  timeouts.tick(2_500)
  await nextTurn()
  assert.equal(statusCalls, 2)
  assert.equal(controller.getSnapshot().statusError, '')
  assert.equal(controller.getSnapshot().status?.update?.state, 'ready')
  assert.equal(find(UpdatePanel({ controller }), node => node.props?.role === 'alert'), undefined)
})

test('a timed-out status request can report a failure when no newer snapshot was published', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const { createUpdateController } = loadUpdates({}, undefined, undefined, undefined, new EventTarget())
  let rejectStatus
  const controller = createUpdateController(() => new Promise((_, reject) => { rejectStatus = reject }))
  t.after(() => controller.dispose())
  await nextTurn()
  timeouts.tick(10_000)
  await nextTurn()
  assert.match(controller.getSnapshot().statusError, /超时/)

  rejectStatus(Error('后台连接已断开'))
  await nextTurn()
  assert.equal(controller.getSnapshot().statusError, '无法读取更新状态：后台连接已断开')
})

test('a timeout from a previous read cannot replace a freshly ready update', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { createUpdateController } = loadUpdates({}, undefined, undefined, undefined, new EventTarget())
  const controller = createUpdateController(action => action === 'status' ? new Promise(() => {}) : { update: { state: 'ready' } })
  t.after(() => controller.dispose())
  await nextTurn()
  t.mock.timers.tick(9500)
  await controller.run('schedule-update')
  t.mock.timers.tick(500)
  await nextTurn()
  assert.equal(controller.getSnapshot().statusError, '')
})

test('a late status rejection cannot hide a ready update', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout', 'Date'] })
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController, UpdatePanel } = loadUpdates(React, undefined, (_, snapshot) => snapshot(), undefined, new EventTarget())
  let rejectStatus
  const controller = createUpdateController(async action => {
    if (action === 'status') return new Promise((_, reject) => { rejectStatus = reject })
    return { shell: 'electron', update: { state: 'ready', enabled: true, latestVersion: '1.1.0' } }
  })
  t.after(() => controller.dispose())
  const run = controller.run('check-updates')
  await nextTurn()
  timeouts.tick(450)
  await run
  assert.ok(find(UpdatePanel({ controller }), node => node.children?.includes('立即重启更新')))

  rejectStatus(Error('后台连接已断开'))
  await nextTurn()
  assert.equal(controller.getSnapshot().statusError, '')
  assert.ok(find(UpdatePanel({ controller }), node => node.children?.includes('立即重启更新')))
})

test('dispose settles all five retries waiting on a hung status request', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const { createUpdateController } = loadUpdates({}, undefined, undefined, undefined, new EventTarget())
  let statusCalls = 0, notifications = 0, settled = 0
  const controller = createUpdateController(() => {
    statusCalls++
    return new Promise(() => {})
  })
  t.after(() => controller.dispose())
  controller.subscribe(() => notifications++)
  for (let retry = 0; retry < 5; retry++) void controller.retry().then(() => settled++)
  await nextTurn()
  assert.equal(statusCalls, 1)
  assert.equal(notifications, 0)
  assert.equal(settled, 0)

  controller.dispose()
  await nextTurn()
  assert.equal(settled, 5, 'dispose must settle all retries before the clock advances')
  timeouts.tick(10_000)
  await nextTurn()
  assert.equal(notifications, 0)
  assert.equal(statusCalls, 1)
})

test('dispose clears every timeout waiting on the shared status request', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const window = new EventTarget(), document = { body: {} }
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController } = loadUpdates(React, undefined, undefined, undefined, window, document)
  let finishStatus
  const controller = createUpdateController(() => new Promise(resolve => { finishStatus = resolve }))
  t.after(() => controller.dispose())
  let notifications = 0
  controller.subscribe(() => notifications++)
  await nextTurn()
  for (let retry = 0; retry < 4; retry++) void controller.retry()
  await nextTurn()

  timeouts.tick(10_000)
  await nextTurn()
  const timedOutNotifications = notifications
  assert.equal(timedOutNotifications, 5)

  controller.dispose()
  controller.dispose()
  timeouts.tick(10_000)
  await nextTurn()
  assert.equal(notifications, timedOutNotifications)
  finishStatus({ shell: 'electron', update: { state: 'idle' } })
  await nextTurn()
})

test('dispose does not clear timeouts from completed status reads again', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const clear = t.mock.method(globalThis, 'clearTimeout')
  const { createUpdateController } = loadUpdates({}, undefined, undefined, undefined, new EventTarget())
  const controller = createUpdateController(async () => ({ update: { state: 'idle' } }))
  await nextTurn()
  for (let poll = 0; poll < 2; poll++) {
    timeouts.tick(2500)
    await nextTurn()
  }

  const completedTimeouts = new Set(clear.mock.calls.map(call => call.arguments[0]))
  clear.mock.resetCalls()
  controller.dispose()
  const repeatedClears = clear.mock.calls.filter(call => completedTimeouts.has(call.arguments[0]))
  assert.equal(repeatedClears.length, 0)
})

test('dispose prevents pending status timeout notifications', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  const window = new EventTarget(), document = { body: {} }
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const { createUpdateController } = loadUpdates(React, undefined, undefined, undefined, window, document)
  let finishStatus
  const controller = createUpdateController(() => new Promise(resolve => { finishStatus = resolve }))
  let notifications = 0
  controller.subscribe(() => notifications++)
  await nextTurn()

  controller.dispose()
  timeouts.tick(10_000)
  await nextTurn()
  assert.equal(notifications, 0)
  finishStatus({ shell: 'electron', update: { state: 'idle' } })
  await nextTurn()
})

for (const outcome of ['success', 'failure']) {
  test(`run clears working before the pending status refresh ${outcome === 'success' ? 'succeeds' : 'fails'}`, async t => {
    const timeouts = t.mock.timers
    timeouts.enable({ apis: ['setTimeout'] })
    const window = new EventTarget(), document = { body: {} }
    const React = { createElement: (type, props, ...children) => ({ type, props, children }) }
    const { createUpdateController } = loadUpdates(React, undefined, undefined, undefined, window, document)
    let finishStatus, statusCalls = 0
    const controller = createUpdateController(async action => {
      if (action === 'status') {
        if (statusCalls++ === 0) return { shell: 'electron', update: { state: 'idle', enabled: true } }
        return new Promise((resolve, reject) => { finishStatus = outcome === 'success' ? resolve : reject })
      }
      return { phase: 'checking', update: { state: 'checking', enabled: true } }
    })
    t.after(() => controller.dispose())
    await nextTurn()
    const run = controller.run('check-updates')
    await nextTurn()
    assert.equal(controller.getSnapshot().working, 'checking')

    timeouts.tick(450)
    await nextTurn()
    assert.equal(controller.getSnapshot().working, '')
    await run
    assert.equal(statusCalls, 2)

    if (outcome === 'success') {
      finishStatus({ shell: 'electron', update: { state: 'ready', enabled: true } })
      await nextTurn()
      await nextTurn()
      assert.equal(controller.getSnapshot().status?.update?.state, 'ready')
      assert.equal(controller.getSnapshot().statusError, '')
    } else {
      finishStatus(Error('后台连接已断开'))
      await nextTurn()
      await nextTurn()
      assert.match(controller.getSnapshot().statusError, /后台连接已断开/)
    }
  })
}

for (const actionFinishes of ['before dispose', 'after dispose']) {
  test(`dispose leaves no busy timer when an action completes ${actionFinishes}`, async t => {
    const timeouts = t.mock.timers
    timeouts.enable({ apis: ['setTimeout', 'Date'] })
    const scheduleTimeout = globalThis.setTimeout
    let callbacks = 0
    const schedule = t.mock.method(globalThis, 'setTimeout', (callback, delay) =>
      scheduleTimeout(() => { callbacks++; callback() }, delay))
    const { createUpdateController } = loadUpdates({}, undefined, undefined, undefined, new EventTarget())
    let finishAction, notifications = 0, settled = false
    const controller = createUpdateController(async action => {
      if (action === 'status') return { update: { state: 'idle' } }
      return new Promise(resolve => { finishAction = () => resolve({ update: { state: 'ready' } }) })
    })
    t.after(() => controller.dispose())
    await nextTurn()
    controller.subscribe(() => notifications++)
    void controller.run('check-updates').then(() => { settled = true })
    if (actionFinishes === 'before dispose') {
      finishAction()
      await nextTurn()
      assert.equal(schedule.mock.calls.at(-1).arguments[1], 450)
    }
    assert.equal(settled, false)
    const scheduled = schedule.mock.callCount(), published = notifications

    controller.dispose()
    if (actionFinishes === 'after dispose') finishAction()
    await nextTurn()
    assert.equal(schedule.mock.callCount(), scheduled)
    assert.equal(settled, true, 'dispose must end the busy wait before the clock advances')
    timeouts.tick(450)
    await nextTurn()
    assert.equal(callbacks, 0)
    assert.equal(notifications, published)
  })
}

test('the Electron desktop bridge owns the single desktop workbench action allowlist', () => {
  const source = readFileSync(new URL('../../../dsh-electron/src/native-desktop-bridge.mjs', import.meta.url), 'utf8')
  const list = source.match(/WORKBENCH_ACTIONS = Object\.freeze\(\[([\s\S]*?)\]\)/)?.[1]
  assert.ok(list)
  const actions = [...list.matchAll(/'([a-z-]+)'/g)].map(match => match[1])
  for (const action of ['status', 'install-update', 'diagnostics', 'restart-content-update',
    'download-portable-migration', 'install-portable-migration', 'cancel-portable-migration']) {
    assert.ok(actions.includes(action), action)
  }
})

test('About has one manual check, shares disabled states and hides native controls on Web', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const status = { shell: 'electron', update: { canToggle: true, enabled: true, state: 'up_to_date' } }
  const actions = []
  const controller = { getSnapshot: () => ({ status }), run: action => actions.push(action) }
  const header = () => UpdatePanel({ controller, settings: true, header: true })
  const panel = () => UpdatePanel({ controller, settings: true })
  assert.equal(updateButton(panel(), '检查更新'), undefined)
  const check = updateButton(header(), '检查更新')
  assert.equal(check.props.style.background, 'transparent')
  check.props.onClick()
  assert.deepEqual(actions, ['check-updates'])
  status.update.state = 'downloading'
  assert.ok(updateButton(header(), '检查更新').props.disabled)
  assert.ok(find(panel(), node => node.props?.role === 'switch').props.disabled)
  status.shell = 'web'
  assert.equal(header(), null)
  assert.equal(panel(), null)
})

test('About exposes content that requires action and keeps native auto-download independent', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const status = { shell: 'electron', update: { canToggle: true, enabled: true, automaticDownload: false, state: 'idle' },
    contentUpdate: { enabled: true, configuration: true, skills: true, state: 'available', latestRevision: 2 } }
  const actions = []
  const controller = { getSnapshot: () => ({ status }), run: action => actions.push(action) }
  const panel = () => UpdatePanel({ controller, settings: true })
  const content = () => find(panel(), node => node.type === 'details')
  assert.equal(content().props.open, true)
  updateButton(content(), '下载内容更新').props.onClick()
  status.contentUpdate.state = 'current'
  assert.equal(content().props.open, undefined)
  find(panel(), node => node.props?.['aria-label'] === '自动下载，退出时安装').props.onChange({ target: { checked: true } })
  assert.deepEqual(actions, ['download-content-update', 'enable-automatic-download'])
})

test('independent content sources retain separate revisions, exceptions and shared actions', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const configuration = { enabled: true, configuration: true, configurationRevision: 12, state: 'available', latestRevision: 17, totalBytes: 1024 }
  const skills = { enabled: true, skills: true, skillsRevision: 0, state: 'available', latestRevision: 2, totalBytes: 2048 }
  const contentUpdate = { enabled: true, configuration: true, skills: true, state: 'available', components: { configuration, skills } }
  const actions = []
  const controller = { getSnapshot: () => ({ status: { shell: 'electron', contentUpdate } }), run: action => actions.push(action) }
  const panel = (settings = true) => find(UpdatePanel({ controller, settings }), node => node.props?.['data-eduwork-content-update'])
  const line = (role, text) => find(panel(), node => node.props?.role === role && node.children.includes(text))

  assert.ok(line('status', '配置 r12 · 发现更新包 r17 · 1 KB'))
  assert.ok(line('status', '技能 随软件内置 · 发现更新包 r2 · 2 KB'))
  configuration.state = 'error'
  configuration.message = '签名校验失败'
  assert.ok(line('alert', '配置 r12 · 签名校验失败'))
  assert.ok(line('status', '技能 随软件内置 · 发现更新包 r2 · 2 KB'))
  updateButton(panel(), '下载内容更新').props.onClick()
  skills.state = contentUpdate.state = 'downloading'
  Object.assign(contentUpdate, { downloadedBytes: 512, totalBytes: 2048 })
  assert.equal(find(panel(), node => node.props?.role === 'progressbar').props['aria-valuenow'], 25)
  assert.equal(updateButton(panel(), '下载内容更新'), undefined)
  skills.state = contentUpdate.state = 'ready'
  assert.ok(line('status', '技能 随软件内置 · 更新包 r2 已下载并校验，下次启动生效。'))
  assert.ok(line('alert', '配置 r12 · 签名校验失败'))
  updateButton(panel(false), '重启使内容生效').props.onClick()
  assert.deepEqual(actions, ['download-content-update', 'restart-content-update'])

  configuration.state = 'current'
  configuration.message = '已保留本地修改'
  skills.state = contentUpdate.state = 'requires_software'
  skills.message = '此内容不支持当前操作系统'
  assert.ok(line('status', '配置 r12 · 已是最新版本 · 已保留本地修改'))
  assert.ok(line('status', '技能 随软件内置 · 更新包 r2 · 此内容不支持当前操作系统'))
  configuration.enabled = false
  configuration.state = 'disabled'
  assert.doesNotMatch(JSON.stringify(panel()), /配置 r12|undefined|NaN/)
})

test('a ready source keeps the channel locked while the other update can download', async t => {
  const { createUpdateController, UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot(),
    node => node, new EventTarget(), { body: {} })
  const actions = []
  const status = { shell: 'electron', update: { enabled: true, state: 'idle', policy: 'stable' },
    contentUpdate: { enabled: true, configuration: true, skills: true, state: 'available', components: {
      configuration: { enabled: true, state: 'ready', configurationRevision: 3 },
      skills: { enabled: true, state: 'available', skillsRevision: 1, latestRevision: 5, totalBytes: 2048 },
    } } }
  const controller = createUpdateController(async action => {
    if (action !== 'status') actions.push(action)
    return status
  })
  t.after(() => controller.dispose())
  await nextTurn()
  controller.open()
  assert.deepEqual(actions, [])
  const panel = UpdatePanel({ controller })
  assert.equal(updateButton(panel, '开发预览版').props['aria-disabled'], true)
  assert.equal(updateButton(panel, '重启使内容生效'), undefined)
  assert.equal(updateButton(panel, '下载内容更新').props.disabled, false)
  await updateButton(panel, '下载内容更新').props.onClick()
  assert.deepEqual(actions, ['download-content-update'])
  assert.doesNotMatch(JSON.stringify(panel), /undefined|NaN/)
})

test('same-version migration aligns with About rows, progress details, primary install button and error tone', () => {
  const { UpdatePanel } = loadUpdates(render, undefined, (_, snapshot) => snapshot())
  const actions = []
  const status = {
    shell: 'electron',
    update: { enabled: true, canToggle: true, state: 'up_to_date' },
    portableMigration: { mode: 'same-version', version: '0.4.16', state: 'available' },
  }
  const controller = { getSnapshot: () => ({ status }), run: action => actions.push(action) }
  const panel = () => UpdatePanel({ controller, settings: true })
  const header = () => UpdatePanel({ controller, settings: true, header: true })

  const available = panel()
  assert.ok(find(available, node => node.props?.['data-portable-migration']))
  assert.ok(find(available, node => node.type === 'div' && node.children?.includes('切换到标准安装版')))
  assert.ok(find(available, node => node.children?.some(text => /原便携目录会保留.*不会自动合并/.test(String(text)))))
  assert.match(updateButton(available, '下载安装器').props.style.background, /state-business-primary/)

  status.portableMigration = { mode: 'same-version', version: '0.4.16', state: 'downloading', busy: true, downloadedBytes: 1048576, totalBytes: 4194304, cancellable: true }
  const downloading = panel()
  assert.ok(find(downloading, node => node.children?.includes('1.0 MB / 4.0 MB · 25%')))
  assert.ok(find(downloading, node => node.children?.includes('下载期间可以继续对话，关闭此面板不影响下载。')))
  assert.ok(find(downloading, node => node.type === 'style' && node.children?.some(text => String(text).includes('eduwork-update-progress'))))
  const headerCheck = updateButton(header(), '检查更新')
  assert.equal(headerCheck.props.disabled, true)
  assert.equal(headerCheck.props.style.opacity, 0.5)
  updateButton(downloading, '取消下载').props.onClick()

  status.portableMigration = { mode: 'same-version', version: '0.4.16', state: 'verifying', busy: true, cancellable: true }
  const verifying = panel()
  assert.equal(find(verifying, node => node.props?.['aria-label'] === '安装包校验进度').props['aria-valuenow'], undefined)
  assert.ok(find(verifying, node => node.children?.includes('正在校验安装包…')))

  status.portableMigration = { mode: 'same-version', version: '0.4.16', state: 'ready', busy: false }
  const ready = panel()
  assert.ok(find(ready, node => node.children?.includes('版本 0.4.16 标准安装版已下载并校验。')))
  const installBtn = updateButton(ready, '重启并切换')
  assert.match(installBtn.props.style.color, /label-primary-foreground/)
  assert.equal(installBtn.props.disabled, false)

  status.portableMigration = { mode: 'same-version', version: '0.4.16', state: 'error', busy: false, failedOperation: 'download', error: '校验失败' }
  const errored = panel()
  const alertNode = find(errored, node => node.props?.role === 'alert' && find(node, child => child.children?.includes('校验失败')))
  assert.match(alertNode.props.style.color, /state-error-primary/)
  updateButton(errored, '重新下载').props.onClick()

  status.portableMigration = { ...status.portableMigration, failedOperation: 'install', retryDownload: false }
  const retry = panel()
  assert.ok(find(retry, node => node.children?.some(child => String(child).includes('导出诊断包'))))
  updateButton(retry, '重启并切换').props.onClick()
  assert.deepEqual(actions, ['cancel-portable-migration', 'download-portable-migration', 'install-portable-migration'])
})

test('DataImportPanel renders safely before initial status arrives and covers scanning/ready/running/error states', () => {
  const dataImportSource = loadSource('data-import.ts')
  const loadDataImport = new Function('React', 'useEffect', 'useState', `${dataImportSource}\nreturn DataImportPanel`)
  const renderWithJob = job => {
    let slot = 0
    const states = [job, '', false]
    const DataImportPanel = loadDataImport(render, () => {}, initial => [states[slot++] ?? initial, () => {}])
    return DataImportPanel({ service: {} })
  }
  const idle = renderWithJob(null)
  assert.ok(find(idle, node => node.children?.includes('导入历史数据')))
  assert.ok(updateButton(idle, '选择旧客户端目录并检查'))

  const scanningUnknown = renderWithJob({ id: '1', state: 'scanning', found: 0 })
  const indeterminateBar = find(scanningUnknown, node => node.props?.role === 'progressbar')
  assert.equal(indeterminateBar.props['aria-valuenow'], undefined)
  assert.ok(find(scanningUnknown, node => node.props?.['data-eduwork-import-indeterminate']))
  assert.ok(find(scanningUnknown, node => node.children?.includes('正在扫描目录…')))
  assert.equal(updateButton(scanningUnknown, '选择旧客户端目录并检查'), undefined)

  const scanningMissingDone = renderWithJob({ id: '1', state: 'scanning', found: 17 })
  assert.ok(find(scanningMissingDone, node => node.children?.includes('已检查 0 / 17 · 0%')))

  const ready = renderWithJob({ id: '1', state: 'ready', total: 5 })
  assert.match(updateButton(ready, '导入 5 个可读会话').props.style.color, /label-primary-foreground/)
  assert.ok(updateButton(ready, '重新选择'))
  assert.equal(updateButton(ready, '选择旧客户端目录并检查'), undefined)

  const running = renderWithJob({ id: '1', state: 'running', total: 10, completed: 4 })
  assert.equal(find(running, node => node.props?.role === 'progressbar').props['aria-valuenow'], 40)
  assert.equal(updateButton(running, '重新选择'), undefined)

  const errored = renderWithJob({ id: '1', state: 'error', message: '目录不可读' })
  assert.match(find(errored, node => node.props?.role === 'alert' && find(node, child => child.children?.includes('目录不可读'))).props.style.color, /state-error-primary/)
})

test('aborted handoff still applies the authoritative install result and error even when resume polls a stale cache', async t => {
  const timeouts = t.mock.timers
  timeouts.enable({ apis: ['setTimeout'] })
  let notifyStopping
  const window = Object.assign(new EventTarget(), {
    eduworkDesktop: { onHostStopping: fn => { notifyStopping = fn; return () => {} } },
  })
  const { createUpdateController } = loadUpdates(render, undefined, (_, snapshot) => snapshot(), undefined, window)
  const ready = { shell: 'electron', phase: 'ready', update: { enabled: true, state: 'ready', latestVersion: '0.5.2' } }
  const redownload = { shell: 'electron', phase: 'available', message: '无法读取已下载的安装包，请重新下载。',
    update: { enabled: true, state: 'available', latestVersion: '0.5.2', error: '无法读取已下载的安装包，请重新下载。' } }
  let finishInstall, mode = 'return'
  const controller = createUpdateController(action => {
    if (action === 'status') return ready
    if (action === 'install-update') {
      notifyStopping('install')
      notifyStopping(null)
      return new Promise((resolve, reject) => {
        finishInstall = () => mode === 'return' ? resolve(redownload) : reject(Error('更新任务被阻止'))
      })
    }
    return ready
  })
  t.after(() => controller.dispose())
  await nextTurn()
  assert.equal(controller.getSnapshot().status?.update?.state, 'ready')

  const pending = controller.run('install-update')
  await nextTurn()
  finishInstall()
  await pending
  assert.equal(controller.getSnapshot().status?.update?.state, 'available')
  assert.equal(controller.getSnapshot().status?.update?.error, '无法读取已下载的安装包，请重新下载。')
  assert.equal(controller.getSnapshot().working, '')

  mode = 'throw'
  const failing = controller.run('install-update')
  await nextTurn()
  finishInstall()
  await failing
  assert.equal(controller.getSnapshot().error, '更新任务被阻止')
  assert.equal(controller.getSnapshot().working, '')
})
