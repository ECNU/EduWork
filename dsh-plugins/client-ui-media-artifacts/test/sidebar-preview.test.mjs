import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react') return { url: 'virtual:react-stub', shortCircuit: true }
    if (specifier === 'react-dom') return { url: 'virtual:empty-stub', shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-util-workspace-path') {
      return { url: context.parentURL.endsWith('?rc5') ? 'virtual:workspace-path-rc5' : 'virtual:workspace-path-stub', shortCircuit: true }
    }
    if (specifier === '@chatecnu-work/dsh-artifact-preview-native/remote') return { url: 'virtual:preview-remote-stub', shortCircuit: true }
    if (specifier === '@eduwork/dsh-artifact-services/office-preview-client') return { url: 'virtual:empty-stub', shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-session/surface') return { url: 'virtual:empty-stub', shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { url: 'virtual:empty-stub', shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/dsh-file-reference')) return { url: 'virtual:empty-stub', shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:react-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const React = {
            Fragment: Symbol('Fragment'),
            createElement(type, props, ...children) {
              return { type, props: props || {}, children: children.flat(Infinity).filter(v => v !== false && v !== null && v !== undefined) }
            },
          }
          export default React
          export function useEffect(callback) { globalThis.__testEffects?.push(callback) }
          export const useLayoutEffect = useEffect
          export function useSyncExternalStore(_sub, getSnap) { return getSnap() }
          export function useRef(initial) { return { current: initial } }
          export function useState(initial) {
            const value = typeof initial === 'function' ? initial() : initial
            if (Array.isArray(globalThis.__testStateSequence)) {
              const idx = globalThis.__testStateIndex ?? 0
              globalThis.__testStateIndex = idx + 1
              const sequence = globalThis.__testStateSequence
              const next = idx in sequence ? sequence[idx] : value
              return [next, update => { sequence[idx] = typeof update === 'function' ? update(next) : update }]
            }
            return [globalThis.__testStateOverride ?? value, () => {}]
          }
        `,
      }
    }
    if (url === 'virtual:preview-remote-stub') {
      return { format: 'module', shortCircuit: true, source: 'export default {}' }
    }
    if (url === 'virtual:empty-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const mountOfficePreview = () => ({}); export const isAppendSurfaceEvent = () => false; export const MarkdownText = () => null; export const IconPaperclipOutline16 = () => null; export const IconPlusOutline16 = () => null; export const createPortal = v => v; export const formatFileMention = () => ""; export const workspaceFileReference = () => ({});',
      }
    }
    if (url === 'virtual:workspace-path-stub' || url === 'virtual:workspace-path-rc5') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function isAbsoluteWorkspacePath(path) { return path.startsWith('/') || /^[A-Za-z]:[\\\\/]/.test(path) }
          const hosts = ${url === 'virtual:workspace-path-stub'}
          export function sessionFileAddress(sessionId, path, hostId) {
            return 'session://' + encodeURIComponent(sessionId) + '/' + encodeURIComponent(path)
              + (hosts && hostId ? '?host=' + encodeURIComponent(hostId) : '')
          }
          export function parseFileAddress(address) {
            if (typeof address !== 'string' || !address.startsWith('session://')) return null
            const [rest, query] = address.slice('session://'.length).split('?')
            const hostId = hosts ? new URLSearchParams(query).get('host') ?? undefined : undefined
            const slash = rest.indexOf('/')
            if (slash <= 0) return null
            return { scope: 'session', sessionId: decodeURIComponent(rest.slice(0, slash)), path: decodeURIComponent(rest.slice(slash + 1)), hostId }
          }
        `,
      }
    }
    return next(url, context)
  },
})

const { ArtifactTab, artifactTabDefinition, createSessionOpenFileResolver, formatPreviewError, MediaPreviewContent, installSidebarPreview } = await import('../src/client/sidebar-preview.js')
const { installArtifactInteractiveStyle } = await import('../src/client/index.js')
test.after(() => {
  delete globalThis.__testStateOverride
  delete globalThis.__testStateSequence
  delete globalThis.__testStateIndex
  hooks.deregister()
})

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

