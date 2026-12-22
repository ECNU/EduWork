import assert from 'node:assert/strict'
import test from 'node:test'
import { installedChannels } from '../../dsh-electron/src/installed-updates.mjs'
import { publicInstallerSource, publicWindowsFeeds, verifyPublicWindowsAssets, windowsFeedPlan } from './windows-feeds.mjs'

test('only approved targets are eligible, irrespective of GitHub listing order', () => {
  const stable = '0.4.18'
  const old = '0.4.17-dev.20261215.1'
  const newer = '0.4.19-dev.20261216.1'
  for (const [preview, expected] of [[old, stable], [undefined, stable], ['0.4.18-dev.20261216.2', stable], [newer, newer]]) {
    assert.deepEqual(windowsFeedPlan({ stable, preview }), {
      'stable.yml': stable, 'develop.yml': expected, 'latest.yml': stable, 'dev.yml': expected,
    })
  }
})

test('a withdrawn preview returns to the approved stable target without unlocking nightly', () => {
  const stable = '0.4.9'
  assert.equal(windowsFeedPlan({ stable, preview: '0.4.10-dev.20261215.1' })['develop.yml'], '0.4.10-dev.20261215.1')
  assert.deepEqual(Object.values(windowsFeedPlan({ stable })), Array(4).fill(stable))
  for (const value of ['0.4.10-beta.1', '0.4.10-rc.1', '0.4.10-nightly.1', '0.4.10-dev.1', '', null]) {
    assert.throws(() => windowsFeedPlan({ stable, preview: value }))
  }
  assert.throws(() => windowsFeedPlan({ stable: '0.4.10-dev.20261215.1' }))
  assert.throws(() => windowsFeedPlan({ preview: '0.4.10-dev.20261215.1' }))
})

const target = version => ({
  version, size: 1024, sha256: 'a'.repeat(64), blockMapSHA256: 'b'.repeat(64),
  sha512: Buffer.alloc(64).toString('base64'), releaseDate: '2026-12-21T03:00:00.000Z',
})
const initial = { schemaVersion: 1, useForNewInstallers: false, stable: null, preview: null }
const staged = { ...initial, stable: target('0.4.16'), preview: target('0.5.0-dev.20261222.1') }

test('an installer only switches after setup of the reviewed static feeds, including skipped versions', async () => {
  assert.deepEqual(publicWindowsFeeds(initial), {})
  assert.deepEqual(await publicInstallerSource('0.5.0', staged, assert.fail), {})
  await assert.rejects(publicInstallerSource('0.5.0', { ...initial, useForNewInstallers: true }, assert.fail))
  const active = { ...staged, useForNewInstallers: true }
  assert.deepEqual(await publicInstallerSource('0.4.16', active, assert.fail), {})
  const root = 'https://ecnu.github.io/EduWork/releases-v2/'
  const hosted = publicWindowsFeeds(active)
  const read = async (url, { redirect }) => {
    assert.equal(redirect, 'error')
    assert.ok(url.startsWith(root))
    return Response.json(hosted[url.slice(root.length)])
  }
  await assert.rejects(publicInstallerSource('0.5.0', active, async () => new Response(null, { status: 404 })), /unavailable/)
  await assert.rejects(publicInstallerSource('0.5.0', active, async () => Response.json({})), /not yet promoted/)
  for (const version of ['0.5.0-dev.20261222.1', '0.5.0', '0.5.3']) {
    assert.deepEqual(await publicInstallerSource(version, active, read), {
      installedUpdateURL: 'https://ecnu.github.io/EduWork/releases-v2', installedFeedLayout: 'v2',
    })
  }
  assert.equal(installedChannels(undefined), undefined)
  assert.throws(() => installedChannels('unknown'))
})

test('Pages routes reference immutable GitHub downloads, with an identical promotion on both channels', () => {
  const stable = 'stable/windows-x64/stable.yml'
  const develop = 'development/windows-x64/develop.yml'
  const feeds = publicWindowsFeeds(staged)
  assert.deepEqual(Object.keys(feeds), [stable, develop])
  assert.equal(feeds[stable].version, '0.4.16')
  assert.equal(feeds[develop].version, staged.preview.version)
  for (const manifest of Object.values(feeds)) {
    const url = 'https://github.com/ECNU/EduWork/releases/download/v' + manifest.version + '/EduWork-Setup-' + manifest.version + '-x64.exe'
    assert.deepEqual(manifest.files, [{ url, size: 1024, sha512: staged.stable.sha512 }])
    assert.equal(manifest.path, url)
  }
  const promoted = publicWindowsFeeds({ ...staged, stable: target('0.5.0') })
  assert.equal(promoted[stable].version, '0.5.0')
  assert.deepEqual(promoted[stable], promoted[develop])
  const reverted = publicWindowsFeeds({ ...staged, preview: null })
  assert.deepEqual(reverted[develop], feeds[stable])
  for (const change of [{sha512:'bad'}, {size:-2}, {version:staged.preview.version}, {blockMapSHA256:'bad'}]) {
    assert.throws(() => publicWindowsFeeds({ ...staged, stable: { ...staged.stable, ...change } }))
  }
})

test('wrong GitHub release, missing blockmap or replaced installer cannot pass promotion', () => {
  const { stable } = staged
  const assets = ['', '.blockmap'].map(suffix => {
    const name = 'EduWork-Setup-0.4.16-x64.exe' + suffix
    return { name, size: stable.size, state: 'uploaded', digest: 'sha256:' + (suffix ? stable.blockMapSHA256 : stable.sha256),
      browser_download_url: 'https://github.com/ECNU/EduWork/releases/download/v0.4.16/' + name }
  })
  assets.push({
    name: 'latest.yml', state: 'uploaded', size: 349,
    digest: 'sha256:9e523e999e839f951a00447a72828af55f8897027835f347683c86ef519d350b',
    browser_download_url: 'https://github.com/ECNU/EduWork/releases/download/v0.4.16/latest.yml',
  })
  const release = { tag_name: 'v0.4.16', draft: false, prerelease: false, assets }
  verifyPublicWindowsAssets(stable, release)
  assert.throws(() => verifyPublicWindowsAssets({ ...stable, sha512: Buffer.alloc(64, 1).toString('base64') }, release))
  assert.throws(() => verifyPublicWindowsAssets(stable, { ...release, assets: assets.slice(0, 2) }))
  for (const invalid of [{ draft: true }, { prerelease: true }, { assets: assets.slice(0, 1) },
    { assets: [{ ...assets[0], digest: 'sha256:' + 'c'.repeat(64) }, assets[1]] }]) {
    assert.throws(() => verifyPublicWindowsAssets(stable, { ...release, ...invalid }))
  }
})
