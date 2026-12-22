// Run the pinned coordinator against synthetic GitHub and static feeds on loopback.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { installedUpdateFeed, installedUpdateYAML } from '../../dsh-electron/scripts/assemble-windows.mjs'
import { adaptNativeDesktopSource } from '../../dsh-electron/scripts/native-desktop-source.mjs'
import { candidate } from './check.mjs'
import { windowsFeedPlan } from './windows-feeds.mjs'

assert.equal(process.platform, 'win32')
const keys = ['upstream', 'desktop-tools', 'electron', 'output']
const { values } = parseArgs({ options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) })
for (const key of keys) assert.ok(values[key]?.trim(), 'Missing --' + key)
const root = resolve(values.output)
const tools = resolve(values['desktop-tools'])
const requireTool = createRequire(join(tools, 'package.json'))
const lock = JSON.parse(await readFile(join(candidate, 'desktop-probe/package-lock.json')))
for (const name of ['electron', 'electron-updater', 'semver']) {
  assert.equal(requireTool(name + '/package.json').version, lock.packages['node_modules/' + name].version)
}
const cert = await readFile(process.env.EDUWORK_TEST_TLS_CERT)
const key = await readFile(process.env.EDUWORK_TEST_TLS_KEY)
const inputs = JSON.parse(await readFile(join(candidate, 'upstream-electron.json')))
await mkdir(root)
async function prepare() {
  for (const [file, hash] of Object.entries(inputs)) {
    if (!file.startsWith('apps/desktop/src/update')) continue
    const bytes = await readFile(join(values.upstream, file))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, file)
    const source = adaptNativeDesktopSource(file, bytes.toString('utf8'))
    const target = join(root, file.slice('apps/desktop/src/'.length).replace(/\.ts$/, '.mjs'))
    await mkdir(dirname(target), { recursive: true })
    const js = stripTypeScriptTypes(source, { mode: 'transform' })
    await writeFile(target, js.replaceAll(".ts'", ".mjs'"))
  }
}
await copyFile(new URL('windows-updates.electron.mjs', import.meta.url), join(root, 'main.mjs'))

const older = '0.4.14', stable = '0.5.1', preview = '0.5.2-dev.20261215.1'
const installer = version => `EduWork-Setup-${version}-x64.exe`
const payload = Buffer.alloc(128 * 1024, 0x71)
const sha512 = createHash('sha512').update(payload).digest('base64')
const releases = '/ECNU/EduWork/releases'
const entries = [preview, stable, older].map(version =>
  `<entry><title>test</title><link href="https://github.com${releases}/tag/v${version}"/><content>test</content></entry>`)

