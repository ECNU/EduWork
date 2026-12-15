import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/client/file-preview.ts', import.meta.url))
const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
  platform: 'node',
})
const {
  STUDIO_FILE_ERROR_CODES,
  formatStudioFileError,
  openStudioFilePreview,
  openStudioNativeFile,
  resolveStudioPath,
  unwrapStudioResult,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'),
)

const localeEntry = fileURLToPath(new URL('../src/client/locale.ts', import.meta.url))
const bundledLocale = await build({
  entryPoints: [localeEntry],
  bundle: true,
  write: false,
  format: 'esm',
  target: 'es2022',
  platform: 'node',
  plugins: [{
    name: 'stub-react',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }))
      pluginBuild.onLoad({ filter: /^react$/, namespace: 'stub' }, () => ({
        contents: 'export const createContext = v => ({ _v: v }); export const useContext = () => null;',
        loader: 'js',
      }))
    },
  }],
})
const { dictionaries } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundledLocale.outputFiles[0].text).toString('base64'),
)

test('resolveStudioPath keeps relative paths inside workspace, preserves valid absolute export paths, and rejects absolute traversal', () => {
  assert.equal(resolveStudioPath('/workspace/demo', '资料/规则.md'), '/workspace/demo/资料/规则.md')
  assert.equal(resolveStudioPath('/workspace/demo/', './sub/note.md'), '/workspace/demo/sub/note.md')
  assert.equal(resolveStudioPath('/workspace/demo', '/exports/artifact_1/report.docx'), '/exports/artifact_1/report.docx')
  assert.equal(resolveStudioPath('/workspace/demo', '/var/studio/exports/media_7/lecture.mp4'), '/var/studio/exports/media_7/lecture.mp4')
  assert.equal(resolveStudioPath('C:\\work', 'C:\\saved exports\\中文 #50%.pptx'), 'C:\\saved exports\\中文 #50%.pptx')
  assert.throws(() => resolveStudioPath('', 'notes.md'), /workspace/)
  assert.throws(() => resolveStudioPath('/workspace/demo', '../secret.md'), /inside the current workspace/)
  assert.throws(() => resolveStudioPath('/workspace/demo', ''), /saved file/)
  assert.throws(() => resolveStudioPath('/workspace/demo', '/exports/../etc/passwd'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('/workspace/demo', '/exports/artifact_1/..'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('C:\\work', 'C:\\saved exports\\..\\secret.pptx'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('C:\\work', 'C:/saved/../secret.mp4'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('C:\\work', 'C:..\\secret.docx'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('C:\\work', 'D:secret.docx'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('/workspace/demo', '\\\\evil\\share\\payload.docx'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('C:\\work', '\\etc\\passwd'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
  assert.throws(() => resolveStudioPath('/workspace/demo', '//evil/share/payload.docx'), err => err.code === STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL)
})

test('unwrapStudioResult preserves error code and details for formatStudioFileError localization', async () => {
  assert.equal(await unwrapStudioResult(Promise.resolve({ ok: true, value: 'ok' })), 'ok')
  const tZh = key => dictionaries.zh[key] ?? key
  await assert.rejects(
    unwrapStudioResult(Promise.resolve({
      ok: false,
      error: { code: 'ARTIFACT_PREVIEW_TOO_LARGE', message: 'custom backend message', details: { limitMB: 16 } },
    })),
    err => {
      assert.equal(err.code, 'ARTIFACT_PREVIEW_TOO_LARGE')
      assert.deepEqual(err.details, { limitMB: 16 })
      assert.equal(formatStudioFileError(err, tZh), dictionaries.zh.errPreviewTooLarge)
      return true
    },
  )
})

test('openStudioNativeFile handles Studio media exports and workspace files for open and reveal', async () => {
  const requests = []
  const session = {
    async openWorkspacePath(request) {
      requests.push(request)
      if (request.path.includes('blocked')) return { ok: false, error: { message: 'remote session cannot open desktop apps' } }
      if (request.path.includes('generic-fail')) return { ok: false, error: {} }
      return { ok: true }
    },
  }
  const remote = { session }
  await openStudioNativeFile(remote, '/workspace/demo', 'notes/source.md')
  await openStudioNativeFile(remote, '/workspace/demo', '/exports/a1/slides.pptx', 'reveal')
  await openStudioNativeFile(remote, '/workspace/demo', '/studio-data/exports/media-9/overview.mp4')
  await openStudioNativeFile(remote, '/workspace/demo', '/studio-data/exports/media-9/overview.mp4', 'reveal')
  await openStudioNativeFile(remote, '/workspace/demo', '/studio-data/exports/media-10/podcast.wav')
  await openStudioNativeFile(remote, '/workspace/demo', '/studio-data/exports/media-10/podcast.wav', 'reveal')
  assert.deepEqual(requests, [
    { path: '/workspace/demo/notes/source.md' },
    { path: '/exports/a1/slides.pptx', action: 'reveal' },
    { path: '/studio-data/exports/media-9/overview.mp4' },
    { path: '/studio-data/exports/media-9/overview.mp4', action: 'reveal' },
    { path: '/studio-data/exports/media-10/podcast.wav' },
    { path: '/studio-data/exports/media-10/podcast.wav', action: 'reveal' },
  ])
  await assert.rejects(openStudioNativeFile(remote, '/workspace/demo', 'blocked.docx'), /remote session cannot open desktop apps/)
  await assert.rejects(
    openStudioNativeFile(remote, '/workspace/demo', 'generic-fail.mp4', 'reveal'),
    err => err.code === STUDIO_FILE_ERROR_CODES.REVEAL_FAILED,
  )
})

test('formatStudioFileError localizes structured codes into zh and en without leaking raw English limit alerts in zh', () => {
  const tZh = key => dictionaries.zh[key] ?? key
  const tEn = key => dictionaries.en[key] ?? key
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.FILE_MISSING }, tZh), dictionaries.zh.errFileMissing)
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.FILE_MISSING }, tEn), dictionaries.en.errFileMissing)
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.WORKSPACE_MISSING }, tZh), dictionaries.zh.noWorkspace)
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.WORKSPACE_MISSING }, tEn), dictionaries.en.noWorkspace)
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL }, tZh), dictionaries.zh.errPathInvalid)
  assert.equal(formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.PATH_TRAVERSAL }, tEn), dictionaries.en.errPathInvalid)
  assert.equal(
    formatStudioFileError(new Error('file exceeds the 16 MB inline preview limit; use Open instead'), tZh),
    dictionaries.zh.errPreviewTooLarge,
  )
  assert.equal(
    formatStudioFileError({ code: 'ARTIFACT_PREVIEW_UNSUPPORTED_TYPE' }, tZh),
    dictionaries.zh.errPreviewUnsupported,
  )
  assert.equal(
    formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.OPEN_FAILED, message: 'Failed to open workspace file' }, tZh),
    dictionaries.zh.errOpenFailed,
  )
  assert.equal(
    formatStudioFileError({ code: STUDIO_FILE_ERROR_CODES.REVEAL_FAILED, message: 'Failed to reveal workspace file' }, tEn),
    dictionaries.en.errRevealFailed,
  )
})

