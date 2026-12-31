// Build with the desktop's own MSVC / clang recipe, independently of any
// generated files or dependencies in the upstream checkout. The Web Runtime
// and the input product remain immutable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { candidate } from '../../scripts/dsh030/check.mjs'
import { copyFileTo, copyTree, readJSON, run, sha256File } from '../../scripts/lib/build-util.mjs'

const appCast = '@deepseek-ai/dsh-app-cast'
const macProvider = '@deepseek-ai/dsh-cua-macos'
const kit = '@deepseek-ai/libreoffice-kit'
const helper = 'dsh-app-cast-helper'
const nativeLock = join(candidate, 'frame-native-inputs.json')
const addons = ['shared-texture-hop', 'shared-texture-ingress', 'frame-forwarding']
const helperFiles = [helper + '.exe', helper + '.json', helper + '.LICENSE']

// Only materialize reviewed compiler inputs from the two npm installations.
// The helper's static library and headers must belong to this exact SDK.
async function stagePackage(root, scratch, name, files) {
  for (const [file, hash] of Object.entries(files)) {
    const path = join('node_modules', name, file)
    const to = join(scratch, path)
    await copyFileTo(join(root, path), to)
    assert.equal(await sha256File(to), hash, 'Unexpected native input: ' + path)
  }
}

async function packageVersion(runtime, name) {
  const manifest = await readJSON(join(runtime, 'node_modules', name, 'package.json'))
  assert.equal(manifest.name, name)
  return manifest.version
}

// macOS launches its signed companion via the CUA application, which owns the
// Screen Recording grant. Never build or substitute a standalone helper here.
async function verifyMacCapture(runtime, platform) {
  const directory = join(runtime, 'node_modules', macProvider, 'native/bin', platform)
  const { bundle } = await readJSON(join(directory, 'current.json'))
  assert.match(bundle, /^[0-9a-f]{64}$/)
  const app = join(directory, bundle, 'DSH Computer Use.app')
  const expected = (await readJSON(nativeLock))[macProvider][platform]
  const hash = await sha256File(join(app, 'Contents/Helpers', helper))
  assert.equal(hash, expected.helper, 'Unexpected macOS CUA companion')
  assert.equal(await sha256File(join(app, 'Contents/MacOS/dsh-cua-native')), expected.owner, 'Unexpected macOS CUA owner')
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', app])
  return hash
}

async function inventory(app, runtime, platform, windowsHelper) {
  const { commit, packageVersion: version } = await readJSON(join(candidate, 'LOCK.json'))
  const inputs = await readJSON(nativeLock)
  const sdk = await packageVersion(runtime, kit)
  assert.equal(await packageVersion(runtime, appCast), version)
  const directory = join(app, 'lib/native', platform)
  const hashes = {}
  for (const name of addons) {
    const hash = await sha256File(join(directory, name + '.node'))
    const record = await readJSON(join(directory, name + '.json'))
    assert.equal(record.platform, platform)
    assert.equal(record.sha256, hash, 'Unexpected native addon: ' + name)
    if (name === 'frame-forwarding') {
      assert.equal(record.protocolVersion, 2)
      assert.deepEqual(record.capabilities, ['transferable-tx', 'producer-local-handles'], 'Unexpected receiver capabilities')
    }
    hashes[name] = hash
  }
  const licenses = ['frame-forwarding.LICENSE', 'node-api-headers.LICENSE']
  if (platform.startsWith('win32-')) {
    licenses.push('win-delay-load.LICENSE')
    hashes[helper] = await sha256File(join(windowsHelper, helper + '.exe'))
    assert.deepEqual(await readJSON(join(windowsHelper, helper + '.json')), { platform, sdk, sha256: hashes[helper] },
      'Capture helper SDK, platform or digest mismatch')
    assert.equal(await sha256File(join(windowsHelper, helper + '.LICENSE')), inputs[kit]['frame-forwarding/LICENSE'])
  } else {
    assert.equal(await packageVersion(runtime, macProvider), version)
    hashes[helper] = await verifyMacCapture(runtime, platform)
  }
  for (const license of licenses) hashes[license] = await sha256File(join(directory, license))
  return { platform, commit, sdk, inputsSHA256: await sha256File(nativeLock), hashes }
}