function desktopFixture({ cwd = '/workspace/demo', absolutePath = '/workspace/demo/media/clip.mp4' } = {}) {
  const opens = [], stats = []
  const session = { cwd }
  const stat = { absolutePath, version: 'v1' }
  const desktop = {
    async canOpen(...args) {
      assert.equal(args.length, 0)
      return { ok: true, value: true }
    },
    async open(request, signal) {
      signal.throwIfAborted()
      opens.push(request)
      return { ok: true, value: { opened: true } }
    },
  }
  const files = {
    async stat(id, path, signal) {
      signal.throwIfAborted()
      stats.push([id, path])
      return { ok: true, value: { ...stat } }
    },
  }
  const services = {
    'remote.desktopFiles': desktop,
    'remote.workspaceFiles': files,
    sessions: { list: { getSnapshot: () => ({ byId: { owner: session, selected: { cwd: '/elsewhere' } } }) } },
  }
  const scope = {
    get(name) { return services[name] },
    get remote() { throw new Error('must use injected services') },
  }
  const tab = new AbortController()
  const prepare = createSessionOpenFileResolver(scope, new AbortController().signal)
  const resolve = (path = 'media/clip.mp4', owner = 'owner') => prepare(owner, path, tab.signal)
  return { scope, session, stat, services, desktop, files, opens, stats, resolve, tab }
}

test('rc.2 desktop stats the absolute local location for the owning Session, with a fresh stat at click', async () => {
  const f = desktopFixture()
  const open = await f.resolve()
  assert.deepEqual(f.opens, [])
  await open()
  assert.deepEqual(f.stats, [['owner', { path: f.stat.absolutePath }], ['owner', { path: f.stat.absolutePath }]])
  assert.deepEqual(f.opens, [{ path: f.stat.absolutePath }])

  for (const cwd of ['C:\\工作区\\课程', 'C:/工作区/课程']) {
    const windows = desktopFixture({ cwd, absolutePath: 'C:\\工作区\\课程\\音频 #1%.mp3' })
    await (await windows.resolve('C:/工作区/课程/音频 #1%.mp3'))()
    assert.deepEqual(windows.stats, Array(2).fill(['owner', { path: windows.stat.absolutePath }]))
    assert.deepEqual(windows.opens, [{ path: windows.stat.absolutePath }])
  }
})

test('rc.5 keeps the original string stat contract for the owning Session', async () => {
  const legacy = await import('../src/client/sidebar-preview.js?rc5')
  const f = desktopFixture()
  const prepare = legacy.createSessionOpenFileResolver(f.scope, new AbortController().signal)
  const open = await prepare('owner', 'media/clip.mp4', f.tab.signal)
  await open()
  assert.deepEqual(f.stats, [['owner', 'media/clip.mp4'], ['owner', 'media/clip.mp4']])
  assert.deepEqual(f.opens, [{ path: f.stat.absolutePath }])
})

test('remote file addresses never enter a local preview, including restored tabs', async () => {
  const legacy = await import('../src/client/sidebar-preview.js?rc5')
  const tab = { contentId: 'session://owner/media%2Fclip.mp4?host=other', navigation: { revision: 1 }, signal: new AbortController().signal }
  const unexpected = () => assert.fail('remote tab invoked a local action')
  for (const api of [legacy, { artifactTabDefinition, ArtifactTab }]) {
    assert.equal(api.artifactTabDefinition.canOpen(tab.contentId), false)
    globalThis.__testEffects = []
    try {
      const tree = api.ArtifactTab({ useTabInfo: () => ({ tab }), previewFile: unexpected, revealFile: unexpected, openFile: unexpected })
      for (const effect of globalThis.__testEffects) effect()
      assert.equal(tree.props.role, 'alert')
      assert.equal(findAll(tree, node => node.type === 'button').length, 0)
    } finally {
      delete globalThis.__testEffects
    }
  }
})

test('stat permits files outside the workspace, so reject unsafe requests and mismatched paths', async () => {
  const f = desktopFixture()
  for (const path of ['../outside.mp4', '/elsewhere/clip.mp4', '//server/share/clip.mp4', 'D:clip.mp4', 'not-media.exe']) {
    await assert.rejects(f.resolve(path), /工作区|文件地址/)
  }
  await assert.rejects(f.resolve('clip.mp4', 'missing'), /文件地址/)
  assert.deepEqual(f.stats, [])
  for (const absolute of ['/workspace/demo-2/media/clip.mp4', '/workspace/demo/media/other.mp4', 'media/clip.mp4', undefined]) {
    f.stat.absolutePath = absolute
    await assert.rejects(f.resolve(), /文件路径/)
  }
  assert.deepEqual(f.opens, [])
})

