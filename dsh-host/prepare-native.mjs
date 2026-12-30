// Adapt the DSH source commit pinned by the current desktop build recipe.
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { parseArgs } from 'node:util'
import { distributionPolicy } from './distribution-policy.mjs'
import { pinnedDshContract } from '../scripts/pinned-dsh-contract.mjs'
import { candidate } from '../scripts/dsh030/check.mjs'
import { candidate040, desktop040 } from '../scripts/dsh040/desktop-inputs.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
function replace(text, before, after) {
  if (text.split(before).length !== 2) throw new Error(`Pinned native Host anchor changed: ${before.slice(0, 80)}`)
  return text.replace(before, after)
}

export function adaptNativeHostProcess(input, dsh030 = false) {
  let text = input.replaceAll('\r\n', '\n').replaceAll("'./node-environment.ts'", "'./node-environment.mjs'")
  const lastParameter = dsh030
    ? '    private readonly options: DesktopHostProcessOptions = {},'
    : '    private readonly onPlatformSession?: (session: PlatformSession | null) => void,'
  if (dsh030) text = replace(text, "'./parent-authentication.ts'", "'./parent-authentication.mjs'")
  text = replace(text, lastParameter, `${lastParameter}
    private readonly product: { bootstrap?: unknown; onLog?: (chunk: string) => void; hostEntry?: string; electronNode?: boolean } = {},`)
  text = replace(text, "const entry = join(this.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')",
    `const entry = this.product.hostEntry ?? join(this.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
    const bootstrap = this.product.bootstrap === undefined ? '' : JSON.stringify(this.product.bootstrap) + '\\n'
    if (Buffer.byteLength(bootstrap) > 2048) throw new Error('Desktop bootstrap exceeds the maximum length')`)
  // Use upstream desktopNodeEnvironment when running the Host in Electron's
  // built-in Node mode (Windows); strip ELECTRON_RUN_AS_NODE when running with
  // standalone bundled Node (macOS/Linux) so external Electron editors never enter Node mode.
  const environment = dsh030 ? 'environment' : 'this.environment'
  text = replace(text, `env: desktopNodeEnvironment(this.node, undefined, ${environment}),`,
    `env: this.product.electronNode ? desktopNodeEnvironment(this.node, undefined, ${environment}) : (() => { const env = { ...${environment} }; delete env.ELECTRON_RUN_AS_NODE; return env })(),`)
  text = replace(text, "stdio: ['ignore', 'pipe', 'pipe', 'ipc'],", "stdio: ['pipe', 'pipe', 'pipe', 'ipc'],\n      windowsHide: true,")
  text = replace(text, '    this.child = child', `    child.stdin?.once('error', error => this.fail(error))
    child.stdin?.end(bootstrap)
    this.child = child`)
  text = replace(text, "    child.stderr?.setEncoding('utf8')\n    child.stderr?.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-MAX_HOST_DIAGNOSTIC_CHARS) })", '')
  text = replace(text, '    child.stdout?.pipe(process.stdout)', `    bindRedactedLog(child.stdout, this.product.onLog)
    bindRedactedLog(child.stderr, line => {
      this.stderr = (this.stderr + line).slice(-MAX_HOST_DIAGNOSTIC_CHARS)
      this.product.onLog?.(line)
    })`)
  text = replace(text, 'new DesktopHostFatalError(message.message, message.diagnostic)',
    'new DesktopHostFatalError(redactHostDiagnostic(message.message), message.diagnostic === undefined ? undefined : redactHostDiagnostic(message.diagnostic))')
  if (dsh030) {
    text = "import { watchHost } from './host-health.mjs'\n" + text
    text = replace(text, 'const receivers = channels.map(', `const health = { attach: () => watchHost(child, this.product, () => this.stopping, () => this.stderr) }
    const receivers = [health, ...channels].map(`)
  }
  return "import { bindRedactedLog, redactHostDiagnostic } from './redacted-log.mjs'\n" + text
}

