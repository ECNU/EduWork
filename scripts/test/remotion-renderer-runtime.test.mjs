import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { Socket, connect, createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInThisContext } from 'node:vm'
import { mediaEnvironmentRelativePath } from '../../dsh-host/dsh-compatibility.mjs'
import { patchRemotionRendererSource, remotionRendererPatch } from '../patch-remotion-renderer-runtime.mjs'

const product = process.env.EDUWORK_TEST_PRODUCT

async function rendererInput() {
  const identity = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  const { dshVersion, runtimePatches } = identity
  const scoped = dshVersion === '0.3.0-rc.4'
  const anchor = scoped ? 'd/node_modules/@eduwork/dsh-artifact-services/lib/runtime.js' : 'd/package.json'
  const requireRenderer = createRequire(join(product, anchor))
  const modules = join(product, 'd/node_modules')
  const renderer = join(modules, scoped ? '@eduwork/node_modules' : '', remotionRendererPatch.package)
  if (scoped) {
    const { verifyDesktopPatches } = await import('../dsh030/desktop-payload.mjs')
    await verifyDesktopPatches(modules, identity)
  }
  return { renderer, requireRenderer, runtimePatches }
}
// Windows Firewall silently drops connections to closed ports instead of refusing them.
const reach = (port, host) => new Promise(resolve => {
  const socket = connect({ port, host })
  socket.on('connect', () => { socket.destroy(); resolve('connected') })
  socket.on('error', error => resolve(error.code))
  socket.setTimeout(2000, () => { socket.destroy(); resolve('timeout') })
})

test('unreviewed renderer input is rejected before mutation', () => {
  assert.throws(() => patchRemotionRendererSource('dist/get-port.js', Buffer.from('unreviewed Remotion')), /input changed/)
})

test('the managed Studio environment loads the same renderer as the packaged plugin', {
  skip: !product && 'Set EDUWORK_TEST_PRODUCT to an assembled product',
}, async () => {
  const identity = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  const plugin = join(product, 'd/node_modules/@eduwork/dsh-artifact-services/lib/runtime.js')
  const { createMediaRuntime } = await import(pathToFileURL(plugin).href)
  // Dependency resolution checks the browser file but never launches it.
  const runtime = await createMediaRuntime({ environment: {
    DSH_MEDIA_NODE_ENV: join(product, mediaEnvironmentRelativePath(identity)),
    DSH_MEDIA_BROWSER: process.execPath,
  } })
  assert.equal(runtime.managedRequire.resolve(remotionRendererPatch.package),
    createRequire(plugin).resolve(remotionRendererPatch.package))
})

test('the packaged render server listens on loopback only', { skip: !product && 'Set EDUWORK_TEST_PRODUCT to an assembled product', timeout: 60_000 }, async t => {
  const { renderer, requireRenderer, runtimePatches } = await rendererInput()
  for (const file of Object.keys(remotionRendererPatch.files)) {
    const receipt = runtimePatches.find(row => row.id === remotionRendererPatch.id && row.file === file)
    assert.equal(createHash('sha256').update(await readFile(join(renderer, file))).digest('hex'), receipt.afterSHA256)
  }
  const { RenderInternals } = requireRenderer(remotionRendererPatch.package)
  const { host, hostsToTry } = RenderInternals.getPortConfig(false)
  assert.equal(host, '127.0.0.1')
  assert.ok(hostsToTry.every(address => ['::1', '127.0.0.1'].includes(address)), hostsToTry.join())

  // A listener on every interface still answers localhost, so its port stays taken.
  for (const wildcard of ['::', '0.0.0.0']) {
    const other = createServer().unref()
    await new Promise(resolve => other.listen({ port: 0, host: wildcard }, resolve))
    t.after(() => other.close())
    await assert.rejects(RenderInternals.getDesiredPort({ desiredPort: other.address().port, from: 3000, to: 3100, hostsToTry }), /not available/)
  }

  const bundle = await mkdtemp(join(tmpdir(), 'eduwork-render-server-'))
  t.after(() => rm(bundle, { recursive: true, force: true }))
  await writeFile(join(bundle, 'index.html'), 'render bundle')
  await writeFile(join(bundle, 'bundle.js'), '')
  const server = await RenderInternals.prepareServer({ webpackConfigOrServeUrl: bundle, port: null, remotionRoot: bundle,
    offthreadVideoThreads: 0, logLevel: 'error', indent: false, offthreadVideoCacheSizeInBytes: null, binariesDirectory: null,
    forceIPv4: false, sampleRate: 48000 })
  t.after(() => server.closeServer(true))
  assert.equal(await (await fetch(server.serveUrl)).text(), 'render bundle')
  // Link-local addresses need a zone to be reached at all.
  for (const { address } of Object.values(networkInterfaces()).flat().filter(row => !row.internal && !row.scopeid)) {
    assert.notEqual(await reach(server.offthreadPort, address), 'connected', address)
  }
})

