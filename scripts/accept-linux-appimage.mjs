// Acceptance runs the final image, never the unpacked build candidate.
// Private profiles/logs stay in the workspace; only the summary is publishable.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { openSync, closeSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, symlink, rm, readFile, readdir, realpath, writeFile, access } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { release } from 'node:os'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { isMainModule, readJSON, sha256File, writeJSON } from './lib/build-util.mjs'
import { parse } from '../dsh-host/vendor/jsonc-parser/parser.js'

const script = fileURLToPath(import.meta.url)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const running = new Set()

export async function linuxRuntimeAlias(output) {
  // Chromium and Secret Service use short Unix socket paths. Only the alias
  // lives in /tmp; profiles and extracted AppImage bytes remain in the workspace.
  const directory = await mkdtemp('/tmp/ew-test-')
  try {
    const root = join(directory, 'data')
    await symlink(resolve(output), root, 'dir')
    return { root, dispose: () => rm(directory, { recursive: true, force: true }) }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

export function assertLinuxAcceptance(report, asset, sourceIdentity) {
  assert.equal(report.validationProfile, 'linux-appimage-startup-v1')
  assert.equal(report.passed, true, 'Linux startup acceptance must pass before publication staging')
  assert.equal(report.asset.name, basename(asset.output))
  assert.equal(report.asset.sha256, asset.sha256, 'Acceptance must identify the packaged AppImage')
  assert.deepEqual(report.sourceIdentity, sourceIdentity, 'Acceptance must identify the current source')
  for (const name of ['startupAndHost', 'firstConfiguration', 'rendererSandbox', 'restrictedUserNamespaces']) {
    assert.equal(report.checks[name]?.passed, true, `Missing Linux acceptance check: ${name}`)
  }
}

function launch(command, args, { env = process.env, log, input = '', cleanupGraceMs = 0 } = {}) {
  const fd = openSync(log, 'w', 0o600)
  const child = spawn(command, args, { env, detached: true, stdio: ['pipe', fd, fd] })
  closeSync(fd)
  running.add(child)
  child.cleanupGraceMs = cleanupGraceMs
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  child.finished = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  child.finished.catch(() => {})
  return child
}

async function stop(child) {
  if (!child?.pid) return
  try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
  await Promise.race([child.finished.catch(() => {}), sleep(2000)])
  // xvfb-run can exit before its session helper finishes cleaning detached apps.
  if (child.cleanupGraceMs) {
    try { process.kill(-child.pid, 0); await sleep(child.cleanupGraceMs) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  // A launcher can exit before its helpers. Kill the remaining process group.
  try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
  running.delete(child)
}

async function finish(child, timeoutMs) {
  let timer
  try {
    return await Promise.race([child.finished, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Linux acceptance process timed out')), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}

async function checked(command, args, options, timeoutMs = 120000) {
  const child = launch(command, args, options)
  try {
    const exit = await finish(child, timeoutMs)
    assert.equal(exit.code, 0, `${basename(command)} failed (${exit.code ?? exit.signal}); see private acceptance logs`)
    return exit
  } finally { await stop(child) }
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function isolatedEnvironment(root) {
  const env = { ...process.env }
  // Do not inherit user profiles, Node injectors, or an AppImage escape hatch.
  for (const key of Object.keys(env)) {
    if (/^(?:EDUWORK_|DSH_|ELECTRON_|APPIMAGE|APPDIR|NODE_OPTIONS$|NODE_PATH$)/.test(key)) delete env[key]
  }
  for (const [key, subdir] of Object.entries({ XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'run', TMPDIR: 'tmp' })) {
    env[key] = join(root, subdir)
    await mkdir(env[key], { recursive: true, mode: 0o700 })
  }
  return env
}

export function assertInitializedConfiguration(actualText, templateText) {
  const decode = text => {
    const errors = []
    const value = parse(text, errors, { allowTrailingComma: true })
    assert.deepEqual(errors, [], 'Initialized configuration must be valid JSONC')
    assert.equal(value?.schemaVersion, 1)
    return value
  }
  // First boot materializes additional defaults and updates help comments.
  // Every bundled value (including empty arrays) must survive unchanged.
  const contains = (actual, expected) => {
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual))
      for (const [key, value] of Object.entries(expected)) contains(actual[key], value)
    } else assert.deepEqual(actual, expected)
  }
  contains(decode(actualText), decode(templateText))
}

export function assertRendererSandbox(status, browserStatus) {
  const field = (text, key) => text.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim()
  assert.equal(field(status, 'Seccomp'), '2', 'Renderer must use kernel seccomp filtering')
  assert.equal(field(status, 'NoNewPrivs'), '1', 'Renderer must not gain privileges')
  const depth = text => field(text, 'NSpid')?.split(/\s+/).length ?? 0
  assert.ok(depth(browserStatus) > 0 && depth(status) > depth(browserStatus), 'Renderer must have a nested PID namespace')
}

async function verifyConfiguration(product, env, distribution) {
  const root = join(env.XDG_CONFIG_HOME, `${distribution}-electron`, 'config')
  const template = join(product, 'resources/desktop')
  assertInitializedConfiguration(await readFile(join(root, 'eduwork.jsonc'), 'utf8'), await readFile(join(template, 'eduwork.jsonc'), 'utf8'))
  const examples = await readdir(join(template, 'examples'), { recursive: true, withFileTypes: true })
  let count = 0
  for (const entry of examples) {
    if (!entry.isFile()) continue
    const source = join(entry.parentPath, entry.name)
    const relative = source.slice(join(template, 'examples').length + 1)
    assert.equal(await sha256File(join(root, 'examples', relative)), await sha256File(source))
    count++
  }
  assert.ok(count > 0, 'Bundled configuration examples must be initialized')
  return { passed: true, bundledConfigurationValuesPreserved: true, exampleHashesMatch: true, examples: count, isolatedUserDirectory: true }
}

async function sessionAcceptance({ appimage, product, output, coreRoot, releaseChecks, upgradeHash }) {
  const originalAppImage = appimage
  const checks = {}
  const report = { passed: false, checks }
  let step = 'secret-service'
  let alias
  try {
    alias = await linuxRuntimeAlias(output)
    const identity = await readJSON(join(product, 'assembly.json'))
    const env = await isolatedEnvironment(join(alias.root, 'normal'))
    const profile = join(env.XDG_CONFIG_HOME, identity.distribution + '-electron')
    const preferences = join(profile, 'data/state/update-preferences.json')
    if (upgradeHash) {
      assert.ok(releaseChecks && identity.distribution === 'eduwork' && /^[0-9a-f]{64}$/.test(upgradeHash))
      const dir = await mkdtemp(join(output, 'upgrade-'))
      const copy = join(dir, basename(appimage))
      await copyFile(appimage, copy)
      assert.equal(await sha256File(copy), await sha256File(appimage))
      appimage = copy
      await mkdir(join(profile, 'data/state'), { recursive: true })
      await writeJSON(preferences, { schemaVersion: 1, policy: 'stable', source: 'user' })
    }
    const keyring = launch('gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets', `--control-directory=${join(env.XDG_RUNTIME_DIR, 'keyring')}`],
      { env, log: join(output, 'keyring.log'), input: randomBytes(24).toString('hex') + '\n' })
    // Wait for the actual Secret Service, not a successful daemon spawn.
    await checked('gdbus', ['wait', '--session', '--timeout', '15', 'org.freedesktop.secrets'], { env, log: join(output, 'secret-service.log') }, 20000)
    assert.equal(keyring.exitCode, null, 'Temporary keyring exited')
    step = 'desktop-launch'
    const port = await freePort()
    const app = launch(appimage, ['--ozone-platform=x11', '--disable-gpu', `--remote-debugging-port=${port}`], { env, log: join(output, 'desktop.log') })
    const cdp = `http://127.0.0.1:${port}`
    let ready = false
    for (const deadline = Date.now() + 60000; Date.now() < deadline;) {
      if (app.exitCode !== null || app.signalCode) throw new Error('AppImage exited before renderer startup')
      const pages = await fetch(cdp + '/json/list', { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => [])
      if (pages.some(page => page.url.startsWith('dsh-app://app/'))) { ready = true; break }
      await sleep(250)
    }
    assert.ok(ready, 'Final AppImage debugger did not become ready')
    // CDP is available while the boot screen is still preparing the Host.
    const { chromium } = createRequire(join(product, 'd/package.json'))('playwright-core')
    step = 'workbench-ready'
    const readyBrowser = await chromium.connectOverCDP(cdp)
    try {
      const page = readyBrowser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('dsh-app://app/'))
      await page.getByRole('button', { name: /^(新建会话|New session)$/i }).first().waitFor({ timeout: 90000 })
    } finally { await readyBrowser.close() }
    step = 'desktop-smoke'
    await checked(process.execPath, [join(coreRoot, 'dsh-electron/tests/desktop-smoke.mjs'), '--product', product, '--cdp', cdp,
      '--evidence', join(output, 'desktop-smoke'), '--launch-only', ...(releaseChecks ? ['--linux-release-checks'] : [])], { env, log: join(output, 'desktop-smoke.log') }, 90000)
    const smoke = await readJSON(join(output, 'desktop-smoke/result.json'))
    assert.equal(smoke.passed, true)
    assert.ok(smoke.checks.some(c => c.name === 'settings-over-official-pipe' && c.passed))
    if (releaseChecks) {
      assert.ok(smoke.checks.some(c => c.name === 'linux-appimage-update-panel' && c.passed))
      const id = 'org.eduwork.' + identity.distribution + '.electron'
      const link = join(env.XDG_DATA_HOME, id, 'launch')
      assert.equal(await realpath(link), await realpath(appimage))
      const entry = await readFile(join(env.XDG_DATA_HOME, 'applications', id + '.desktop'), 'utf8')
      assert.match(entry, /^X-EduWork-Managed=true$/m)
      checks.applicationMenu = { passed: true }
    }
    checks.startupAndHost = { passed: true, launchMode: 'AppImage-FUSE', checks: smoke.checks.map(c => c.name) }
    step = 'configuration'
    checks.firstConfiguration = await verifyConfiguration(product, env, identity.distribution)
    step = 'renderer-sandbox'

    const browser = await chromium.connectOverCDP(cdp)
    try {
      const session = await browser.newBrowserCDPSession()
      const { processInfo } = await session.send('SystemInfo.getProcessInfo')
      const main = processInfo.find(p => p.type === 'browser')
      const renderers = processInfo.filter(p => p.type === 'renderer')
      assert.ok(main && renderers.length > 0, 'Final AppImage must have live renderers')
      const browserStatus = await readFile(`/proc/${main.id}/status`, 'utf8')
      for (const renderer of renderers) {
        assertRendererSandbox(await readFile(`/proc/${renderer.id}/status`, 'utf8'), browserStatus)
      }
      checks.rendererSandbox = { passed: true, renderers: renderers.length, kernelSeccomp: true, noNewPrivileges: true, nestedPIDNamespace: true }
      await session.detach()
      if (upgradeHash) {
        step = 'upgrade-discovery'
        const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('dsh-app://app/'))
        await page.evaluate(() => window.dispatchEvent(new Event('eduwork:open-updates')))
        const panel = page.locator('[data-eduwork-update-panel][data-appimage-updates="true"]')
        const download = panel.getByRole('button', { name: '下载更新', exact: true })
        await download.waitFor({ timeout: 40000 })
        const version = (await panel.innerText()).match(/发现新版本 (\d+\.\d+\.\d+)\b/)?.[1]
        assert.ok(version)
        const name = 'EduWork-' + version + '-linux-x86_64.AppImage'
        const target = resolve(appimage, '..', name)
        const start = join(profile, 'logs/desktop-start.json')
        const before = await readJSON(start)
        const config = join(profile, 'config/eduwork.jsonc')
        const original = await readFile(config, 'utf8')
        step = 'upgrade-download'
        await download.click()
        const install = panel.getByRole('button', { name: '立即重启更新', exact: true })
        await install.waitFor({ timeout: 120000 })
        step = 'upgrade-digest'
        const pending = join(env.XDG_CACHE_HOME, 'eduwork-appimage-eduwork-updater/pending', name)
        assert.equal(await sha256File(pending), upgradeHash)
        await access(appimage)
        step = 'upgrade-install'
        await install.click()
        assert.equal((await finish(app, 45000)).code, 0)
        assert.equal(await sha256File(target), upgradeHash)
        step = 'upgrade-relaunch'
        for (const deadline = Date.now() + 75000; Date.now() < deadline;) {
          const next = await readJSON(start).catch(() => null)
          if (next?.productVersion === version && next.pid !== before.pid && Number.isSafeInteger(next.pid) && next.pid > 1) {
            // This PID is recorded by the new native bridge in our isolated
            // profile. argv[0] is mutable, so use the kernel's executable link.
            step = 'upgrade-executable'
            const exe = await realpath('/proc/' + next.pid + '/exe')
            step = 'upgrade-layout'
            assert.ok(exe.endsWith('/usr/lib/eduwork/eduwork.bin'))
            step = 'upgrade-mount'
            const descriptor = await readJSON(resolve(exe, '../resources/app/eduwork.desktop.json'))
            assert.equal(descriptor.productVersion, version)
            assert.equal(descriptor.distribution, identity.distribution)
            step = 'upgrade-runtime'
            const shell = await readJSON(resolve(exe, '../resources/app/source-receipt.json'))
            assert.equal(next.dshVersion, shell.dshVersion)
            try {
              step = 'upgrade-configuration'
              const after = await readFile(config, 'utf8')
              assertInitializedConfiguration(after, original)
              assert.deepEqual(parse(after), parse(original))
              step = 'upgrade-preferences'
              assert.equal((await readJSON(preferences)).policy, 'stable')
              step = 'upgrade-live'
              await sleep(2000)
              assert.equal(await realpath('/proc/' + next.pid + '/exe'), exe)
              checks.fullUpgrade = { passed: true, version, sha256: upgradeHash, newProcess: true,
                configurationPreserved: true, configurationBytesUnchanged: original === after, stableSubscription: true }
            } finally {
              if (await realpath('/proc/' + next.pid + '/exe').catch(() => null) === exe) process.kill(next.pid, 'SIGTERM')
            }
            break
          }
          await sleep(500)
        }
        assert.ok(checks.fullUpgrade)
      }
    } finally { if (browser.isConnected()) await browser.close() }
    await stop(app)

    // Bind a synthetic sysctl only inside the test namespace. --disable-userns
    // also denies real nested user namespaces: this is not just a mocked flag.
    // Bubblewrap needs a real bind destination. Only the running desktop needs the short socket alias.
    step = 'restricted-userns'
    const restricted = join(await realpath(output), 'restricted')
    const restrictedEnv = await isolatedEnvironment(restricted)
    const flag = join(restricted, 'apparmor_restrict_unprivileged_userns')
    await writeFile(flag, '1\n')
    const namespaceArgs = ['--unshare-user', '--disable-userns', '--assert-userns-disabled', '--die-with-parent',
      '--ro-bind', '/', '/', '--bind', restricted, restricted, '--proc', '/proc', '--dev', '/dev',
      '--tmpfs', '/proc/sys/kernel', '--ro-bind', flag, '/proc/sys/kernel/apparmor_restrict_unprivileged_userns', '--']
    const probe = launch('bwrap', [...namespaceArgs, 'sh', '-c',
      'test "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = 1 || exit 2; if unshare --user true; then exit 3; fi; echo userns-denied'],
    { env: restrictedEnv, log: join(output, 'restricted-probe.log') })
    try { assert.equal((await finish(probe, 15000)).code, 0) } finally { await stop(probe) }
    assert.match(await readFile(join(output, 'restricted-probe.log'), 'utf8'), /userns-denied/)
    const denied = launch('bwrap', [...namespaceArgs, originalAppImage, '--appimage-extract-and-run', '--ozone-platform=x11', '--disable-gpu'],
      { env: restrictedEnv, log: join(output, 'restricted-desktop.log') })
    let deniedExit
    try { deniedExit = await finish(denied, 45000) } finally { await stop(denied) }
    assert.notEqual(deniedExit.code, 0, 'Restricted AppImage must not start without its sandbox')
    assert.notEqual(deniedExit.code, null, 'The launcher must report an ordinary failing exit status')
    const log = await readFile(join(output, 'restricted-desktop.log'), 'utf8')
    assert.match(log, /EduWork launch failed; the Electron sandbox was not disabled/)
    assert.match(log, /AppArmor restrict_unprivileged_userns=1/)
    assert.match(log, /zygote_host_impl_linux|No usable sandbox|SUID sandbox helper binary/, 'Electron must diagnose sandbox startup rejection')
    await assert.rejects(access(join(restrictedEnv.XDG_CONFIG_HOME, `${identity.distribution}-electron`, 'config/eduwork.jsonc')),
      { code: 'ENOENT' }, 'Sandbox rejection must precede Host/config initialization')
    checks.restrictedUserNamespaces = { passed: true, sysctl: 1, kernelDenial: 'bubblewrap-disable-userns', launchMode: 'AppImage-extract-and-run', exitCode: deniedExit.code, compatibilityMessage: true, configurationNotCreated: true }
    report.passed = true
  } catch (error) {
    // Raw errors may include paths, profile contents or request data. Export
    // only the checkpoint and fixed classifications for ephemeral runners.
    const log = await readFile(join(output, 'desktop.log'), 'utf8').catch(() => '')
    const smoke = await readJSON(join(output, 'desktop-smoke/result.json')).catch(() => null)
    report.failure = { step, completed: smoke?.checks?.filter(row => row.passed).length ?? 0,
      eligibility: log.match(/AppImage eligibility: (disabled|mount|version|metadata|ownership|permissions)\b/)?.[1],
      code: /^(?:EACCES|EPERM|ENOENT|ESRCH|ERR_ASSERTION)$/.test(error.code) ? error.code : undefined,
      signals: Object.entries({
        updateInit: /AppImage updater initialization failed/, updateUnavailable: /AppImage update handoff unavailable/,
        updater: /AppImageUpdater|DesktopUpdateCoordinator|electron-updater/, module: /Cannot find module|ERR_MODULE_NOT_FOUND/,
        runtime: /TypeError|ReferenceError|SyntaxError/, keyring: /safeStorage|credential encryption|keyring/i,
        sandbox: /No usable sandbox|zygote_host_impl_linux/, appimageMount: /Cannot mount AppImage|failed to open fuse/,
      }).filter(([, pattern]) => pattern.test(log)).map(([name]) => name) }
    report.error = error.message
    throw error
  } finally {
    await Promise.all([...running].map(stop))
    await alias?.dispose()
    await writeJSON(join(output, 'session-result.json'), report)
  }
}

export async function acceptLinuxAppImage({ appimage, product, output, coreRoot, sourceIdentity, releaseChecks = false, upgradeHash }) {
  appimage = resolve(appimage); product = resolve(product); output = resolve(output); coreRoot = resolve(coreRoot)
  await mkdir(output, { recursive: false })
  const result = { schemaVersion: 1, validationProfile: 'linux-appimage-startup-v1', passed: false,
    asset: { name: basename(appimage), sha256: await sha256File(appimage) }, sourceIdentity, checks: {} }
  try {
    const os = await readFile('/etc/os-release', 'utf8')
    result.environment = { distribution: os.match(/^ID=(.*)$/m)?.[1]?.replaceAll('"', ''),
      version: os.match(/^VERSION_ID=(.*)$/m)?.[1]?.replaceAll('"', ''), kernel: release(),
      display: 'Xvfb-X11', gpu: 'disabled',
      apparmorRestrictUnprivilegedUserns: await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').then(v => v.trim()).catch(error => { if (error.code === 'ENOENT') return 'unavailable'; throw error }) }
    await checked('xvfb-run', ['-a', '-s', '-screen 0 1440x1000x24 -nolisten tcp', 'dbus-run-session', '--', process.execPath, script,
      '--session', '--appimage', appimage, '--product', product, '--output', output, '--core-root', coreRoot, ...(releaseChecks ? ['--linux-release-checks'] : []),
      ...(upgradeHash ? ['--upgrade-sha256', upgradeHash] : [])],
    { log: join(output, 'environment.log'), cleanupGraceMs: 5000 }, upgradeHash ? 660000 : 360000)
    Object.assign(result, await readJSON(join(output, 'session-result.json')))
    if (upgradeHash) assert.equal(result.checks.fullUpgrade?.sha256, upgradeHash)
    assert.equal(result.passed, true)
    assert.equal(await sha256File(appimage), result.asset.sha256, 'AppImage changed during acceptance')
    return result
  } catch (error) {
    result.passed = false
    const partial = await readJSON(join(output, 'session-result.json')).catch(() => null)
    result.checks = partial?.checks ?? {}
    if (partial?.failure) {
      result.failure = partial.failure
      console.error('Linux acceptance checkpoint', JSON.stringify(result.failure))
    }
    result.error = 'Linux AppImage acceptance failed; inspect the private workspace acceptance logs.'
    throw error
  } finally { await writeJSON(join(output, 'result.json'), result) }
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({ options: { session: { type: 'boolean' }, 'linux-release-checks': { type: 'boolean' }, ...Object.fromEntries(['appimage', 'product', 'output', 'core-root', 'upgrade-sha256'].map(key => [key, { type: 'string' }])) } })
  if (!values.appimage || !values.product || !values.output || !values['core-root']) throw new Error('Use --appimage --product --output --core-root')
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    Promise.allSettled([...running].map(stop)).finally(() => process.exit(1))
  })
  const options = { appimage: values.appimage, product: values.product, output: values.output, coreRoot: values['core-root'], releaseChecks: values['linux-release-checks'] }
  if (values.session) await sessionAcceptance({ ...options, upgradeHash: values['upgrade-sha256'] })
  else await acceptLinuxAppImage(options)
}
