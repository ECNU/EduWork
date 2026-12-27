import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asarUnpackedPath } from '../packages/artifact-services/lib/asar-path.js'
import { managedModuleRoots, prepareComposition } from '../packages/artifact-services/lib/remotion.js'
import { renderMedia } from '../packages/artifact-services/lib/media.js'

test('asarUnpackedPath maps innermost archive root and stays idempotent even with outer app.asar directories', () => {
  const nested = 'D:\\Apps\\app.asar\\EduWork\\resources\\product\\app.asar\\dsh\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  const mapped = asarUnpackedPath(nested)
  assert.equal(
    mapped,
    'D:\\Apps\\app.asar\\EduWork\\resources\\product\\app.asar.unpacked\\dsh\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py',
  )
  // Idempotent on second call (must not rewrite outer D:\Apps\app.asar).
  assert.equal(asarUnpackedPath(mapped), mapped)
  // Loose install inside a parent directory named app.asar or app.asar/dsh must remain untouched.
  const looseUnderAsarParent = 'D:\\app.asar\\EduWork\\resources\\product\\d\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  assert.equal(asarUnpackedPath(looseUnderAsarParent), looseUnderAsarParent)
  const looseUnderAsarDshParent = 'D:\\app.asar\\dsh\\EduWork\\resources\\product\\d\\node_modules\\@eduwork\\dsh-artifact-services\\python\\runner.py'
  assert.equal(asarUnpackedPath(looseUnderAsarDshParent), looseUnderAsarDshParent)
  // Double-nested app.asar/dsh only rewrites the innermost archive segment and stays idempotent.
  const doubleNested = 'D:\\app.asar\\dsh\\EduWork\\resources\\product\\app.asar\\dsh\\node_modules\\pkg\\bin.exe'
  const doubleMapped = asarUnpackedPath(doubleNested)
  assert.equal(doubleMapped, 'D:\\app.asar\\dsh\\EduWork\\resources\\product\\app.asar.unpacked\\dsh\\node_modules\\pkg\\bin.exe')
  assert.equal(asarUnpackedPath(doubleMapped), doubleMapped)
  // Upstream-style resources/app.asar/node_modules/... is also supported.
  assert.equal(
    asarUnpackedPath('/opt/app.asar/node_modules/esbuild/bin/esbuild'),
    '/opt/app.asar.unpacked/node_modules/esbuild/bin/esbuild',
  )
})