test('a port probe that never gets an answer gives up and releases its socket', { skip: !product && 'Set EDUWORK_TEST_PRODUCT to an assembled product', timeout: 10_000 }, async () => {
  const { renderer } = await rendererInput()
  // Binding and closing succeed; the connection to port 3000 then neither connects nor fails.
  const sockets = []
  const net = {
    createServer: () => ({ unref() {}, on() {}, listen: (_, done) => setImmediate(done), close: done => setImmediate(done) }),
    connect: ({ port }) => {
      const socket = new Socket()
      sockets.push(socket)
      if (port !== 3000) setImmediate(() => socket.emit('error', new Error('ECONNREFUSED')))
      return socket
    },
  }
  const module = { exports: {} }
  const require = createRequire(join(renderer, 'dist/get-port.js'))
  runInThisContext(`(function (exports, require, module) {${await readFile(join(renderer, 'dist/get-port.js'), 'utf8')}\n})`)(
    module.exports, name => name === 'net' ? net : require(name), module)
  const { getDesiredPort } = module.exports
  const { port, unlockPort } = await getDesiredPort({ from: 3000, to: 3001, hostsToTry: ['127.0.0.1'] })
  unlockPort()
  assert.equal(port, 3001)
  assert.equal(sockets.length, 2)
  assert.ok(sockets.every(socket => socket.destroyed))
})

test('rc.4 assembly rejects a stale or incomplete Studio renderer receipt', {
  skip: !product && 'Set EDUWORK_TEST_PRODUCT to an assembled product',
}, async t => {
  const identity = JSON.parse(await readFile(join(product, 'assembly.json'), 'utf8'))
  const { dshVersion, runtimePatches } = identity
  if (dshVersion !== '0.3.0-rc.4') return t.skip('Scoped renderer only')
  const { verifyDesktopPatches } = await import('../dsh030/desktop-payload.mjs')
  const modules = join(product, 'd/node_modules')
  const verify = rows => verifyDesktopPatches(modules, { ...identity, runtimePatches: rows })
  await assert.rejects(verify([]), /renderer receipt/)
  await assert.rejects(verify([...runtimePatches, runtimePatches[0]]), /receipt/)
  await assert.rejects(verify(runtimePatches.slice(0, -1)), /receipt/)
  const wrong = structuredClone(runtimePatches)
  wrong[0].afterSHA256 = 'unreviewed'
  await assert.rejects(verify(wrong), /renderer receipt/)
})

test('Studio accepts an aliased build directory but rejects a renderer linked outside the product', async t => {
  const { verifyDevelopmentRenderer } = await import('../dsh030/product-inputs.mjs')
  const root = await mkdtemp(join(tmpdir(), 'eduwork-renderer-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { package: name, version } = remotionRendererPatch
  const scoped = join('d/node_modules/@eduwork/node_modules', name)
  const inside = join(root, 'private/product', scoped)
  await mkdir(join(inside, 'dist'), { recursive: true })
  await writeFile(join(inside, 'package.json'), JSON.stringify({ name, version, main: 'dist/index.js' }))
  await writeFile(join(inside, 'dist/index.js'), '')
  await symlink(join(root, 'private'), join(root, 'alias'), 'junction')
  // The local copy must reach the receipt check, even via a macOS-style temp alias.
  await assert.rejects(verifyDevelopmentRenderer(join(root, 'alias/product/d/node_modules'), []), /renderer receipt/)
  const linked = join(root, 'other', scoped)
  await mkdir(dirname(linked), { recursive: true })
  await symlink(inside, linked, 'junction')
  await assert.rejects(verifyDevelopmentRenderer(join(root, 'other/d/node_modules'), []), /Unexpected Studio renderer/)
})
