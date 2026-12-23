import semver from 'semver'

// This AppImage only checks for a release. Never execute a file or open a URL
// supplied by a renderer, an editable setting or the GitHub response.
const repository = 'ECNU/EduWork'
const tagPattern = /^v(\d+\.\d+\.\d+(-dev\.\d{8}\.[1-9]\d*)?)$/

export function linuxReleaseChecks(settings, overrides = {}) {
  return settings.distribution === 'eduwork' && settings.linuxReleaseChecks === true
    && settings.configurationOwnership === 'user' && !settings.sourceAlpha
    && !overrides.manifestURL && (!overrides.repository || overrides.repository.toLowerCase() === repository.toLowerCase())
}

export function newestAppImage(releases, policy, current) {
  let latest = current
  for (const release of releases) {
    const match = typeof release?.tag_name === 'string' && tagPattern.exec(release.tag_name)
    if (!match || release.draft !== false || release.prerelease !== Boolean(match[2])
      || Boolean(match[2]) !== (policy === 'development')) continue
    const version = match[1]
    if (semver.valid(version) !== version || !semver.gt(version, latest)) continue
    const name = 'EduWork-' + version + '-linux-x86_64.AppImage'
    const has = file => Array.isArray(release.assets) && release.assets.some(asset =>
      asset?.name === file && asset.state === 'uploaded' && asset.size > 0)
    if (has(name) && has(name + '.sha256')) latest = version
  }
  return latest
}

async function checkReleases(fetcher, policy, current) {
  const signal = AbortSignal.timeout(15_000)
  let remaining = 12 * 1024 * 1024
  for (let page = 1; page <= 5; page++) {
    const response = await fetcher('https://api.github.com/repos/' + repository + '/releases?per_page=30&page=' + page, {
      signal, headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', redirect: 'error', cache: 'no-store',
    })
    if (!response.ok) throw Error('HTTP ' + response.status)
    const chunks = []
    for await (const chunk of response.body) {
      remaining -= chunk.byteLength
      if (remaining < 0) throw Error('Release list exceeds limit')
      chunks.push(chunk)
    }
    const entries = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!Array.isArray(entries)) throw Error('Expected GitHub releases')
    current = newestAppImage(entries, policy, current)
    if (entries.length < 30) return current
  }
  return current
}

export function startLinuxUpdates({ version, policy, onPolicy, fetcher, openExternal }) {
  let state = 'idle', latestVersion, error
  function status() {
    return { shell: 'electron', version, phase: state,
      update: { enabled: true, state, policy, manualDownload: true, latestVersion, error, busy: state === 'checking' } }
  }
  return {
    // The shared controller serializes actions and drains pending checks before close.
    close() { latestVersion = undefined },
    async action(action) {
      if (action === 'status') return status()
      if (action === 'check-updates' || action === 'check-updates-background') {
        state = 'checking'
        latestVersion = error = undefined
        try {
          const latest = await checkReleases(fetcher, policy, version)
          if (latest !== version) latestVersion = latest
          state = latestVersion ? 'available' : 'up_to_date'
        } catch {
          state = 'error'
          error = '无法从 GitHub 检查 Linux 版本，请稍后重试。'
        }
      } else if (action === 'download-update') {
        if (state !== 'available' || !latestVersion) throw Error('请先检查 Linux 更新')
        await openExternal('https://github.com/' + repository + '/releases/tag/v' + latestVersion)
      } else if (action === 'use-development-updates' || action === 'use-stable-updates') {
        const next = action === 'use-development-updates' ? 'development' : 'stable'
        await onPolicy(next)
        policy = next
        state = 'idle'
        latestVersion = error = undefined
      } else throw Error('Linux 请下载新版 AppImage，退出旧版后运行新文件。')
      return status()
    },
  }
}