export async function buildFrameNatives({ upstream, desktopTools, runtime, output }) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return
  const { platform, arch } = process
  const target = platform + '-' + arch
  const { commit } = await readJSON(join(candidate, 'LOCK.json'))
  const inputs = await readJSON(nativeLock)
  const scratch = await mkdtemp(join(tmpdir(), 'eduwork-frames-'))
  try {
    const archive = join(scratch, 'inputs.tar')
    await run('git', ['--no-replace-objects', '-C', upstream, 'archive', '--output', archive, commit,
      'apps/desktop/native/shared-texture', 'apps/desktop/scripts/native-package-builds.mjs',
      'apps/desktop/scripts/verify-shared-texture.mjs', 'apps/desktop/scripts/verify-app-cast-helper.ts',
      'packages/shared-texture/frame-forwarding/native', 'packages/computer-use/app-cast/native'])
    await run('tar', ['-xf', archive, '-C', scratch])
    await stagePackage(desktopTools, scratch, 'node-api-headers', inputs['node-api-headers'])
    const headers = join(scratch, 'node_modules/node-api-headers')
    const desktop = join(scratch, 'apps/desktop')
    const source = join(desktop, 'native/shared-texture')
    const load = file => import(pathToFileURL(join(desktop, 'scripts', file)).href)
    const { nativeBuildEnvironment } = await load('native-package-builds.mjs')
    // Set paths after vcvarsall: its console code page can corrupt non-ASCII
    // temp paths. Keep object files in scratch even when the helper build fails.
    const env = { ...nativeBuildEnvironment(arch), TMP: scratch, TEMP: scratch, DSH_NODE_INCLUDE: join(headers, 'include') }
    await run(process.execPath, [join(source, 'scripts/build.ts'), '--arch', arch], { env, replaceEnv: true })
    const { verifySharedTextureAddons } = await load('verify-shared-texture.mjs')
    await verifySharedTextureAddons(desktop, { platform, arch })
    const directory = join(output, 'lib/native', target)
    await copyTree(join(desktop, 'lib/native', target), directory)
    await copyFileTo(join(headers, 'LICENSE'), join(directory, 'node-api-headers.LICENSE'))
    const windowsHelper = join(output, 'app-cast', target)
    if (platform === 'win32') {
      await copyFileTo(join(source, 'win-delay-load.LICENSE'), join(directory, 'win-delay-load.LICENSE'))
      await stagePackage(runtime, scratch, kit, inputs[kit])
      const bin = join(scratch, 'node_modules', appCast, 'native/bin', target)
      // The pinned C++17 WinRT headers use <experimental/coroutine>. MSVC 14.51
      // requires an explicit opt-in (STL1011) even when no coroutine is used.
      const helperEnv = { ...env, CL: '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS' }
      await run(process.execPath, [join(scratch, 'packages/computer-use/app-cast/native/build.mjs'),
        '--arch', arch, '--output-directory', bin], { env: helperEnv, replaceEnv: true })
      const { verifyAppCastHelper } = await load('verify-app-cast-helper.ts')
      verifyAppCastHelper(scratch, arch, await packageVersion(runtime, kit))
      for (const file of helperFiles) await copyFileTo(join(bin, file), join(windowsHelper, file))
    }
    return await inventory(output, runtime, target, windowsHelper)
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

// Recheck the copied payload before signing. Signatures change the binaries,
// so the build hashes must not be compared with the post-signing file manifest.
export async function installFrameNatives({ shellBuild, app, runtime, platform, receipt }) {
  assert.equal(receipt.frameNatives?.platform, platform, 'Missing or mismatched native frame build')
  const windowsHelper = join(runtime, 'node_modules', appCast, 'native/bin', platform)
  if (platform.startsWith('win32-')) {
    await mkdir(join(runtime, 'node_modules', appCast, 'native/bin'), { recursive: true })
    await mkdir(windowsHelper)
    for (const file of helperFiles) await copyFileTo(join(shellBuild, 'app-cast', platform, file), join(windowsHelper, file))
  }
  assert.deepEqual(await inventory(app, runtime, platform, windowsHelper), receipt.frameNatives,
    'Native frame payload differs from the shell build')
}

// Probe the real release paths, including the physical .asar.unpacked tree on
// Windows. No capture starts and no screen, application or document is opened.
async function checkFrameNatives(app, runtime) {
  const platform = process.platform + '-' + process.arch
  const directory = join(app, 'lib/native', platform)
  const record = await readJSON(join(directory, 'frame-forwarding.json'))
  assert.equal(record.platform, platform)
  assert.equal(record.protocolVersion, 2)
  assert.deepEqual(record.capabilities, ['transferable-tx', 'producer-local-handles'])
  const load = createRequire(import.meta.url)
  const [hop, ingress, receiver] = addons.map(name => load(join(directory, name + '.node')))
  assert.ok(receiver.createBudget(1024))
  const opened = ingress.open(process.pid, () => {})
  try {
    const connection = hop.connect(opened.endpoint, () => {})
    try { assert.ok(connection.sink) } finally { hop.close(connection.native) }
  } finally {
    await ingress.close(opened.native)
  }
  if (process.platform === 'win32') {
    const executable = join(runtime, 'node_modules', appCast, 'native/bin', platform, helper + '.exe')
    const output = execFileSync(executable, [], { encoding: 'utf8', windowsHide: true, timeout: 10_000,
      input: JSON.stringify({ id: 'probe', op: 'stop', cast: 'unused' }) + '\n' })
    const [ready, reply] = output.trim().split(/\r?\n/u).map(line => JSON.parse(line))
    assert.deepEqual(ready, { event: 'ready', protocol: 1 })
    assert.deepEqual(reply, { id: 'probe', ok: true, result: {} })
  } else {
    await verifyMacCapture(runtime, platform)
  }
  return { platform, protocolVersion: record.protocolVersion, transport: 'connected and closed',
    helper: process.platform === 'win32' ? 'ready and stopped' : 'companion signature verified' }
}

if (import.meta.main) {
  const [command, app, runtime, shellBuild] = process.argv.slice(2)
  assert.ok(app && runtime, 'Usage: frame-natives.mjs <install|check> <app> <physical runtime> [shell build]')
  if (command === 'install') {
    const receipt = await readJSON(join(shellBuild, 'source-receipt.json'))
    await installFrameNatives({ shellBuild, app, runtime, platform: process.platform + '-' + process.arch, receipt })
  } else {
    assert.equal(command, 'check')
    console.log(JSON.stringify(await checkFrameNatives(resolve(app), resolve(runtime))))
  }
}
