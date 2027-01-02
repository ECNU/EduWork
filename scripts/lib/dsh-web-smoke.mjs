// Run the npm CLI with a fresh Web profile. Only pass trusted, built plugins.
// A dsh.bundle can execute code. No package manager or browser is needed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const probeName = 'eduwork-web-smoke'

// Read actual Loader state after Web readiness. Optional rows can fail without
// preventing startup. Check the resolved package as well as the row name.
const probeSource = `
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
export const inject = ['webServer', 'profileContext', 'loader', 'pluginPackages']
export function apply(ctx, config) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: config.path, auth: 'anonymous',
    resource: async () => {
      const entries = []
      for (const entry of ctx.loader.entries()) {
        const { id, name } = entry.options
        const owner = config.packages.find(pkg => name === pkg || name.startsWith(pkg + '/'))
        if (!owner) continue
        const pkg = ctx.pluginPackages.packageOf(name, entry.parent.tree.ctx.baseUrl)
        const linked = join(ctx.profileContext.dir, 'node_modules', owner, 'package.json')
        entries.push({ id, name, disabled: entry.disabled, state: entry.fiber?.state,
          local: !!pkg && realpathSync(pkg.manifestPath) === realpathSync(linked) })
      }
      return Response.json({ bundles: ctx.profileContext.startedBundles, entries, nonce: config.nonce })
    },
  }))
}
`

async function prepare(home, documents, config, { target, plugin, dshVersion, PROFILE_TEMPLATES, initProfile, readProfileManifest, writeProfileManifest }) {
  const dir = join(home, 'profiles/web')
  const bundles = [...PROFILE_TEMPLATES.web.bundles, ...config.packages]
  initProfile(dir, bundles)
  const manifest = readProfileManifest('web-smoke', dir)
  const probe = join(dir, 'node_modules', probeName)
  await mkdir(probe, { recursive: true })
  await writeFile(join(probe, 'package.json'), JSON.stringify({
    name: probeName, version: '1.0.0', type: 'module', main: './index.js',
    engines: { dsh: dshVersion }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(probe, 'index.js'), probeSource)
  await writeFile(join(probe, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: probeName, name: probeName, config }] }]))
  manifest.dependencies[probeName] = '1.0.0'
  if (plugin) {
    const link = join(dir, 'node_modules', plugin.name)
    await mkdir(dirname(link), { recursive: true })
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    // Check the actual Loader's resolved manifest in the isolated child. The
    // parent's global npm search paths can contain an unrelated copy.
    assert.equal(await realpath(link), target)
    manifest.dependencies[plugin.name] = plugin.version
  }
  writeProfileManifest(dir, manifest)
  // The OS Documents folder may be resolved independently of HOME.
  await writeFile(join(dir, 'cordis.patch.yml'), JSON.stringify([
    { id: 'ui-cua', config: { enabled: false } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'web-runtime', config: { openBrowser: false, printUrl: true } },
  ]))
  return bundles
}

export function isolatedEnvironment(root, home) {
  // Inherit no API keys, NODE_OPTIONS, proxy settings, user config or .env.
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'LANG']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
  return {
    ...env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TMP: root, TEMP: root, TMPDIR: root, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:1/v1', NO_PROXY: '127.0.0.1,localhost',
  }
}

async function smoke(root, signal, options) {
  const { plugin, cli, dshVersion } = options
  const home = join(root, 'dsh')
  const documents = join(root, 'documents')
  const packages = plugin ? [probeName, plugin.name] : [probeName]
  const config = { packages, path: '/' + randomUUID(), nonce: randomUUID() }
  await mkdir(documents)
  const bundles = await prepare(home, documents, config, options)
  signal.throwIfAborted()
  const host = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: root, env: isolatedEnvironment(root, home), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stopped = new Promise(resolve => host.once('close', resolve))
  let diagnostics = ''
  host.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3000) })
  try {
    const origin = await new Promise((resolve, reject) => {
      host.once('error', reject)
      host.once('close', (code, reason) => reject(Error('dsh web exited before readiness: ' + (reason ?? code))))
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      let output = ''
      host.stdout.setEncoding('utf8').on('data', chunk => {
        output = (output + chunk).slice(-4096)
        // Keep only the loopback origin. Never log or follow the sign-in URL.
        const match = output.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+)\/\?token=/mu)
        if (match) resolve(match[1])
      })
    })
    async function get(path) {
      const response = await fetch(origin + path, { signal, redirect: 'error' })
      assert.equal(response.status, 200, 'Unexpected HTTP status for ' + path)
      return response.json()
    }
    assert.equal((await get('/manifest.webmanifest')).short_name, 'DSH', 'Missing official Web frontend')
    const result = await get(config.path)
    assert.equal(result.nonce, config.nonce, 'Unexpected probe response')
    assert.deepEqual(result.bundles, bundles, 'Web skipped a bundle')
    for (const name of config.packages) {
      const enabled = result.entries.filter(row => !row.disabled && (row.name === name || row.name.startsWith(name + '/')))
      assert.ok(enabled.length, 'No enabled Web entry for ' + name)
      for (const row of enabled) {
        assert.ok(row.local, 'Wrong package resolved for ' + row.name)
        // Cordis FiberState.ACTIVE in the pinned app-boot startup diagnostics.
        assert.equal(row.state, 2, 'Inactive Web entry: ' + row.id + ' (' + row.name + ')')
      }
    }
    assert.equal(host.exitCode ?? host.signalCode, null, 'Web stopped during checks')
    signal.throwIfAborted()
    return { dshVersion, frontend: 'DSH', entries: result.entries }
  } catch (error) {
    if (diagnostics) console.error(diagnostics.replace(/token=\S+/gu, 'token=[redacted]'))
    throw error
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill()
    const force = setTimeout(() => host.kill('SIGKILL'), 7000)
    await stopped
    clearTimeout(force)
  }
}

export async function webSmoke({ checkPlugin, verifyRuntime }) {
  const { values } = parseArgs({ options: { runtime: { type: 'string' }, plugin: { type: 'string' } } })
  if (!values.runtime?.trim() || (values.plugin !== undefined && !values.plugin.trim())) {
    throw Error('Use --runtime <prepared directory> [--plugin <trusted bundle directory>]')
  }
  const runtime = resolve(values.runtime)
  const { dshVersion } = await verifyRuntime(runtime)
  const target = values.plugin && await realpath(resolve(values.plugin))
  const plugin = target && await checkPlugin(runtime, target)
  if (plugin) {
    assert.match(plugin.name, /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u, 'Expected an npm package name')
    assert.notEqual(plugin.name, probeName)
    assert.ok(plugin.dsh?.bundle, '--plugin requires a dsh.bundle with a Web entry')
  }
  const modules = join(runtime, 'node_modules/@deepseek-ai')
  const cli = join(modules, 'dsh/lib/bin.js')
  const { PROFILE_TEMPLATES } = await import(pathToFileURL(join(modules, 'dsh-official-bundles/lib/index.js')))
  const { initProfile, readProfileManifest, writeProfileManifest } =
    await import(pathToFileURL(join(modules, 'dsh-app-boot/lib/index.js')))

  const controller = new AbortController()
  const interrupt = () => controller.abort(Error('Web smoke interrupted'))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const root = await mkdtemp(join(tmpdir(), 'eduwork-web-smoke-'))
  let result
  try {
    result = await smoke(root, AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]), {
      target, plugin, cli, dshVersion, PROFILE_TEMPLATES, initProfile, readProfileManifest, writeProfileManifest,
    })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
  controller.signal.throwIfAborted()
  console.log(JSON.stringify(result, null, 2))
}