async function check(provider, named = false) {
  const directory = join(root, named ? 'named' : provider)
  await mkdir(directory)
  // electron-updater buckets the last 32 bits of this synthetic ID at 25%.
  const stagingId = '00000000-0000-4000-8000-000040000000'
  await writeFile(join(directory, '.updaterId'), stagingId)
  const requests = []
  let latest = older
  const stableRollout = named ? [] : [10, 50]
  let attempt = 0
  // The operator can promote a stable release, withdraw a preview or restore
  // it. The repository listing never changes during these transitions.
  const stableOffers = [preview, stable]
  const bridge = windowsFeedPlan({ stable: '0.5.0' })
  const plans = [
    { 'develop.yml': '0.5.2-nightly.1' }, // a misrouted experiment must not be offered
    windowsFeedPlan({ stable, preview: '0.5.1-dev.20261214.1' }),
    windowsFeedPlan({ stable, preview }),
    null, // A missing manifest is a failed check, not a revocation.
    windowsFeedPlan({ stable }),
    windowsFeedPlan({ stable: '0.5.0' }),
    windowsFeedPlan({ stable, preview }),
  ]
  const server = createServer({ cert, key }, (request, response) => {
    const path = new URL(request.url, origin).pathname
    const headers = Object.keys(request.headers).filter(name => /^x-(client-|dsh-|user-staging-id)/.test(name))
    requests.push({ path, headers })
    if (path === releases + '.atom') return response.end(`<feed>${entries.join('')}</feed>`)
    if (path === releases + '/latest') return response.end(JSON.stringify({ tag_name: 'v' + latest }))
    // GitHub release assets redirect to a different origin.
    if (path.startsWith(releases) && path.endsWith('.yml')) {
      return response.writeHead(302, { location: origin + '/metadata/' + path.split('/').pop() }).end()
    }
    if (path.endsWith('.yml')) {
      let version = path.endsWith('/dev.yml') ? preview : latest
      if (named) {
        const file = path.split('/').pop()
        const plan = file === 'develop.yml' ? plans.shift() : file === 'stable.yml' ? { 'stable.yml': stableOffers.shift() } : bridge
        version = plan?.[file]
        if (!version) return response.writeHead(404).end()
      }
      latest = stable
      const url = path.startsWith('/releases-v2/') ? origin + '/packages/' + version + '/' + installer(version) : installer(version)
      const files = [{ url, size: payload.length, sha512 }]
      const stagingPercentage = version === stable ? stableRollout.shift() : undefined
      return response.end(JSON.stringify({ version, files, stagingPercentage }))
    }
    if (path.endsWith('.exe')) return response.writeHead(302, { location: origin + '/asset' }).end()
    // Missing blockmaps exercise full-download fallback. Never execute the synthetic bytes.
    if (path !== '/asset') return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Length': payload.length })
    attempt++
    if (attempt === 1) {
      response.write(payload.subarray(0, 2048))
      setTimeout(() => response.destroy(), 50)
    } else if (attempt === 2) response.end(Buffer.alloc(payload.length))
    else response.end(payload)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const origin = `https://127.0.0.1:${port}`
  try {
    const feed = installedUpdateFeed({ provider, repository: 'ECNU/EduWork', url: origin })
    await writeFile(join(directory, 'app-update.yml'), installedUpdateYAML(feed, 'eduwork'))
    async function launch(mode, version) {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'eduwork-update-probe', version, main: 'main.mjs' }))
      const child = spawn(resolve(values.electron), [
        '--user-data-dir=' + directory, '--no-proxy-server',
        `--host-resolver-rules=MAP github.com 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, root,
      ], {
        windowsHide: true, stdio: 'inherit', timeout: 30000,
        env: { ...process.env, LOCALAPPDATA: directory, APPDATA: directory,
          EDUWORK_TEST_OUTPUT: directory, EDUWORK_TEST_MODE: mode,
          EDUWORK_TEST_TLS_CERT: resolve(process.env.EDUWORK_TEST_TLS_CERT),
          EDUWORK_TEST_ELECTRON_VERSION: requireTool('electron/package.json').version,
          EDUWORK_TEST_SOURCE: resolve(import.meta.dirname, '../../dsh-electron/src') },
      })
      const [code] = await once(child, 'close')
      assert.equal(code, 0, `${mode} Electron check failed`)
    }
    if (named) {
      // The two real Electron processes share a profile, not a coordinator.
      // Simulate a skipped release without ever executing a downloaded file.
      await launch('legacy', '0.4.16')
      const v2 = installedUpdateFeed({ provider: 'generic', url: origin + '/releases-v2/' })
      await writeFile(join(directory, 'app-update.yml'), installedUpdateYAML(v2, 'eduwork'))
    }
    await launch(named ? 'named' : provider, named ? '0.5.0' : '0.4.15')
    const base = version => provider === 'github' ? `${releases}/download/v${version}/` : '/'
    const paths = requests.map(request => request.path)
    const stableManifest = base(stable) + 'latest.yml'
    const manifests = named ? [
      '/latest.yml', '/dev.yml', ...Array(7).fill('/releases-v2/development/windows-x64/develop.yml'),
      ...Array(2).fill('/releases-v2/stable/windows-x64/stable.yml'),
    ] : [
      base(older) + 'latest.yml', stableManifest, stableManifest, base(preview) + 'dev.yml', stableManifest,
    ]
    const expected = provider === 'github'
      ? manifests.flatMap(path => [path, '/metadata/' + path.split('/').pop()])
      : manifests
    assert.deepEqual(paths.filter(path => path.endsWith('.yml')), expected)
    if (named) {
      assert.equal(plans.length, 0)
      assert.equal(stableOffers.length, 0)
      assert.ok(!paths.some(path => path.startsWith(releases)))
    }
    assert.equal(await readFile(join(directory, '.updaterId'), 'utf8'), stagingId)
    for (const version of [stable, preview]) {
      const path = (named ? `/packages/${version}/` : base(version)) + installer(version)
      assert.ok(paths.includes(path + '.blockmap') && paths.includes(path), path)
    }
    for (const { path, headers } of requests) assert.deepEqual(headers, [], path)
    assert.equal(attempt, 3)
    console.log(named ? 'named' : provider, 'passed', JSON.stringify(requests))
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

const modules = join(root, 'node_modules')
await symlink(join(tools, 'node_modules'), modules, 'junction')
try {
  await prepare()
  await check('github')
  await check('generic')
  await check('generic', true)
} finally {
  await unlink(modules)
}
