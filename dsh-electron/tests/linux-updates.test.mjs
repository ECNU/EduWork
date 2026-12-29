import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { pinnedDshDirectory } from '../../scripts/pinned-dsh-contract.mjs'
import { softwareUpdateControl } from '../src/software-update-control.mjs'
import { updateCoordinator } from '../src/update-coordinator.mjs'

const resolve = createRequire(join(pinnedDshDirectory, 'desktop-probe/package.json')).resolve
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'semver' && context.parentURL?.endsWith('/linux-updates.mjs'))
    return next(pathToFileURL(resolve(specifier)).href, context)
  return next(specifier, context)
} })
const { githubAppImageProvider, newestAppImage, linuxReleaseChecks, startLinuxUpdates } = await import('../src/linux-updates.mjs')
hook.deregister()

const version = '0.5.0-dev.20261224.1'
const next = '0.5.0-dev.20261224.10'
function release(version) {
  const name = 'EduWork-' + version + '-linux-x86_64.AppImage'
  return { draft: false, tag_name: 'v' + version, prerelease: version.includes('-'), html_url: 'https://example.invalid',
    assets: [name, name + '.sha256'].map(name => ({name, size: 100, state: 'uploaded'})) }
}

test('only public Linux packages explicitly prepared for GitHub make requests', () => {
  const settings = { linuxReleaseChecks: true, distribution: 'eduwork', configurationOwnership: 'user' }
  assert.equal(linuxReleaseChecks(settings), true)
  for (const change of [{distribution:'other'}, {sourceAlpha:true}, {configurationOwnership:'publisher'}, {linuxReleaseChecks:false}])
    assert.equal(linuxReleaseChecks({...settings, ...change}), false)
  for (const custom of [{repository:'other/project'}, {manifestURL:'https://example.invalid/manifest'}])
    assert.equal(linuxReleaseChecks(settings, custom), false)
})

test('independent channels require an uploaded image and checksum, use SemVer and never downgrade', () => {
  const partial = release('2.0.0')
  partial.assets.pop()
  const list = [release('0.5.0'), partial, release(next), release('0.5.0-dev.20261224.2'),
    {...release('2.1.0'),draft:true}, {...release('2.2.0-dev.20261230.1'),prerelease:false},
    release('2.3.0-nightly.4'), release('2.4.0-rc.1'), release('3.0.0/../other'), null]
  assert.equal(newestAppImage(list, 'stable', version), '0.5.0')
  assert.equal(newestAppImage(list, 'development', version), next)
  assert.equal(newestAppImage(list, 'development', '0.5.0'), '0.5.0')
  assert.equal(newestAppImage(list, 'stable', '0.6.0'), '0.6.0')
  assert.equal(newestAppImage([release('0.6.0')], 'development', version), version)
})

test('AppImage provider pins the repository and requires a digest from the selected channel', async () => {
  const stable = release('0.5.0'), dev = release(next)
  const hash = 'a'.repeat(64)
  Object.assign(stable.assets[0], { digest:'sha256:' + hash, browser_download_url:'https://example.invalid/bad' })
  const updater = { channel:'stable' }
  let list = [dev, stable]
  const Provider = githubAppImageProvider(async (url, options) => {
    assert.equal(options.credentials, 'omit')
    assert.deepEqual(options.headers, { Accept:'application/vnd.github+json' })
    assert.ok(url.startsWith('https://api.github.com/repos/ECNU/EduWork/releases?'))
    return Response.json(list)
  }, version)
  const provider = new Provider({}, updater)
  provider.setRequestHeaders({ 'x-user-staging-id': 'discard' })
  const result = await provider.getLatestVersion()
  assert.equal(result.version, '0.5.0')
  assert.equal(result.files[0].sha2, hash)
  assert.equal(provider.resolveFiles(result)[0].url.href, 'https://github.com/ECNU/EduWork/releases/download/v0.5.0/EduWork-0.5.0-linux-x86_64.AppImage')
  result.files[0].url = '../other.AppImage'
  assert.throws(() => provider.resolveFiles(result))
  updater.channel = 'develop'
  await assert.rejects(provider.getLatestVersion(), /校验值/)
  dev.assets[0].digest = 'sha256:' + hash
  assert.equal((await provider.getLatestVersion()).version, next)
  list = [stable]
  assert.deepEqual(await provider.getLatestVersion(), {version, files:[]})
  updater.channel = 'nightly'
  await assert.rejects(provider.getLatestVersion(), /渠道/)
})

test('About checks and guides a manual download, never installing or downloading unrelated content', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'linux-updates-'))
  t.after(() => rm(dataRoot, {recursive:true,force:true}))
  let calls = 0, broken = false, saved, opened
  const fetcher = async (url, options) => {
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.ok(url.startsWith('https://api.github.com/repos/ECNU/EduWork/releases?'))
    calls++
    if (broken) return new Response('error', { status: 403 })
    return Response.json(url.endsWith('page=1') ? Array(30).fill(release('0.5.0')) : [release(next)])
  }
  const software = await softwareUpdateControl({ dataRoot, version, policy:'development', manualDownload:true,
    start: ({policy}) => startLinuxUpdates({version, policy, fetcher, onPolicy: async p => {saved = p}, openExternal: async url => { opened = url }}) })
  t.after(() => software.close())
  const content = { snapshot: () => ({state:'available'}), state:{}, check: async()=>{}, selectPolicy: async()=>{} }
  const {action} = updateCoordinator({software, content, version})
  await action('status')
  assert.equal(calls, 0)
  const status = await action('check-updates-background')
  assert.equal(status.update.latestVersion, next)
  assert.equal(status.update.manualDownload,true)
  assert.equal(opened, undefined)
  await action('download-update')
  assert.equal(opened, 'https://github.com/ECNU/EduWork/releases/tag/v' + next)
  assert.equal(calls, 2)
  await action('use-stable-updates')
  assert.equal(saved, 'stable')
  await assert.rejects(action('download-update'))
  assert.equal((await action('check-updates')).update.latestVersion, '0.5.0')
  broken = true
  assert.equal((await action('check-updates')).update.state, 'error')
  await assert.rejects(action('download-update'))
  await assert.rejects(software.action('install-update'))
  await action('disable-software-updates')
  const count = calls
  await action('check-updates')
  assert.equal(calls, count)
})