export function adaptNativeHostEntry(input, dsh030 = false) {
  let text = input.replaceAll('\r\n', '\n')
  const legacyOffice = text.includes("import * as desktopOffice from './office.ts'")
  const migrationImports = "import { resolve as resolvePath } from 'node:path'\nimport { parse } from 'yaml'\nimport { stageLegacySettings, importLegacySettings } from './settings-migration.mjs'"
  text = legacyOffice ? replace(text, "import * as desktopOffice from './office.ts'", migrationImports) : migrationImports + '\n' + text
  // rc.2 no longer needs this import for desktop Office. Our settings migration
  // still needs the same official user-home resolver.
  if (!legacyOffice) text = "import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'\n" + text
  text = replace(text, "import { installPlatformSessionPublisher } from './platform-session.ts'\n", '')
  // The product manifest owns its bundled extensions as well as DSH. Using
  // the CLI manifest here makes profile resolution omit all product packages.
  text = replace(text, "const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')", "const installAnchor = join(runtimeDir, 'package.json')")
  if (dsh030) {
    text = "import { bufferDesktopStartup } from './desktop-keep-alive.mjs'\nimport { startHostHealth } from './host-health.mjs'\n" + text
    text = replace(text, '  const injections = ctx.webServer.collectIndexInjections(admission.peer)',
      `  ctx.effect(() => bufferDesktopStartup(ctx.webServer.port))
  const injections = ctx.webServer.collectIndexInjections(admission.peer)`)
    // The CLI Runtime does not ship the private Desktop composition. Compile
    // its verifier from the very same revision as the two IPC endpoints.
    text = replace(text, "'@deepseek-ai/dsh-host-authentication-desktop'", "'./authentication-desktop.js'")
    for (const module of ['authentication', 'shared-texture']) {
      text = replace(text, `'./${module}.ts'`, `'./${module}.js'`)
    }
  }
  for (const module of ['update-tasks', 'quit-inspection', 'fatal-diagnostic', 'operation-diagnostics', 'file-drag', 'office-engine']) {
    text = text.replaceAll(`'./${module}.ts'`, `'./${module}.js'`)
  }
  text = replace(text, '  const application = runProfile({', (dsh030 ? '  startHostHealth()\n' : '') +
    '  const migration = await stageLegacySettings(resolveDshHome())\n  const application = runProfile({')
  text = replace(text, 'patchFiles: [],', "patchFiles: [join(import.meta.dirname, 'distribution-policy.patch.json')],")
  // Upstream now owns loopback binding and ephemeral port selection.
  if (legacyOffice) text = replace(text, `  await ctx.plugin(desktopOffice, {
    runtimeDir,
    source: process.argv[4] ?? join(runtimeDir, '..', 'runtime', 'primary-runtime'),
    root: join(resolveDshHome(), 'dsh-runtimes', 'dsh-primary-runtime'),
  })\n`, '')
  // rc.2 registers Office tools through the Runtime composition. rc.1 still
  // imports its engine resolver, independently of the removed desktopOffice plugin.
  text = replace(text, `  installPlatformSessionPublisher(ctx, (session) => {
    if (process.connected) process.send?.({ type: 'platform-session', session })
  })`, `  // EduWork's selected composition owns Office authoring dependencies and
  // organization login. Do not install a second set of skills/account hooks.
  await ctx.loader.await()
  if (process.versions.electron) {
    // Strip ELECTRON_RUN_AS_NODE from user terminals and external subprocesses
    // while preserving it for Host-internal Node invocations (process.execPath
    // and subprocess-local's private runner) and explicit caller overrides.
    // For Windows ACL confinement runners whose target is not built-in Node,
    // preload a one-line import so the runner boots in Node mode and clears
    // ELECTRON_RUN_AS_NODE before CreateProcessAsUserW inherits its environment.
    const subprocess = ctx.get('subprocess')
    if (subprocess) {
      const hasRunAsNode = env => env && Object.keys(env).some(key => key.toUpperCase() === 'ELECTRON_RUN_AS_NODE')
      const sameExec = value => {
        if (typeof value !== 'string' || !value || !isAbsolute(value)) return false
        const left = resolvePath(value), right = resolvePath(process.execPath)
        return process.platform === 'win32' || process.platform === 'darwin' ? left.toLowerCase() === right.toLowerCase() : left === right
      }
      const clearNodeModeFlag = '--import=data:text/javascript,delete%20process.env.ELECTRON_RUN_AS_NODE'
      const scrub = spec => (hasRunAsNode(spec?.env) ? spec : { ...spec, env: { ...spec?.env, ELECTRON_RUN_AS_NODE: undefined } })
      const wrapAclRunner = spec => {
        const argv = spec?.argv
        if (!Array.isArray(argv) || argv.length < 4 || hasRunAsNode(spec?.env)) return spec
        if (argv.includes(clearNodeModeFlag)) return spec
        const sep = argv.indexOf('--')
        if (sep < 2 || sep + 1 >= argv.length) return spec
        if (!/(?:^|[\\\\/])dsh-sandbox-windows-acl[\\\\/]/i.test(String(argv[1] ?? ''))) return spec
        if (sameExec(argv[sep + 1])) return spec
        return { ...spec, argv: [argv[0], clearNodeModeFlag, ...argv.slice(1)] }
      }
      if (typeof subprocess.spawnTerminal === 'function') {
        const spawnTerminal = subprocess.spawnTerminal.bind(subprocess)
        subprocess.spawnTerminal = spec => spawnTerminal(scrub(spec))
      }
      if (typeof subprocess.spawn === 'function') {
        const spawn = subprocess.spawn.bind(subprocess)
        subprocess.spawn = spec => spawn(sameExec(spec?.argv?.[0]) ? wrapAclRunner(spec) : scrub(spec))
      }
    }
  }
  await importLegacySettings(ctx, migration, parse)`)
  return text
}

