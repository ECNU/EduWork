import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const resolveLocked = createRequire(new URL('../../third_party/dsh/candidate-v0.2.2-rc.3/desktop-probe/package.json', import.meta.url)).resolve
const dependencies = new Map(['semver'].map(name => [name, pathToFileURL(resolveLocked(name)).href]))
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/portable-installer-feed.mjs') && dependencies.has(specifier)) return next(dependencies.get(specifier), context)
  return next(specifier, context)
} })
const { portableInstallerSource, portableInstallerTarget, downloadPortableInstaller, verifyPortableInstaller } = await import('../src/portable-installer-feed.mjs')
hook.deregister()

const github = { provider: 'github', repository: 'ECNU/EduWork' }
const staticFeed = { provider: 'static', manifestURL: 'https://updates.example.test/win/stable/latest-windows-amd64.json' }
const options = { platform: 'win32', settings: { portableMigration: true, distribution: 'eduwork' }, effective: github, bundled: github }
const githubSource = portableInstallerSource(options)
const stableURL = new URL(staticFeed.manifestURL)
const staticSource = portableInstallerSource({ ...options, effective: staticFeed, bundled: staticFeed })
const release = 'https://github.com/ECNU/EduWork/releases/download/'
const bytes = Buffer.from('synthetic installer')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const name = version => `EduWork-Setup-${version}-x64.exe`
const staticURL = new URL(name('0.4.15'), stableURL).href
const target = (provider, url) => ({ provider, version: '0.4.15', channel: 'stable', fileName: name('0.4.15'), bytes: bytes.length, sha256, url })
const status = portableMigration => ({ policy: 'stable', latestVersion: '0.4.15', portableMigration })
const fixtureFetch = (routes, seen = []) => async (url, options) => {
  assert.equal(options.redirect, 'manual')
  assert.equal(options.credentials, 'omit')
  seen.push(url.href)
  const body = routes[url.href]
  return body instanceof Response ? body : body === undefined ? new Response(null, { status: 404 }) : new Response(body)
}

test('the opt-in admits only matching trusted Windows portable feeds', () => {
  assert.deepEqual(githubSource, github)
  for (const override of [
    { settings: { distribution: 'eduwork' } }, { settings: { ...options.settings, portableMigration: 'true' } },
    { platform: 'darwin' }, { settings: { ...options.settings, dataLayout: 'installed' } },
    { settings: { ...options.settings, sourceAlpha: true } }, { effective: { provider: 'disabled' } },
    { effective: { ...github, repository: 'other/EduWork' } }, { bundled: undefined },
    { effective: staticFeed }, { bundled: staticFeed },
  ]) assert.equal(portableInstallerSource({ ...options, ...override }), null)
  assert.deepEqual(portableInstallerSource({ ...options, effective: staticFeed, bundled: undefined, publisher: staticFeed }), staticSource)
})

test('GitHub accepts only the selected version and exact asset path', () => {
  const installer = target('github', `${release}v0.4.15/${name('0.4.15')}`)
  assert.deepEqual(portableInstallerTarget(githubSource, status(installer)), installer)
  assert.equal(portableInstallerTarget(githubSource, { ...status(installer), policy: 'development' }).channel, 'stable')
  assert.equal(portableInstallerTarget(githubSource, { ...status(installer), latestVersion: '0.4.16' }), undefined)
  for (const mutation of [{ channel: 'development' }, { bytes: -1 }, { sha256: 'invalid' }, { provider: 'static' },
    { url: installer.url.replace('v0.4.15/', 'v0.4.16/') }, { url: installer.url.replace('ECNU', 'other') },
    { url: installer.url.replace('github.com', 'github.com.evil.test') }, { url: installer.url + '?x=1' }]) {
    assert.equal(portableInstallerTarget(githubSource, status({ ...installer, ...mutation })), undefined)
  }
})

test('static installer targets remain inside the winning channel directory', () => {
  const installer = target('static', staticURL)
  assert.deepEqual(portableInstallerTarget(staticSource, status(installer)), installer)
  assert.equal(portableInstallerTarget(staticSource, status({ ...installer, bytes: 2 ** 31 })).bytes, 2 ** 31)
  assert.equal(portableInstallerTarget(staticSource, status({ ...installer, bytes: 2 ** 31 + 1 })), undefined)
  assert.equal(portableInstallerTarget(staticSource, status(undefined)), undefined)
  for (const url of [staticURL.replace('/stable/', '/development/'), staticURL.replace('/stable/', '/stable/child/'),
    staticURL.replace(stableURL.hostname, 'untrusted.example.test')]) {
    assert.equal(portableInstallerTarget(staticSource, status({ ...installer, url })), undefined)
  }
})

test('download verifies byte count and digest before renaming, and cleans its own failures', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-download-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const installer = target('static', staticURL)
  for (const body of [bytes.subarray(0, 3), Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1), Response.redirect('https://other.example.test/download')]) {
    await assert.rejects(downloadPortableInstaller({ installer, cache, fetch: fixtureFetch({ [installer.url]: body }) }))
    assert.deepEqual(await readdir(cache), [])
  }
  await assert.rejects(downloadPortableInstaller({ installer, cache, signal: AbortSignal.abort(), fetch: fixtureFetch({ [installer.url]: bytes }) }))
  assert.deepEqual(await readdir(cache), [])
  const path = await downloadPortableInstaller({ installer, cache, fetch: fixtureFetch({ [installer.url]: bytes }) })
  assert.deepEqual(await readFile(path), bytes)
  await verifyPortableInstaller(path, installer)
  await assert.rejects(verifyPortableInstaller(path, { ...installer, sha256: '0'.repeat(64) }), /校验失败/)
  assert.match((await readdir(cache))[0], new RegExp(`^installer-${process.pid}-[a-zA-Z0-9]{6}$`))
})

test('streams the first chunk, throttled bytes and final count before verification', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-progress-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const chunks = [1024, 64 * 1024, 64 * 1024, 512].map(length => Buffer.alloc(length, 42))
  const data = Buffer.concat(chunks)
  const installer = { ...target('static', staticURL), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  const reports = []
  const fetch = async () => new Response(new ReadableStream({ start(stream) {
    for (const chunk of chunks) stream.enqueue(chunk)
    stream.close()
  } }))
  const path = await downloadPortableInstaller({ installer, cache, fetch, onProgress: progress => reports.push(progress) })
  assert.deepEqual(await readFile(path), data)
  assert.deepEqual(reports, [
    ['downloading', 1024], ['downloading', 129 * 1024], ['downloading', data.length], ['verifying', data.length],
  ].map(([stage, downloadedBytes]) => ({ stage, downloadedBytes, totalBytes: data.length })))
})

test('aborting an active stream removes the partial file and skips verification', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'eduwork-installer-abort-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const installer = target('static', staticURL)
  const abort = new AbortController()
  const reports = []
  let cancelled = false
  const body = new ReadableStream({ start: stream => stream.enqueue(bytes.subarray(0, 3)), cancel() { cancelled = true } })
  await assert.rejects(downloadPortableInstaller({ installer, cache, signal: abort.signal, fetch: async () => new Response(body), onProgress: progress => {
    reports.push(progress)
    abort.abort()
  } }), { name: 'AbortError' })
  assert.deepEqual(reports, [{ stage: 'downloading', downloadedBytes: 3, totalBytes: bytes.length }])
  assert.equal(cancelled, true)
  assert.deepEqual(await readdir(cache), [])
})
