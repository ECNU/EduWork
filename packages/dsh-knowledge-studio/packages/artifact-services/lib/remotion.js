/** Shared rendering backend for structured templates and editable projects. */
import { lstatSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

let bundleTail = Promise.resolve()

function serializeBundle(task) {
  const run = bundleTail.then(task, task)
  bundleTail = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Collect explicit absolute module search roots strictly inside the managed
 * media `node_modules` tree (so nested dependencies like `@remotion/studio/node_modules/zod`
 * resolve without opening relative `'node_modules'` lookup to parent DSH or user workspaces).
 */
export function managedModuleRoots(nodeModules) {
  if (typeof nodeModules !== 'string' || !isAbsolute(nodeModules)) {
    throw new Error('Managed media node_modules root must be an absolute path.')
  }
  const roots = [nodeModules]
  const visit = (dir, depth) => {
    if (depth > 2) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
      throw error
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (entry.name.startsWith('@')) {
        visit(child, depth)
        continue
      }
      const nested = join(child, 'node_modules')
      try {
        if (lstatSync(nested).isDirectory()) {
          roots.push(nested)
          visit(nested, depth + 1)
        }
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      }
    }
  }
  visit(nodeModules, 0)
  return roots
}

// Without a callback, selection keeps the public one-shot API and owns no browser.
export async function prepareComposition({entryPoint, outDir, publicDir, rootDir, inputProps, id, runtime, enableCaching=true, onProgress=()=>{}, signal=runtime?.signal}, render) {
  const serveUrl = await serializeBundle(async () => {
    signal?.throwIfAborted()
    const previousCwd = process.cwd()
    const previousEsbuild = process.env.ESBUILD_BINARY_PATH
    const setEsbuild = Boolean(runtime?.esbuildBinaryPath && previousEsbuild === undefined)
    if (setEsbuild) process.env.ESBUILD_BINARY_PATH = runtime.esbuildBinaryPath
    try {
      // Load @remotion/bundler after ESBUILD_BINARY_PATH is set because esbuild
      // caches the override at initial module evaluation.
      const bundler = runtime?.managedRequire ? runtime.managedRequire('@remotion/bundler') : await import('@remotion/bundler')
      const moduleRoots = runtime?.nodeModules ? managedModuleRoots(runtime.nodeModules) : undefined
      return await bundler.bundle({entryPoint,enableCaching,...(outDir?{outDir}:{}),...(publicDir?{publicDir}:{}),...(rootDir?{rootDir}:{}),onProgress:percent=>onProgress('bundle',percent),
        ...(moduleRoots?{webpackOverride:configuration=>({...configuration,
          resolve:{...configuration.resolve,modules:moduleRoots,symlinks:false},
          resolveLoader:{...configuration.resolveLoader,modules:[runtime.nodeModules],symlinks:false}})}:{})})
    } finally {
      if (setEsbuild) delete process.env.ESBUILD_BINARY_PATH
      if (process.cwd() !== previousCwd) {
        try { process.chdir(previousCwd) } catch { /* Best-effort restore if previous cwd vanished. */ }
      }
    }
  })
  const renderer = runtime?.managedRequire ? runtime.managedRequire('@remotion/renderer') : await import('@remotion/renderer')
  const options = {serveUrl, inputProps}
  if (runtime?.browserExecutable) options.browserExecutable = runtime.browserExecutable
  if (runtime?.binariesDirectory) options.binariesDirectory = runtime.binariesDirectory
  signal?.throwIfAborted()
  // Match Remotion's default still and video scale even on high-DPI desktops.
  const browser = render ? await renderer.openBrowser('chrome', {
    browserExecutable: options.browserExecutable, forceDeviceScaleFactor: 1,
  }) : undefined
  let completed = false
  try {
    if (browser) options.puppeteerInstance = browser
    signal?.throwIfAborted()
    const composition = await renderer.selectComposition({...options, id})
    const prepared = {renderer, ...options, composition}
    signal?.throwIfAborted()
    const result = render ? await render(prepared) : prepared
    completed = true
    return result
  } finally {
    if (browser && !completed) {
      // Remotion 4.0.520 can still be closing a failed page when selection rejects.
      try {
        await Promise.allSettled((await browser.pages()).map(page => page.close()))
      } catch { /* Still close the browser if page enumeration failed. */ }
    }
    try {
      await browser?.close({silent: true})
    } catch (error) {
      if (completed) throw error
    }
  }
}

async function renderWithSignal({renderer, ...options}, signal, render) {
  signal?.throwIfAborted()
  const {cancelSignal, cancel} = renderer.makeCancelSignal()
  signal?.addEventListener('abort', cancel, {once: true})
  try {
    await render({...options, cancelSignal})
    signal?.throwIfAborted()
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export async function renderComposition(prepared,{output,format='mp4',signal,onProgress=()=>{},concurrency=2}) {
  await renderWithSignal(prepared, signal, options => prepared.renderer.renderMedia({
    ...options,outputLocation:output,codec:format==='wav'?'wav':'h264',
    ...(format==='mp4'?{audioCodec:'aac'}:{}),concurrency,onProgress:({progress})=>onProgress('render',progress*100)
  }))
}

export async function renderFrame(prepared,{output,frame,signal}) {
  await renderWithSignal(prepared, signal, options => prepared.renderer.renderStill({...options,output,frame,imageFormat:'png'}))
}

export async function renderReviewFrames(prepared, {outputs, signal, onProgress}) {
  // A short timeline or a custom cover can put multiple outputs on the same frame.
  const frames = [...new Set(outputs.map(({frame}) => frame))]
  await renderWithSignal(prepared, signal, options => prepared.renderer.renderFrames({
    ...options, frames, muted: true, imageFormat: 'png', outputDir: null, concurrency: 1,
    onStart: () => onProgress(0),
    onFrameUpdate: count => onProgress(Math.round(count * 100 / frames.length)),
    onFrameBuffer: (buffer, frame) => {
      signal?.throwIfAborted()
      for (const target of outputs) {
        if (target.frame === frame) writeFileSync(target.output, buffer, {flag: 'wx'})
      }
    },
  }))
}