export function adaptNativeQuitInspection(input) {
  return replace(input.replaceAll('\r\n', '\n'), '    let scheduledTasks = false',
    `    // The official Schedule store includes reminders in cold sessions.
    // Those timers can fire even when agents.list() has no matching Agent.
    const schedule = ctx.get('schedule')
    let scheduledTasks = schedule !== undefined && (await schedule.catalog()).some(task => task.status === 'active')`)
    .replaceAll("'./update-tasks.ts'", "'./update-tasks.js'")
}

export function adaptNativeWebDocument(input) {
  // Node fetch decodes compressed bodies. Retain the official header filtering,
  // but preserve representation length for unencoded files (HEAD, Range and
  // download progress). Never forward the compressed body's old byte count.
  return replace(input.replaceAll('\r\n', '\n'),
    '  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name)',
    `  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name)
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const length = response.headers.get('content-length')
  if ((!encoding || encoding === 'identity') && length !== null
    && /^(0|[1-9]\\d*)$/u.test(length) && Number.isSafeInteger(Number(length))) {
    outgoing.set('content-length', length)
  }`)
}

export async function prepareNative({ upstream, output, dsh030: select030, dsh040 = false }) {
  if (select030 && dsh040) throw new Error('Select a single DSH desktop version')
  // Both versions use the private parent-authenticated transport introduced in 0.3.
  const parentAuth = dsh040 || (select030 ?? pinnedDshContract.packageVersion === '0.3.0-rc.5')
  const contract = dsh040 ? desktop040 : parentAuth ? await json(join(candidate, 'LOCK.json')) : pinnedDshContract
  const sources = await json(parentAuth ? join(dsh040 ? candidate040 : candidate, 'upstream-host.json') : new URL('./upstream-inputs-pinned-source.json', import.meta.url))
  const input = {}, outputs = {}
  for (const [path, hash] of Object.entries(sources)) {
    const bytes = await readFile(join(upstream, path))
    if (digest(bytes) !== hash) throw new Error(`Native Host source hash mismatch: ${path}`)
    input[path] = bytes.toString('utf8')
  }
  await mkdir(output, { recursive: false })
  const emit = async (path, body) => {
    await mkdir(dirname(join(output, path)), { recursive: true })
    await writeFile(join(output, path), body)
    outputs[path] = digest(body)
  }
  const transform = text => stripTypeScriptTypes(text, { mode: 'transform' })
  await emit('host-process.mjs', transform(adaptNativeHostProcess(input['apps/desktop/src/host-process.ts'], parentAuth)))
  await emit('redacted-log.mjs', await readFile(new URL('./redacted-log.mjs', import.meta.url), 'utf8'))
  const health = await readFile(new URL('./host-health.mjs', import.meta.url), 'utf8')
  await emit('host-health.mjs', health)
  if (parentAuth) await emit('desktop-host/lib/host-health.mjs', health)
  await emit('node-environment.mjs', transform(input['apps/desktop/src/node-environment.ts']))
  await emit('web-document.mjs', transform(adaptNativeWebDocument(input['apps/desktop/src/web-document.ts'])))
  await emit('desktop-host/lib/index.js', transform(adaptNativeHostEntry(input['apps/desktop-host/src/index.ts'], parentAuth)))
  // Keep the resolver while the pinned entry imports it. rc.2 removes this
  // module; its input must leave the source receipt when that lock is selected.
  if (input['apps/desktop-host/src/office-engine.ts'] !== undefined) {
    await emit('desktop-host/lib/office-engine.js', transform(input['apps/desktop-host/src/office-engine.ts']))
  }
  const policy = distributionPolicy()
  if (parentAuth) {
    await emit('desktop-host/lib/desktop-keep-alive.mjs', await readFile(new URL('./desktop-keep-alive.mjs', import.meta.url), 'utf8'))
    await emit('parent-authentication.mjs', transform(input['apps/desktop/src/parent-authentication.ts']))
    for (const name of ['authentication', 'shared-texture']) {
      await emit(`desktop-host/lib/${name}.js`, transform(input[`apps/desktop-host/src/${name}.ts`]))
    }
    await emit('desktop-host/lib/authentication-desktop.js', transform(input['packages/host/authentication-desktop/src/index.ts']))
    // Desktop uses only the parent credential. Never advertise a browser login.
    policy.push({ id: 'authentication-token', disabled: true }, { id: 'web-runtime', config: { openBrowser: false, printUrl: false } })
  }
  await emit('desktop-host/lib/distribution-policy.patch.json', JSON.stringify(policy, null, 2) + '\n')
  // This hook is installed after profile plugins. Prepend it so a plugin's
  // handled media/API response cannot bypass update admission.
  const admission = replace(input['apps/desktop-host/src/update-tasks.ts'].replaceAll('\r\n', '\n'),
    '  })\n  return async (action) => {', '  }, { prepend: true })\n  return async (action) => {')
  await emit('desktop-host/lib/update-tasks.js', transform(admission))
  await emit('desktop-host/lib/quit-inspection.js', transform(adaptNativeQuitInspection(input['apps/desktop-host/src/quit-inspection.ts'])))
  for (const name of ['fatal-diagnostic', 'operation-diagnostics', 'file-drag']) {
    await emit(`desktop-host/lib/${name}.js`, transform(input[`apps/desktop-host/src/${name}.ts`]))
  }
  await emit('desktop-host/lib/settings-migration.mjs', await readFile(new URL('./settings-migration.mjs', import.meta.url), 'utf8'))
  const manifest = JSON.parse(input['apps/desktop-host/package.json'])
  if (manifest.version !== contract.packageVersion) throw new Error('Host version differs from the selected lock')
  if (parentAuth) {
    // This private Host is launched directly. Its upstream bundle would also
    // enable remote-config, outside the EduWork profile.
    delete manifest.dsh
    delete manifest.dependencies['@deepseek-ai/dsh-host-authentication-desktop']
  }
  manifest.files = ['lib/']; manifest.private = true
  await emit('desktop-host/package.json', JSON.stringify(manifest, null, 2) + '\n')
  await emit('LICENSE-DeepSeek', input.LICENSE)
  await emit('desktop-host/LICENSE', input.LICENSE)
  const receipt = { schemaVersion: 1, upstreamCommit: contract.commit, upstreamVersion: contract.packageVersion, protocolVersion: 4,
    sources, outputs, nodeVersion: process.version, adaptations: [...(parentAuth ? ['upstream-parent-authentication', 'desktop-startup-keep-alive-buffer', 'bounded-host-exit-diagnostics'] : []), 'private-stdin-bootstrap', 'bounded-redacted-log-callback',
      'recoverable-product-settings-migration', 'composition-owned-office-and-accounts', 'prepend-update-admission',
      'preserve-unencoded-response-length', 'distribution-privacy-overlay', 'cold-session-schedule-quit-inspection'] }
  await emit('receipt.json', JSON.stringify(receipt, null, 2) + '\n')
  return receipt
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { dsh030: { type: 'boolean' }, dsh040: { type: 'boolean' }, upstream: { type: 'string' }, output: { type: 'string' } } })
  if (!values.upstream || !values.output) throw new Error('Use --upstream <pinned source> --output <new directory>')
  const receipt = await prepareNative({ upstream: resolve(values.upstream), output: resolve(values.output), dsh030: values.dsh030, dsh040: values.dsh040 })
  console.log(`Prepared pinned ${receipt.upstreamVersion} Web Host and HTTP transport.`)
}
