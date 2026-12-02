import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react') return { url: 'virtual:react-stub', shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-util-workspace-path') return { url: 'virtual:workspace-path-stub', shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:react-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const React = {
            createElement(type, props, ...children) {
              return { type, props: props || {}, children: children.flat(Infinity).filter(v => v !== false && v !== null && v !== undefined) }
            },
          }
          export default React
          export function useEffect() {}
          export function useState(initial) {
            const value = typeof initial === 'function' ? initial() : initial
            return [globalThis.__testStateOverride ?? value, () => {}]
          }
        `,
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

const { artifactTabDefinition, createSessionOpenFile, MediaPreviewContent, installSidebarPreview } = await import('../src/client/sidebar-preview.js')
test.after(() => {
  delete globalThis.__testStateOverride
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
  // When remote.session is unavailable, strict Cordis proxy must degrade to undefined without throwing.
  assert.equal(createSessionOpenFile({ remote: strictRemote, get: () => undefined }), undefined)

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