test('unavailable or denied desktop and stat calls never expose an opener or fall back to session', async () => {
  const f = desktopFixture()
  f.services['remote.session'] = { openWorkspacePath() { assert.fail('obsolete fallback') } }
  for (const key of Object.keys(f.services).filter(key => key !== 'remote.session')) {
    assert.equal(createSessionOpenFileResolver({ get: name => name === key ? undefined : f.services[name] }), undefined)
  }
  const saved = f.desktop.canOpen
  for (const answer of [{ ok: true, value: false }, { ok: false, value: true }, undefined]) {
    f.desktop.canOpen = async () => answer
    await assert.rejects(f.resolve(), /当前无法/)
  }
  f.desktop.canOpen = async () => { throw new Error('unreachable') }
  await assert.rejects(f.resolve(), /unreachable/)
  assert.deepEqual(f.stats, [])
  f.desktop.canOpen = saved
  f.files.stat = async () => ({ ok: false, error: { code: 'denied' } })
  await assert.rejects(f.resolve(), /无法确认/)
  assert.deepEqual(f.opens, [])
})

test('refuse a stale action after the workstation, file, permission, or Session changes', async () => {
  for (const change of [
    f => { f.session.cwd = '/other' },
    f => { f.stat.absolutePath = '/elsewhere/clip.mp4' },
    f => { f.stat.version = 'v2' },
    f => { f.desktop.canOpen = async () => ({ ok: true, value: false }) },
    f => { f.files.stat = async () => ({ ok: false }) },
  ]) {
    const f = desktopFixture()
    const open = await f.resolve()
    change(f)
    await assert.rejects(open())
    assert.deepEqual(f.opens, [])
  }
  const f = desktopFixture()
  f.desktop.open = async request => { f.opens.push(request); return { ok: false } }
  await assert.rejects((await f.resolve())(), /无法使用本机应用/)
  assert.deepEqual(f.opens, [{ path: f.stat.absolutePath }])
})

test('aborting the tab during stat cancels a pending user gesture even if the carrier still answers', async () => {
  const f = desktopFixture()
  const open = await f.resolve()
  const started = Promise.withResolvers()
  const wait = Promise.withResolvers()
  f.files.stat = (_id, _path, signal) => { started.resolve(signal); return wait.promise }
  const opening = open()
  const signal = await started.promise
  f.tab.abort()
  assert.equal(signal.aborted, true)
  wait.resolve({ ok: true, value: f.stat })
  await assert.rejects(opening, { name: 'AbortError' })
  assert.deepEqual(f.opens, [])
})

test('sidebar preview exposes open and reveal recovery actions on playback failure without duplicating document ownership', () => {
  assert.equal(artifactTabDefinition.canOpen('session://s1/media%2Fdemo.mp4'), true)
  assert.equal(artifactTabDefinition.canOpen('session://s1/docs%2Freport.docx'), false)

  globalThis.__testStateOverride = '无法播放此文件'
  try {
    const tree = MediaPreviewContent({
      preview: { encoding: 'url', mime: 'video/mp4', name: 'demo.mov', data: '/api/artifactPreview/file?token=t', downloadUrl: '/api/artifactPreview/file?token=t&download=1' },
      onRetry: () => {},
      onOpen: () => {},
      onReveal: () => {},
    })
    const buttons = findAll(tree, n => n.type === 'button').map(n => n.children.join(''))
    assert.deepEqual(buttons, ['重试', '使用本机应用打开', '在文件夹中显示'])
    const links = findAll(tree, n => n.type === 'a')
    assert.equal(links.length, 1)
    assert.equal(links[0].props.download, 'demo.mov')
    assert.equal(findAll(tree, n => n.type === 'video').length, 0)
  } finally {
    delete globalThis.__testStateOverride
  }

  let injected
  const ctx = {
    get(name) {
      if (name === 'sidebarRight') return { openResource() {} }
      if (name === 'sidebarRightTabs') return { register() { return () => {} } }
      return undefined
    },
    effect(fn) { fn() },
    slots: {
      inject(_name, fn) { fn() },
      register(def) { injected = def.inject(); return () => {} },
    },
  }
  const openFile = async () => {}
  installSidebarPreview(ctx, { previewFile: async () => {}, revealFile: async () => {}, openFile })
  assert.equal(injected.openFile, openFile)
})

