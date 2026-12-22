// Lists the Gateway RPCs and streams and Connection's exact /api Fetch routes
// that a DSH Runtime's official Web composition with this plugin installed
// registers on this platform, for the gate's coverage test (test/gate/*.json).
// The Gateway's own $events are not registrations, and routes registered on the
// web server directly never reach the tunnel. Boots the Runtime once with a
// temporary DSH_HOME and HOME, checks through a probe plugin that every bundle
// started, every enabled entry is active and this plugin's bundle and entries
// are this checkout, reads the live registrations, and stops it. The probe reads two Host internals, the Gateway's SRC claims and
// Connection's route table, as the earlier snapshots were taken. After a DSH
// upgrade, run it and classify in src/gate/gate.ts whatever the test reports.
//
//   node scripts/build.ts
//   node scripts/list-endpoints.ts --runtime <prepared Runtime> --output test/gate/dsh-<version>-web.json
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const { values } = parseArgs({ options: { runtime: { type: 'string' }, output: { type: 'string' } } })
if (!values.runtime || !values.output) throw new Error('Use --runtime <prepared DSH Runtime> --output <file>')
const modules = join(resolve(values.runtime), 'node_modules/@deepseek-ai')
const plugin = fileURLToPath(new URL('..', import.meta.url))
const read = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T
const manifest = await read<{ name: string; version: string }>(join(plugin, 'package.json'))
const dshVersion = (await read<{ version: string }>(join(modules, 'dsh/package.json'))).version
const { PROFILE_TEMPLATES } = await import(pathToFileURL(join(modules, 'dsh-official-bundles/lib/index.js')).href) as {
  PROFILE_TEMPLATES: { web: { bundles: string[] } }
}
type ProfileManifest = { dependencies: Record<string, string> }
const boot = await import(pathToFileURL(join(modules, 'dsh-app-boot/lib/index.js')).href) as {
  initProfile(dir: string, bundles: string[]): void
  readProfileManifest(name: string, dir: string): ProfileManifest
  writeProfileManifest(dir: string, manifest: ProfileManifest): void
}

const PROBE_NAME = 'eduwork-endpoint-probe'
const PROBE = `
import { realpathSync } from 'node:fs'
export const inject = ['webServer', 'connection', 'typert', 'typertGateway', 'loader', 'profileContext', 'pluginPackages']
const original = value => value[Symbol.for('cordis.original')] ?? value
export function apply(ctx, config) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: config.path, auth: 'anonymous',
    resource: async () => {
      try {
        const inactive = []
        const plugin = []
        for (const entry of ctx.loader.entries()) {
          if (entry.disabled) continue
          const { id, name } = entry.options
          // Cordis FiberState.ACTIVE; app-boot's startup audit treats every other state of an enabled entry as a failure.
          if (entry.fiber?.state !== 2) inactive.push(id + ' (' + name + ')')
          if (name === config.plugin || name.startsWith(config.plugin + '/')) {
            plugin.push(realpathSync(ctx.pluginPackages.packageOf(name, entry.parent.tree.ctx.baseUrl).dir))
          }
        }
        const { resolveBundleDir } = await import(config.appBoot)
        const bundle = realpathSync(resolveBundleDir('dsh', config.plugin, ctx.profileContext.installAnchor, ctx.profileContext.dir))
        const endpoints = new Set(ctx.typert.local.list().map(d => d.namespace + '/' + d.method))
        for (const endpoint of original(ctx.typertGateway).collectSrcClaims()) endpoints.add(endpoint)
        const routes = [...original(ctx.connection).fetchRoutes.keys()]
        return Response.json({ bundles: ctx.profileContext.startedBundles, inactive, bundle, plugin, endpoints: [...endpoints].sort(), routes: routes.sort() })
      } catch (error) {
        return new Response(String(error), { status: 500 })
      }
    },
  }))
}
`

const root = await mkdtemp(join(tmpdir(), 'eduwork-endpoints-'))
try {
  const home = join(root, 'dsh')
  const dir = join(home, 'profiles/endpoints')
  const path = '/' + randomUUID()
  const bundles = [...PROFILE_TEMPLATES.web.bundles, manifest.name, PROBE_NAME]
  boot.initProfile(dir, bundles)
  const profile = boot.readProfileManifest('endpoints', dir)
  const probe = join(dir, 'node_modules', PROBE_NAME)
  await mkdir(probe, { recursive: true })
  await writeFile(join(probe, 'package.json'), JSON.stringify({
    name: PROBE_NAME, version: '1.0.0', type: 'module', main: './index.js',
    engines: { dsh: dshVersion }, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(probe, 'index.js'), PROBE)
  await writeFile(join(probe, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: PROBE_NAME, name: PROBE_NAME, config: { path, plugin: manifest.name, appBoot: pathToFileURL(join(modules, 'dsh-app-boot/lib/index.js')).href } }] }]))
  const link = join(dir, 'node_modules', manifest.name)
  await mkdir(dirname(link), { recursive: true })
  await symlink(plugin, link, process.platform === 'win32' ? 'junction' : 'dir')
  profile.dependencies[PROBE_NAME] = '1.0.0'
  profile.dependencies[manifest.name] = manifest.version
  boot.writeProfileManifest(dir, profile)

  // Inherit no keys, proxies or user configuration; the Host needs no model.
  const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec'].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]))
  const host = spawn(process.execPath, [join(modules, 'dsh/lib/bin.js'), '--profile', 'endpoints', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMPDIR: root, TMP: root, TEMP: root,
      DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1/v1' },
  })
  const closed = once(host, 'close')
  const signal = AbortSignal.timeout(90_000)
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      let output = ''
      host.once('close', code => reject(new Error(`dsh exited before it was ready (${code})`)))
      signal.addEventListener('abort', () => reject(new Error(`dsh printed no Web address in 90 seconds:\n${output}`)), { once: true })
      host.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output = (output + chunk).slice(-4096)
        const match = output.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+)\/\?token=/mu)
        if (match?.[1] !== undefined) resolve(match[1])
      })
    })
    const response = await fetch(origin + path, { signal })
    if (!response.ok) throw new Error(`probe on dsh ${dshVersion} answered ${response.status}: ${await response.text()}`)
    const { bundles: started, inactive, bundle, plugin: entries, endpoints, routes } = await response.json() as {
      bundles: string[]; inactive: string[]; bundle: string; plugin: string[]; endpoints: string[]; routes: string[]
    }
    if (!isDeepStrictEqual(started, bundles)) throw new Error(`dsh started ${started.join(', ')} instead of ${bundles.join(', ')}`)
    if (inactive.length > 0) throw new Error(`inactive entries: ${inactive.join(', ')} (for this plugin, run node scripts/build.ts first)`)
    const local = await realpath(plugin)
    if (bundle !== local || entries.length === 0 || entries.some(dir => dir !== local)) {
      throw new Error(`${manifest.name} came from ${bundle} (bundle) and ${entries.join(', ') || 'no entry'} instead of ${local}; use a Runtime without its own copy`)
    }
    const source = `@deepseek-ai/dsh ${dshVersion} npm, dsh-base + dsh-web-app with ${manifest.name} installed; live Typert and SRC registration, exact Fetch routes`
    await writeFile(values.output, JSON.stringify({ source, endpoints, routes }, null, 2) + '\n')
    console.log(`${endpoints.length} endpoints and ${routes.length} routes written to ${values.output}`)
  } finally {
    host.kill()
    const force = setTimeout(() => host.kill('SIGKILL'), 7000)
    await closed
    clearTimeout(force)
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
