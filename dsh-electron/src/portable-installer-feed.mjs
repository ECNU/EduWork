import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import semver from 'semver'
import { portableUpdateEdition } from './portable-updates.mjs'

const repository = 'ECNU/EduWork'
const assetHosts = ['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']
const installerLimit = 2 ** 31
const versionValid = version => typeof version === 'string' && semver.valid(version) === version
const publicRepository = config => config?.provider === 'github' && config.repository?.toLowerCase() === repository.toLowerCase()

export function portableInstallerSource({ settings, effective, bundled, publisher, platform = process.platform }) {
  if (platform !== 'win32' || settings.portableMigration !== true || settings.dataLayout === 'installed' || settings.sourceAlpha || !effective) return null
  if (settings.distribution === 'eduwork' && publicRepository(bundled) && publicRepository(effective)) return { provider: 'github', repository }
  if (effective.provider !== 'static') return null
  const edition = config => portableUpdateEdition({ configuration: config, distribution: settings.distribution })
  try {
    const { manifestBaseURL, target, distribution } = edition(effective)
    for (const config of [bundled, publisher]) {
      if (!config?.manifestURL || config.provider === 'disabled') continue
      const trusted = edition(config)
      if (trusted.manifestBaseURL === manifestBaseURL && trusted.target === target) {
        return { provider: 'static', manifestBaseURL, target, distribution, productName: settings.productName || 'EduWork' }
      }
    }
  } catch { return null }
  return null
}

const cleanHTTPS = url => url.protocol === 'https:' && !url.username && !url.password && !url.href.includes('#')
const sameURL = initial => url => url.href === initial.href
const githubAsset = initial => url => cleanHTTPS(url) && !url.port && (sameURL(initial)(url) || assetHosts.includes(url.hostname))
const channelAsset = (channel, file) => url => {
  if (!cleanHTTPS(url) || url.href.includes('?') || url.origin !== channel.origin || !url.pathname.startsWith(channel.pathname)) return false
  try { return decodeURIComponent(url.pathname.slice(channel.pathname.length)) === file } catch { return false }
}

async function resource(fetch, url, allowed, signal) {
  let current = new URL(url)
  for (let hop = 0; hop < 6; hop++) {
    signal.throwIfAborted()
    if (!allowed(current)) throw Error('安装器来源或跳转地址不受信任')
    const response = await fetch(current, { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    if (response.status === 200 && response.body) return response.body
    await response.body?.cancel()
    if (response.status === 404) return null
    const location = response.headers.get('location')
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw Error(`安装器来源返回 HTTP ${response.status}`)
    current = new URL(location, current)
  }
  throw Error('安装器来源跳转次数过多')
}

export function portableInstallerTarget(source, update) {
  const target = update?.portableMigration
  if (!source || !target || target.provider !== source.provider || !versionValid(target.version)
    || target.version !== update.latestVersion || !['stable', 'development'].includes(target.channel)
    || (target.channel !== update.policy && !(update.policy === 'development' && target.channel === 'stable'))
    || (target.channel === 'stable' && semver.prerelease(target.version))
    || !Number.isSafeInteger(target.bytes) || target.bytes < 1 || target.bytes > installerLimit
    || (source.provider === 'github' && target.bytes === installerLimit)
    || typeof target.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(target.sha256)) return
  const fileName = `${source.productName ?? 'EduWork'}-Setup-${target.version}-x64.exe`
  if (target.fileName !== fileName || typeof target.url !== 'string') return
  try {
    const url = new URL(target.url)
    const trusted = source.provider === 'github'
      ? cleanHTTPS(url) && url.origin === 'https://github.com' && !url.href.includes('?')
        && url.pathname.slice(0, repository.length + 1).toLowerCase() === `/${repository.toLowerCase()}`
        && url.pathname.slice(repository.length + 1) === `/releases/download/v${target.version}/${fileName}`
      : channelAsset(new URL(`${source.manifestBaseURL}/${target.channel}/`), fileName)(url)
    if (trusted) return { ...target, url: url.href }
  } catch { return }
}

export async function verifyPortableInstaller(executable, installer) {
  const info = await lstat(executable)
  const invalid = () => Error('已下载的安装器校验失败，请重新下载')
  if (!info.isFile() || info.size !== installer.bytes) throw invalid()
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(executable)) {
    bytes += chunk.length
    if (bytes > installer.bytes) throw invalid()
    hash.update(chunk)
  }
  if (bytes !== installer.bytes || hash.digest('hex') !== installer.sha256) throw invalid()
}

export async function downloadPortableInstaller({ installer, cache, signal, onProgress, fetch = globalThis.fetch }) {
  const timeout = AbortSignal.timeout(12 * 60 * 1000)
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout
  signal.throwIfAborted()
  await mkdir(cache, { recursive: true })
  const directory = await mkdtemp(join(cache, `installer-${process.pid}-`))
  const output = join(directory, installer.fileName), part = `${output}.part`
  try {
    const url = new URL(installer.url)
    const body = await resource(fetch, url, installer.provider === 'github' ? githubAsset(url) : channelAsset(new URL('.', url), installer.fileName), signal)
    if (!body) throw Error('安装器未找到')
    const hash = createHash('sha256')
    let bytes = 0, reported = 0
    const report = stage => {
      onProgress?.({ stage, downloadedBytes: bytes, totalBytes: installer.bytes })
      reported = bytes
    }
    await pipeline(Readable.fromWeb(body), new Transform({ transform(chunk, encoding, callback) {
      bytes += chunk.length
      if (bytes > installer.bytes) return callback(Error('安装器超出预期大小'))
      hash.update(chunk)
      try {
        if (!reported || bytes - reported >= 128 * 1024) report('downloading')
      } catch (error) { return callback(error) }
      callback(null, chunk)
    } }), createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal })
    if (bytes !== reported) report('downloading')
    signal.throwIfAborted()
    report('verifying')
    if (bytes !== installer.bytes || hash.digest('hex') !== installer.sha256) throw Error('安装器校验失败')
    await rename(part, output)
    return output
  } catch (error) {
    await unlink(part).catch(() => {})
    await rmdir(directory).catch(() => {})
    throw error
  }
}
