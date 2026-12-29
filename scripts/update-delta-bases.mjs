// Earlier stable releases that a new stable release patches. The release
// workflow downloads their archives before the build; the build reads only the
// local files.
import { createWriteStream } from 'node:fs'
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { compareVersions } from '../dsh-host/content-update-protocol.mjs'
import { desktopVersion } from './desktop-build-plan.mjs'
import { ensureDir, fullPath, isMainModule, sha256File } from './lib/build-util.mjs'

const archivePlatforms = { windows: 'windows-x64', macos: 'macos-arm64', 'macos-arm64': 'macos-arm64', 'macos-x64': 'macos-x64' }

// Only the immediately preceding stable release gets a patch. Older
// installations use the full archive. Explicit local inputs remain independent.
export function previousStableArchives(releases, { product, version, platform }) {
  if (!archivePlatforms[platform]) throw new Error('Unknown delta platform')
  if (desktopVersion(version).prerelease) return []
  return releases
    .filter(release => !release.draft && !release.prerelease && /^v\d+\.\d+\.\d+$/.test(release.tag_name))
    .map(release => ({ from: release.tag_name.slice(1), assets: release.assets }))
    .filter(({ from }) => compareVersions(from, version) < 0)
    .sort((a, b) => compareVersions(b.from, a.from))
    .slice(0, 1)
    .map(({ from, assets }) => {
      const name = `${product}-${from}-${archivePlatforms[platform]}-electron.zip`
      const asset = assets.find(asset => asset.name === name)
      // Intel starts at 0.4.8: an older release with no Intel asset is not a base.
      // A present asset without a digest is still a hard integrity failure.
      if (!asset && platform === 'macos-x64') return null
      if (!/^sha256:[a-f0-9]{64}$/.test(asset?.digest ?? '')) throw new Error(`Release ${from} has no ${platform} archive with a digest`)
      return { name, url: asset.browser_download_url, sha256: asset.digest.slice('sha256:'.length) }
    }).filter(Boolean)
}

// The archives the workflow downloaded into `directory`.
export async function deltaBaseArchives(directory, version, archivePlatform = '') {
  if (!directory) return []
  const bases = (await readdir(directory)).filter(file => file.endsWith('.zip')).sort().map(file => join(fullPath(directory), file))
  if (bases.length && desktopVersion(version).prerelease) throw new Error('Delta updates are generated for stable releases only')
  if (archivePlatform && bases.some(file => !file.endsWith(`-${archivePlatform}-electron.zip`))) throw new Error('Delta directory contains another architecture')
  return bases
}

export async function downloadDeltaBase({ repository, product, version, platform, output, request = fetch }) {
  await ensureDir(output)
  if ((await readdir(output)).some(file => /\.zip$/i.test(file))) throw new Error('Use an empty delta base directory')
  if (desktopVersion(version).prerelease) return
  // Unavailable downloads may only cost a patch. Invalid identities and
  // mismatched digests must still stop the build before any archive is used.
  const unavailable = reason => console.warn(`::warning::Delta base unavailable (${reason}). Using the full update.`)
  const response = await request(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
    headers: { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN && { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }) },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null)
  if (!response?.ok) return unavailable(response?.status ?? 'release list')
  const metadata = await response.text().catch(() => undefined)
  if (metadata === undefined) return unavailable('interrupted release list')
  const [archive] = previousStableArchives(JSON.parse(metadata), { product, version, platform })
  if (!archive) return
  const temp = await mkdtemp(join(output, '.download-'))
  try {
    const file = join(temp, archive.name)
    const download = await request(archive.url, { signal: AbortSignal.timeout(5 * 60_000) }).catch(() => null)
    if (!download?.ok) return unavailable(download?.status ?? 'archive')
    try {
      await pipeline(Readable.fromWeb(download.body), createWriteStream(file, { flags: 'wx' }))
    } catch (error) {
      if (error.syscall === 'write' || error.syscall === 'open') throw error
      return unavailable('interrupted download')
    }
    if (await sha256File(file) !== archive.sha256) throw new Error(`Digest mismatch: ${archive.name}`)
    await rename(file, join(output, archive.name))
    console.log(`Downloaded ${archive.name}`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (isMainModule(import.meta.url)) {
  const [repository, product, version, platform, output] = process.argv.slice(2)
  if (!output || !archivePlatforms[platform]) throw new Error('Use update-delta-bases.mjs <owner/repository> <product> <version> <windows|macos|macos-arm64|macos-x64> <output directory>')
  await downloadDeltaBase({ repository, product, version, platform, output })
}