test('formatPreviewError localizes structured backend limit and unsupported errors in zh and en', () => {
  const tooLarge = Object.assign(new Error('file exceeds the 2 MB inline preview limit; use Open instead'), {
    code: 'ARTIFACT_PREVIEW_TOO_LARGE',
    details: { limitMB: 2 },
  })
  assert.equal(formatPreviewError(tooLarge, 'zh'), '文件超过 2 MB 内联预览上限。')
  assert.equal(formatPreviewError(tooLarge, 'en'), 'File exceeds the 2 MB inline preview limit.')

  // Legacy uncoded English backend message still localizes in zh UI without leaking raw English.
  assert.equal(
    formatPreviewError(new Error('this file type does not support inline preview yet; use Open instead'), 'zh'),
    '当前文件类型暂不支持内联预览。',
  )
  assert.equal(
    formatPreviewError({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE' }, 'en'),
    'This file type does not support inline preview.',
  )
  assert.equal(
    formatPreviewError({ code: 'ARTIFACT_PREVIEW_OUTSIDE_WORKSPACE' }, 'zh'),
    '预览目标必须位于当前工作区内。',
  )
})

test('ArtifactTab tracks per-button busyAction independently for open and reveal', () => {
  const tab = {
    contentId: 'session://s1/media%2Fclip.mp4',
    navigation: { revision: 1 },
    signal: { aborted: false },
    actions: { openResource() {} },
  }
  try {
    // busyAction = 'open' -> only 打开 shows busy text while both action buttons disable.
    globalThis.__testStateIndex = 0
    globalThis.__testStateSequence = [
      { preview: { encoding: 'url', mime: 'video/mp4', name: 'clip.mp4', data: '/api/artifactPreview/file?token=t' } },
      0,
      '',
      'open',
    ]
    const openTree = ArtifactTab({
      useTabInfo: () => ({ tab }),
      previewFile: async () => ({}),
      revealFile: async () => {},
      openFile: async () => {},
    })
    const openButtons = findAll(openTree, n => n.type === 'button')
    assert.deepEqual(openButtons.map(b => b.children.join('')), ['定位', '打开中…', '刷新'])
    assert.equal(openButtons[0].props.disabled, true)
    assert.equal(openButtons[1].props.disabled, true)

    // busyAction = 'reveal' -> only 定位 shows busy text.
    globalThis.__testStateIndex = 0
    globalThis.__testStateSequence = [
      { error: '当前文件类型暂不支持内联预览。' },
      0,
      '',
      'reveal',
    ]
    const revealTree = ArtifactTab({
      useTabInfo: () => ({ tab }),
      previewFile: async () => ({}),
      revealFile: async () => {},
      openFile: async () => {},
    })
    const revealButtons = findAll(revealTree, n => n.type === 'button')
    assert.deepEqual(
      revealButtons.map(b => b.children.join('')),
      ['定位中…', '打开', '刷新', '重试', '使用本机应用打开', '正在定位…'],
    )
    assert.equal(revealButtons[0].props.disabled, true)
    assert.equal(revealButtons[1].props.disabled, true)
    assert.equal(revealButtons[5].props.disabled, true)
  } finally {
    delete globalThis.__testStateSequence
    delete globalThis.__testStateIndex
  }
})

test('installArtifactInteractiveStyle deduplicates <style data-chatecnu-artifact-ux> and disposes via ctx.effect', () => {
  const styles = []
  const doc = {
    head: {
      querySelector(selector) {
        if (selector === 'style[data-chatecnu-artifact-ux]') {
          return styles.find(el => el.dataset.chatecnuArtifactUx === 'true') ?? null
        }
        return null
      },
      append(node) {
        styles.push(node)
      },
    },
    createElement() {
      const node = {
        dataset: {},
        textContent: '',
        remove() {
          const index = styles.indexOf(node)
          if (index >= 0) styles.splice(index, 1)
        },
      }
      return node
    },
  }
  const disposers = []
  const ctx = {
    effect(setup) {
      const dispose = setup()
      disposers.push(dispose)
      return dispose
    },
  }

  installArtifactInteractiveStyle(ctx, doc)
  installArtifactInteractiveStyle(ctx, doc)
  assert.equal(styles.length, 1, 'mounting twice reuses one style tag')
  assert.equal(styles[0].dataset.chatecnuArtifactUxCount, '2')

  disposers[0]()
  disposers[0]()
  assert.equal(styles.length, 1, 'duplicate dispose call must be idempotent while second effect is active')
  assert.equal(styles[0].dataset.chatecnuArtifactUxCount, '1')

  disposers[1]()
  disposers[1]()
  assert.equal(styles.length, 0, 'style is removed once all effects dispose')
})

test('late desktop injection, hot replacement and disposal invalidate the previous actions', async () => {
  let mount, injectedProps
  const rootEffects = []
  installSidebarPreview({
    get(name) {
      if (name === 'sidebarRight') return { openResource() {} }
      if (name === 'sidebarRightTabs') return { register() { return () => {} } }
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['remote.desktopFiles', 'remote.workspaceFiles', 'sessions'])
      mount = callback
    },
    effect(fn) { rootEffects.push(fn()) },
    slots: {
      inject(_name, fn) { fn() },
      register(def) { injectedProps = def.inject(); return () => {} },
    },
  }, { previewFile: async () => ({}), revealFile: async () => {} })
  const store = injectedProps.openFileStore
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications += 1 })
  assert.equal(store.getSnapshot(), undefined)
  const f = desktopFixture()
  const effects = []
  const activate = () => mount({ get: f.scope.get, effect(fn) { effects.push(fn()) } })
  const resolve = () => store.getSnapshot()('owner', 'media/clip.mp4', f.tab.signal)
  activate()
  const old = await resolve()
  activate()
  effects[0]()
  await assert.rejects(old(), { name: 'AbortError' })
  const current = await resolve()
  effects[1]()
  await assert.rejects(current(), { name: 'AbortError' })
  assert.deepEqual(f.opens, [])
  assert.equal(store.getSnapshot(), undefined)
  assert.equal(notifications, 3)
  unsubscribe()
  for (const dispose of rootEffects) dispose?.()
})