test('openStudioFilePreview requires owning session and saved path', () => {
  const addresses = []
  openStudioFilePreview({ openResource: address => addresses.push(address) }, 'session-9', 'C:/saved exports/中文 #50%.docx')
  assert.equal(addresses.length, 1)
  assert.match(addresses[0], /session-9/)
  assert.throws(() => openStudioFilePreview({ openResource() {} }, '', 'a.docx'), /Session/)
  assert.throws(() => openStudioFilePreview({ openResource() {} }, 'session-9', ''), /saved file/)
})

test('SavedFilePreview and MediaPreview track per-button busyAction and wire Studio media export open/reveal', async () => {
  const studioEntry = fileURLToPath(new URL('../src/client/StudioArtifact.tsx', import.meta.url))
  const bundledStudio = await build({
    entryPoints: [studioEntry],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'node',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    tsconfigRaw: '{"compilerOptions":{"jsx":"react"}}',
    plugins: [{
      name: 'stub-ui-deps',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(react|react-markdown|remark-gfm|@eduwork\/dsh-artifact-services\/office-preview-client)$/ }, args => ({
          path: args.path,
          namespace: 'stub',
        }))
        pluginBuild.onLoad({ filter: /^react$/, namespace: 'stub' }, () => ({
          contents: `
            const React = {
              memo: component => component,
              Fragment: Symbol('Fragment'),
              createContext(defaultValue) { return { _defaultValue: defaultValue } },
              createElement(type, props, ...children) {
                return { type, props: props || {}, children: children.flat(Infinity).filter(v => v !== false && v !== null && v !== undefined) }
              },
            }
            export default React
            export const createContext = React.createContext
            export function useContext() { return globalThis.__studioLocaleOverride ?? null }
            export function useEffect() {}
            export function useLayoutEffect() {}
            export function useMemo(fn) { return fn() }
            export function useRef(initial) { return { current: initial } }
            export function useState(initial) {
              const value = typeof initial === 'function' ? initial() : initial
              if (Array.isArray(globalThis.__studioStateSeq)) {
                const idx = globalThis.__studioStateIdx ?? 0
                globalThis.__studioStateIdx = idx + 1
                return [idx < globalThis.__studioStateSeq.length ? globalThis.__studioStateSeq[idx] : value, () => {}]
              }
              return [value, () => {}]
            }
          `,
          loader: 'js',
        }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export default function Stub() { return null }; export const mountOfficePreview = () => ({ destroy() {}, update() {} });',
          loader: 'js',
        }))
      },
    }],
  })
  const { SavedFilePreview, MediaPreview } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundledStudio.outputFiles[0].text).toString('base64'),
  )
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const tZh = key => dictionaries.zh[key] ?? key
  try {
    globalThis.__studioLocaleOverride = tZh

    // SavedFilePreview with busyAction = 'open': only open button displays busy label, preview keeps its normal label.
    globalThis.__studioStateIdx = 0
    globalThis.__studioStateSeq = ['open', '']
    const savedTree = SavedFilePreview({
      path: '/exports/a1/report.docx',
      format: 'docx',
      previewFile: async () => {},
      openFile: async () => {},
      revealFile: async () => {},
    })
    const savedBtns = findAll(savedTree, n => n.type === 'button')
    assert.deepEqual(savedBtns.map(b => b.children.join('')), ['打开文件预览 · DOCX', '正在打开…', '在文件夹中显示'])
    assert.equal(savedBtns.every(b => b.props.disabled === true), true)

    // MediaPreview for Studio media export wires openFile & revealFile on the exported path with per-button busyAction.
    const opened = []
    const revealed = []
    globalThis.__studioStateIdx = 0
    globalThis.__studioStateSeq = ['blob:video-preview', '', '', '', 'reveal', 0]
    const mediaTree = MediaPreview({
      id: 'artifact_media_1:1:/exports/media/video.mp4',
      format: 'mp4',
      path: '/exports/media/video.mp4',
      exportFile: async () => ({ data: '' }),
      openFile: async target => opened.push(target),
      revealFile: async target => revealed.push(target),
    })
    const mediaBtns = findAll(mediaTree, n => n.type === 'button')
    assert.deepEqual(mediaBtns.map(b => b.children.join('')), ['使用本机应用打开', '正在定位…'])
    assert.equal(mediaBtns[0].props.disabled, true)
    assert.equal(mediaBtns[1].props.disabled, true)
    await mediaBtns[0].props.onClick()
    await mediaBtns[1].props.onClick()
    assert.deepEqual(opened, ['/exports/media/video.mp4'])
    assert.deepEqual(revealed, ['/exports/media/video.mp4'])
  } finally {
    delete globalThis.__studioLocaleOverride
    delete globalThis.__studioStateSeq
    delete globalThis.__studioStateIdx
  }
})
