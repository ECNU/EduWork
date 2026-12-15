import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react') return { url: 'virtual:react-stub', shortCircuit: true }
    if (specifier === 'react-dom') return { url: 'virtual:empty-stub', shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-util-workspace-path') return { url: 'virtual:workspace-path-stub', shortCircuit: true }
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
          export function useEffect() {}
          export function useSyncExternalStore(_sub, getSnap) { return getSnap() }
          export function useRef(initial) { return { current: initial } }
          export function useState(initial) {
            const value = typeof initial === 'function' ? initial() : initial
            if (Array.isArray(globalThis.__testStateSequence)) {
              const idx = globalThis.__testStateIndex ?? 0
              globalThis.__testStateIndex = idx + 1
              const next = idx < globalThis.__testStateSequence.length ? globalThis.__testStateSequence[idx] : value
              return [next, () => {}]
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
    if (url === 'virtual:workspace-path-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function sessionFileAddress(sessionId, path) {
            return 'session://' + encodeURIComponent(sessionId) + '/' + encodeURIComponent(path)
          }
          export function parseFileAddress(address) {
            if (typeof address !== 'string' || !address.startsWith('session://')) return null
            const rest = address.slice('session://'.length)
            const slash = rest.indexOf('/')
            if (slash <= 0) return null
            return { scope: 'session', sessionId: decodeURIComponent(rest.slice(0, slash)), path: decodeURIComponent(rest.slice(slash + 1)) }
          }
        `,
      }
    }
    return next(url, context)
  },
})

const { ArtifactTab, artifactTabDefinition, createSessionOpenFile, formatPreviewError, MediaPreviewContent, installSidebarPreview, observeSessionOpenFile } = await import('../src/client/sidebar-preview.js')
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

test('createSessionOpenFile reuses official session.openWorkspacePath while enforcing workspace containment', async () => {
  assert.equal(createSessionOpenFile({}), undefined)
  assert.equal(createSessionOpenFile({ remote: { session: {} }, get: () => undefined }), undefined)

  const calls = []
  const openFile = createSessionOpenFile({
    remote: {
      session: {
        async openWorkspacePath(request) {
          calls.push(request)
          return request.path.endsWith('denied.mp4')
            ? { ok: false, error: { message: 'native opener unavailable' } }
            : { ok: true }
        },
      },
    },
    get(name) {
      if (name !== 'sessions') return undefined
      return {
        list: {
          getSnapshot: () => ({ byId: { 'session-1': { cwd: '/workspace/demo' } } }),
        },
      }
    },
  })
  assert.equal(typeof openFile, 'function')
  await openFile('session-1', 'outputs/talk.mp4')
  assert.deepEqual(calls, [{ path: '/workspace/demo/outputs/talk.mp4' }])

  await assert.rejects(openFile('session-1', '../outside.mp4'), /当前工作区内/)
  await assert.rejects(openFile('missing-session', 'outputs/talk.mp4'), /工作区/)
  await assert.rejects(openFile('session-1', 'outputs/denied.mp4'), /native opener unavailable/)
  assert.equal(calls.length, 2)
})

test('createSessionOpenFile reads remote.session via ctx.get without triggering Cordis uninjected property throw', async () => {
  const strictRemote = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'session') throw new Error('cannot get property "remote.session" without inject')
      return undefined
    },
  })
  // When remote.session is unavailable, strict Cordis proxy must degrade to undefined without throwing (with or without ctx.get).
  assert.equal(createSessionOpenFile({ remote: strictRemote, get: () => undefined }), undefined)
  assert.equal(createSessionOpenFile({ remote: strictRemote }), undefined)

  // When remote.session is available via ctx.get('remote.session'), never touch ctx.remote.session directly.
  const calls = []
  const openFile = createSessionOpenFile({
    remote: strictRemote,
    get(name) {
      if (name === 'remote.session') {
        return {
          async openWorkspacePath(request) {
            calls.push(request)
            return { ok: true }
          },
        }
      }
      if (name === 'sessions') {
        return { list: { getSnapshot: () => ({ byId: { 'session-cordis': { cwd: '/workspace/cordis' } } }) } }
      }
      return undefined
    },
  })
  assert.equal(typeof openFile, 'function')
  await openFile('session-cordis', 'audio/clip.wav')
  assert.deepEqual(calls, [{ path: '/workspace/cordis/audio/clip.wav' }])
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
  assert.equal(formatPreviewError(tooLarge, 'zh'), '文件超过 2 MB 内联预览上限，请改用本机应用打开。')
  assert.equal(formatPreviewError(tooLarge, 'en'), 'File exceeds the 2 MB inline preview limit; use Open with app instead.')

  // Legacy uncoded English backend message still localizes in zh UI without leaking raw English.
  assert.equal(
    formatPreviewError(new Error('this file type does not support inline preview yet; use Open instead'), 'zh'),
    '当前文件类型暂不支持内联预览，请改用本机应用打开。',
  )
  assert.equal(
    formatPreviewError({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE' }, 'en'),
    'This file type does not support inline preview; use Open with app instead.',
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
      { error: '当前文件类型暂不支持内联预览，请改用本机应用打开。' },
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

test('observeSessionOpenFile reacts to late remote.session/sessions activation and disposal without blocking mount', async () => {
  const pendingInjects = []
  let injectedProps
  const rootEffects = []
  const ctx = {
    get(name) {
      if (name === 'sidebarRight') return { openResource() {} }
      if (name === 'sidebarRightTabs') return { register() { return () => {} } }
      return undefined
    },
    inject(deps, callback) {
      pendingInjects.push({ deps, callback })
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') rootEffects.push(dispose)
      return dispose
    },
    slots: {
      inject(_name, fn) { fn() },
      register(def) { injectedProps = def.inject(); return () => {} },
    },
  }
  const installed = installSidebarPreview(ctx, { previewFile: async () => ({}), revealFile: async () => {} })
  assert.equal(typeof installed, 'function')
  assert.equal(pendingInjects.length, 1)
  assert.deepEqual(pendingInjects[0].deps, ['remote.session', 'sessions'])
  const store = injectedProps.openFileStore
  assert.equal(store.getSnapshot(), undefined, 'openFile starts undefined while remote.session/sessions are pending')

  const tab = {
    contentId: 'session://s-late/media%2Fclip.mp4',
    navigation: { revision: 1 },
    signal: { aborted: false },
    actions: { openResource() {} },
  }
  const renderHeaderLabels = () => {
    globalThis.__testStateIndex = 0
    globalThis.__testStateSequence = [
      { preview: { encoding: 'url', mime: 'video/mp4', name: 'clip.mp4', data: '/api/artifactPreview/file?token=t' } },
      0,
      '',
      null,
    ]
    const tree = ArtifactTab({
      useTabInfo: () => ({ tab }),
      previewFile: async () => ({}),
      revealFile: async () => {},
      openFileStore: store,
    })
    return findAll(tree, n => n.type === 'button').map(b => b.children.join(''))
  }

  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications += 1 })
  try {
    assert.deepEqual(renderHeaderLabels(), ['定位', '刷新'], 'ArtifactTab mounts immediately without 打开 while opener is unavailable')

    // Late activation of remote.session + sessions
    const calls = []
    const innerEffects = []
    pendingInjects[0].callback({
      get(name) {
        if (name === 'remote.session') {
          return {
            async openWorkspacePath(request) {
              calls.push(request)
              return { ok: true }
            },
          }
        }
        if (name === 'sessions') {
          return { list: { getSnapshot: () => ({ byId: { 's-late': { cwd: '/workspace/late' } } }) } }
        }
        return undefined
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') innerEffects.push(dispose)
        return dispose
      },
    })
    assert.equal(notifications, 1)
    assert.equal(typeof store.getSnapshot(), 'function')
    assert.deepEqual(renderHeaderLabels(), ['定位', '打开', '刷新'], 'late activation exposes 打开 button')
    await store.getSnapshot()('s-late', 'media/clip.mp4')
    assert.deepEqual(calls, [{ path: '/workspace/late/media/clip.mp4' }])

    // Unloading remote.session/sessions clears opener and hides 打开
    assert.equal(innerEffects.length, 1)
    innerEffects[0]()
    assert.equal(notifications, 2)
    assert.equal(store.getSnapshot(), undefined)
    assert.deepEqual(renderHeaderLabels(), ['定位', '刷新'], 'disposal clears dead 打开 button')
  } finally {
    unsubscribe()
    delete globalThis.__testStateSequence
    delete globalThis.__testStateIndex
    for (const dispose of rootEffects) dispose()
  }
})