test('a successful media read and a failed decoder share the verified action, hidden on navigation or denial', async () => {
  const f = desktopFixture()
  const tab = { contentId: 'session://owner/media%2Fclip.mp4', navigation: { revision: 1 }, signal: f.tab.signal }
  const effects = []
  const preview = { name: 'clip.mp4', encoding: 'url', mime: 'video/mp4', data: 'stream-url' }
  const state = []
  const resolver = createSessionOpenFileResolver(f.scope, new AbortController().signal)
  const render = (errorCode) => {
    globalThis.__testStateSequence = state
    globalThis.__testStateIndex = 0
    effects.length = 0
    return ArtifactTab({
      useTabInfo: () => ({ tab }),
      previewFile: async () => {
        if (errorCode) throw Object.assign(new Error('preview failed'), { code: errorCode })
        return preview
      },
      revealFile: async () => {},
      openFileStore: { getSnapshot: () => resolver },
    })
  }
  const load = async code => {
    render(code)
    effects[0]()
    await Promise.resolve()
    render(code)
    const cleanup = effects[1]()
    await new Promise(resolve => setImmediate(resolve))
    return { tree: render(code), cleanup }
  }
  const buttons = tree => findAll(tree, n => n.type === 'button').map(n => n.children.join(''))
  globalThis.__testEffects = effects
  try {
    const { tree, cleanup } = await load()
    assert.deepEqual(buttons(tree), ['定位', '打开', '刷新'])
    const props = findAll(tree, node => node.type === MediaPreviewContent)[0].props
    assert.equal(props.onOpen, findAll(tree, n => n.type === 'button')[1].props.onClick)
    const playerState = []
    globalThis.__testStateSequence = playerState
    globalThis.__testStateIndex = 0
    findAll(MediaPreviewContent(props), n => n.type === 'video')[0].props.onError()
    globalThis.__testStateIndex = 0
    const recovery = MediaPreviewContent(props)
    assert.deepEqual(buttons(recovery), ['重试', '使用本机应用打开', '在文件夹中显示'])
    await findAll(recovery, n => n.type === 'button')[1].props.onClick()
    assert.deepEqual(f.opens, [{ path: f.stat.absolutePath }])
    globalThis.__testStateIndex = 0
    assert.doesNotMatch(playerState[0], /本机应用|下载/)
    assert.deepEqual(buttons(MediaPreviewContent({ ...props, onOpen: undefined })), ['重试', '在文件夹中显示'])
    tab.navigation.revision++
    assert.deepEqual(buttons(render()), ['定位', '刷新'])
    cleanup()
    await props.onOpen()
    assert.equal(f.opens.length, 1, 'unmounted action must be inert')
    const transport = await load('ARTIFACT_PREVIEW_TRANSPORT_UNAVAILABLE')
    assert.ok(buttons(transport.tree).includes('使用本机应用打开'))
    transport.cleanup()
    const stats = f.stats.length
    const denied = await load('ARTIFACT_PREVIEW_OUTSIDE_WORKSPACE')
    assert.deepEqual(buttons(denied.tree), ['定位', '刷新', '重试', '在文件夹中显示'])
    assert.equal(f.stats.length, stats, 'no stat after a rejected preview')
    f.desktop.canOpen = async () => ({ ok: true, value: false })
    assert.deepEqual(buttons((await load()).tree), ['定位', '刷新'])
  } finally {
    delete globalThis.__testEffects
    delete globalThis.__testStateSequence
    delete globalThis.__testStateIndex
  }
})