test('prepareComposition sets ESBUILD_BINARY_PATH before requiring bundler, serializes bundle() and restores cwd on error', async t => {
  const prev = process.env.ESBUILD_BINARY_PATH
  const origCwd = process.cwd()
  delete process.env.ESBUILD_BINARY_PATH
  const work = await mkdtemp(join(tmpdir(), 'artifact-remotion-serial-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const dirA = await realpath(join(work, 'a'))
    .catch(async () => { await mkdir(join(work, 'a'), { recursive: true }); return realpath(join(work, 'a')) })
  const dirB = await realpath(join(work, 'b'))
    .catch(async () => { await mkdir(join(work, 'b'), { recursive: true }); return realpath(join(work, 'b')) })

  const events = []
  const envAtRequire = []
  let activeBundles = 0
  let maxConcurrentBundles = 0
  let callIndex = 0
  const managedModules = join(work, 'managed-node-modules')
  const runtime = {
    nodeModules: managedModules,
    binariesDirectory: join(work, 'compositor-bin'),
    esbuildBinaryPath: join(work, 'esbuild-bin'),
    managedRequire: name => {
      if (name === '@remotion/bundler') {
        envAtRequire.push(process.env.ESBUILD_BINARY_PATH)
        return {
          bundle: async options => {
            const index = ++callIndex
            const overridden = options.webpackOverride({ resolve: {}, resolveLoader: {} })
            assert.deepEqual(overridden.resolve.modules, [runtime.nodeModules])
            assert.deepEqual(overridden.resolveLoader.modules, [runtime.nodeModules])
            activeBundles += 1
            maxConcurrentBundles = Math.max(maxConcurrentBundles, activeBundles)
            events.push(`start-${index}`)
            try {
              process.chdir(options.rootDir)
              await new Promise(resolve => setTimeout(resolve, 25))
              if (index === 1) throw new Error('simulated early bundle failure')
              events.push(`end-${index}`)
              return `serve-${index}`
            } finally {
              activeBundles -= 1
            }
          },
        }
      }
      return {
        selectComposition: async options => ({ id: options.id, binariesDirectory: options.binariesDirectory }),
      }
    },
  }
  try {
    const p1 = prepareComposition({ entryPoint: join(dirA, 'src/index.ts'), rootDir: dirA, id: 'EcnuVideo', runtime })
    const p2 = prepareComposition({ entryPoint: join(dirB, 'src/index.ts'), rootDir: dirB, id: 'EcnuVideo', runtime })
    await assert.rejects(p1, /simulated early bundle failure/)
    const prepared = await p2
    assert.equal(maxConcurrentBundles, 1, 'bundle() calls must be serialized')
    assert.deepEqual(events, ['start-1', 'start-2', 'end-2'])
    assert.deepEqual(envAtRequire, [runtime.esbuildBinaryPath, runtime.esbuildBinaryPath], 'ESBUILD_BINARY_PATH must be set BEFORE requiring @remotion/bundler')
    assert.equal(process.env.ESBUILD_BINARY_PATH, undefined)
    assert.equal(process.cwd(), origCwd, 'process.cwd() must be restored even after a failed bundle')
    assert.equal(prepared.binariesDirectory, runtime.binariesDirectory)
  } finally {
    if (process.cwd() !== origCwd) process.chdir(origCwd)
    if (prev !== undefined) process.env.ESBUILD_BINARY_PATH = prev
    else delete process.env.ESBUILD_BINARY_PATH
  }
})

test('renderMedia passes a physical rootDir inside the render output directory to bundler', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'artifact-asar-rootdir-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bundleCalls = []
  const renderer = {
    openBrowser: async () => ({close: async () => {}}),
    selectComposition: async () => ({}),
    makeCancelSignal: () => ({ cancelSignal: () => {}, cancel: () => {} }),
    renderMedia: async () => {},
  }
  const runtime = {
    managedRequire: name => name === '@remotion/bundler'
      ? { bundle: async options => { bundleCalls.push(options); return 'serve-url' } }
      : renderer,
  }
  await renderMedia(
    { id: 'asar-root', kind: 'video', title: 'Synthetic', segments: [{ heading: 'A', bullets: ['B'], narration: '' }], options: { narration: 'off', subtitles: 'off' } },
    directory,
    undefined,
    () => {},
    undefined,
    { runtime },
  )
  assert.equal(bundleCalls.length, 1)
  assert.equal(bundleCalls[0].rootDir, directory)
})

test('managedModuleRoots includes nested managed node_modules without opening parent DSH or user workspace lookup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-module-roots-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshRootModules = join(root, 'd/node_modules')
  const managedModules = join(dshRootModules, '@eduwork/node_modules')
  const studioNested = join(managedModules, '@remotion/studio/node_modules')
  const userWorkspaceModules = join(root, 'workspace/node_modules')
  await mkdir(join(dshRootModules, 'react'), { recursive: true })
  await mkdir(join(managedModules, 'react'), { recursive: true })
  await mkdir(join(studioNested, 'zod'), { recursive: true })
  await mkdir(join(userWorkspaceModules, 'workspace-only'), { recursive: true })
  await writeFile(join(studioNested, 'zod/package.json'), '{"name":"zod","version":"4.4.3"}')

  const roots = managedModuleRoots(managedModules)
  assert.deepEqual(roots, [managedModules, studioNested])
  assert.equal(roots.includes('node_modules'), false)
  assert.equal(roots.includes(dshRootModules), false)
  assert.equal(roots.includes(userWorkspaceModules), false)
  assert.throws(() => managedModuleRoots('node_modules'), /absolute/i)
})
