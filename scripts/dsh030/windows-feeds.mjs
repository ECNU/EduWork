// Offline projection for one Windows x64 installed product. Never scan the
// releases list: only the operator's approved targets participate in promotion.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compareVersions } from '../../dsh-host/desktop-updates.mjs'
import { windowsFeedNames } from '../../dsh-electron/src/installed-updates.mjs'
import { desktopVersion } from '../desktop-build-plan.mjs'

export function windowsFeedPlan({ stable, preview }) {
  assert.equal(typeof stable, 'string')
  assert.equal(desktopVersion(stable).channel, 'stable', 'Stable requires a final release')
  if (preview !== undefined) {
    assert.equal(typeof preview, 'string')
    assert.equal(desktopVersion(preview).channel, 'development')
    assert.match(preview, /-dev\./, 'Expected a public dev version')
  }
  const develop = preview !== undefined && compareVersions(preview, stable) > 0 ? preview : stable
  // Old static clients share the same approved targets. GitHub release assets
  // keep their original names and are not edited by this projection.
  return { 'stable.yml': stable, 'develop.yml': develop, 'latest.yml': stable, 'dev.yml': develop }
}

// Only the two reviewed targets enter Pages. GitHub's list order, new uploads
// and the GitHub Latest badge must never silently change the selected versions.
export const publicFeedRoot = 'https://ecnu.github.io/EduWork/releases-v2'

export function publicWindowsFeeds(config) {
  assert.equal(config.schemaVersion, 1)
  assert.equal(typeof config.useForNewInstallers, 'boolean')
  const { stable, preview } = config
  if (stable === null) {
    assert.equal(preview, null)
    assert.equal(config.useForNewInstallers, false)
    return {}
  }
  const plan = windowsFeedPlan({ stable: stable.version, preview: preview?.version })
  const metadata = target => {
    const { version, size, sha512, releaseDate } = target
    assert.equal(typeof version, 'string')
    assert(Number.isSafeInteger(size) && size > 0)
    assert.equal(typeof sha512, 'string')
    assert.equal(Buffer.from(sha512, 'base64').length, 64)
    assert.equal(Buffer.from(sha512, 'base64').toString('base64'), sha512)
    assert.equal(new Date(releaseDate).toISOString(), releaseDate)
    for (const hash of [target.sha256, target.blockMapSHA256]) assert.match(hash, /^[a-f0-9]{64}$/)
    const url = `https://github.com/ECNU/EduWork/releases/download/v${version}/EduWork-Setup-${version}-x64.exe`
    return { version, files: [{ url, size, sha512 }], path: url, sha512, releaseDate }
  }
  const final = metadata(stable)
  const dev = preview === null ? null : metadata(preview)
  return {
    [windowsFeedNames.stable + '.yml']: final,
    [windowsFeedNames.develop + '.yml']: plan['develop.yml'] === stable.version ? final : dev,
  }
}

export function verifyPublicWindowsAssets(target, release) {
  const { version, size, sha256, blockMapSHA256, sha512, releaseDate } = target
  assert.equal(release.tag_name, 'v' + version)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, desktopVersion(version).prerelease)
  const installer = `EduWork-Setup-${version}-x64.exe`
  // Match the exact electron-builder manifest published with the installer.
  // A valid-looking, mistyped SHA-512 would otherwise break every download.
  const manifest = [
    'version: ' + version, 'files:', '  - url: ' + installer,
    '    sha512: ' + sha512, '    size: ' + size, 'path: ' + installer,
    'sha512: ' + sha512, "releaseDate: '" + releaseDate + "'", '',
  ].join('\n')
  const files = [
    [installer, sha256, size],
    [installer + '.blockmap', blockMapSHA256],
    [release.prerelease ? 'dev.yml' : 'latest.yml', createHash('sha256').update(manifest).digest('hex'), Buffer.byteLength(manifest)],
  ]
  for (const [name, hash, length] of files) {
    const matches = release.assets.filter(asset => asset.name === name)
    assert.equal(matches.length, 1, name)
    const [asset] = matches
    assert.equal(asset.state, 'uploaded')
    assert.equal(asset.browser_download_url, `https://github.com/ECNU/EduWork/releases/download/v${version}/${name}`)
    assert.equal(asset.digest, 'sha256:' + hash)
    assert(length === undefined ? asset.size > 0 : asset.size === length, name)
  }
}

export async function publicInstallerSource(version, config, request = fetch) {
  const feeds = publicWindowsFeeds(config)
  if (!config.useForNewInstallers || compareVersions(version, '0.5.0-0') < 0) return {}
  // A candidate must not ship pointing at a missing, stale or redirected feed.
  for (const [path, manifest] of Object.entries(feeds)) {
    const response = await request(publicFeedRoot + '/' + path, {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000),
    })
    assert.equal(response.status, 200, 'Windows feed unavailable: ' + path)
    assert.deepEqual(await response.json(), manifest, 'Windows feed not yet promoted: ' + path)
  }
  return { installedUpdateURL: publicFeedRoot, installedFeedLayout: 'v2' }
}
