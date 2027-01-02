// Build with the desktop's own MSVC / clang recipe, independently of any
// generated files or dependencies in the upstream checkout. The Web Runtime
// and the input product remain immutable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { candidate } from '../../scripts/dsh030/check.mjs'
import { candidate040, desktop040 } from '../../scripts/dsh040/desktop-inputs.mjs'
import { copyFileTo, copyTree, readJSON, run, sha256File } from '../../scripts/lib/build-util.mjs'

const appCast = '@deepseek-ai/dsh-app-cast'
const windowsProvider = '@deepseek-ai/dsh-cua-windows'
const macProvider = '@deepseek-ai/dsh-cua-macos'
const kit = '@deepseek-ai/libreoffice-kit'
const helper = 'dsh-app-cast-helper'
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

// Build, installation and the post-signing macOS check must select the same
// inputs. A development shell cannot consume the public 0.3 helper or lock.
async function frameInputs(runtime) {
  const version = await packageVersion(runtime, appCast)
  const is040 = version === desktop040.packageVersion
  const contract = is040 ? desktop040 : await readJSON(join(candidate, 'LOCK.json'))
  assert.equal(version, contract.packageVersion, 'Unsupported frame Runtime')
  const nativeLock = join(is040 ? candidate040 : candidate, 'frame-native-inputs.json')
  return { commit: contract.commit, version, nativeLock, inputs: await readJSON(nativeLock), is040 }
}

// Match DSH scripts/cua-helper/payload.ts, including the executable bit and
// notarization ticket. CI verifies the shipped files without an upstream checkout.
async function applicationDigest(app) {
  const files = []
  async function visit(directory) {
    for (const name of await readdir(join(app, directory))) {
      const path = directory ? directory + '/' + name : name
      const stat = await lstat(join(app, path))
      if (stat.isDirectory()) await visit(path)
      else {
        assert.ok(stat.isFile(), 'Unexpected entry in CUA application: ' + path)
        files.push(path)
      }
    }
  }
  await visit('')
  const digest = createHash('sha256')
  for (const path of files.sort()) {
    const file = join(app, path)
    digest.update(path + '\0').update(await sha256File(file), 'hex')
      .update(Buffer.from([(await lstat(file)).mode & 0o111 ? 1 : 0]))
  }
  return digest.digest('hex')
}

// Both applications ship in each macOS package. A distributor must preserve
// the vendor's identity for Screen Recording, even on the non-host architecture.
export async function verifyMacCapture(runtime) {
  const { version, inputs: lock } = await frameInputs(runtime)
  assert.equal(await packageVersion(runtime, macProvider), version)
  const root = join('node_modules', macProvider)
  for (const dir of ['node_modules', 'node_modules/@deepseek-ai', root, join(root, 'native')]) {
    assert.ok((await lstat(join(runtime, dir))).isDirectory(), 'Expected real CUA directory: ' + dir)
  }
  const manifest = join(runtime, root, 'cua-helper.json')
  assert.ok((await lstat(manifest)).isFile())
  assert.equal(await sha256File(manifest), lock.cuaManifestSHA256, 'Unexpected macOS CUA manifest')
  const { applications, teamId } = await readJSON(manifest)
  const bin = join(root, 'native/bin')
  const checkDirectory = async (path, names) => {
    const absolute = join(runtime, path)
    assert.ok((await lstat(absolute)).isDirectory(), 'Expected real CUA directory: ' + path)
    assert.deepEqual((await readdir(absolute)).sort(), names.sort(), 'Unexpected CUA layout: ' + path)
  }
  await checkDirectory(bin, Object.keys(lock[macProvider]))
  const verified = []
  for (const { architecture, bundle } of applications) {
    const platform = 'darwin-' + architecture
    const directory = join(bin, platform)
    const current = join(runtime, directory, 'current.json')
    await checkDirectory(directory, [bundle, 'current.json'])
    assert.ok((await lstat(current)).isFile())
    assert.deepEqual(await readJSON(current), { bundle }, 'Unexpected CUA generation')
    await checkDirectory(join(directory, bundle), ['DSH Computer Use.app'])
    const path = join(directory, bundle, 'DSH Computer Use.app')
    const app = join(runtime, path)
    assert.ok((await lstat(app)).isDirectory())
    const expected = lock[macProvider][platform]
    assert.equal(await sha256File(join(app, 'Contents/Helpers', helper)), expected.helper, 'Unexpected macOS CUA companion')
    assert.equal(await sha256File(join(app, 'Contents/MacOS/dsh-cua-native')), expected.owner, 'Unexpected macOS CUA owner')
    assert.equal(await applicationDigest(app), bundle, 'Unexpected macOS CUA application digest')
    const identity = 'anchor apple generic and certificate leaf[subject.OU] = "' + teamId + '"'
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=' + identity, app])
    verified.push({ path, platform, teamId, bundle, ...expected })
  }
  return verified
}

async function inventory(app, runtime, platform, windowsHelper) {
  const { commit, nativeLock, inputs, is040 } = await frameInputs(runtime)
  const sdk = await packageVersion(runtime, kit)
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
    if (is040) assert.equal(hashes[helper], inputs[windowsProvider][platform]?.helper, 'Unexpected Windows CUA companion')
    assert.deepEqual(await readJSON(join(windowsHelper, helper + '.json')), { platform, sdk, sha256: hashes[helper] },
      'Capture helper SDK, platform or digest mismatch')
    assert.equal(await sha256File(join(windowsHelper, helper + '.LICENSE')), inputs[kit]['frame-forwarding/LICENSE'])
  } else {
    const applications = await verifyMacCapture(runtime)
    hashes[helper] = applications.find(item => item.platform === platform).helper
  }
  for (const license of licenses) hashes[license] = await sha256File(join(directory, license))
  return { platform, commit, sdk, inputsSHA256: await sha256File(nativeLock), hashes }
}

export async function buildFrameNatives({ upstream, desktopTools, runtime, output }) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return
  const { platform, arch } = process
  const target = platform + '-' + arch
  const { commit, version, is040, inputs } = await frameInputs(runtime)
  const scratch = await mkdtemp(join(tmpdir(), 'eduwork-frames-'))
  try {
    if (is040) {
      // The 0.4 development source may be a verified archive without .git.
      // Do not execute scripts or use prebuilt objects from the source tree.
      for (const [file, hash] of Object.entries(inputs.sources)) {
        const to = join(scratch, file)
        await copyFileTo(join(upstream, file), to)
        assert.equal(await sha256File(to), hash, 'Unexpected native source: ' + file)
      }
    } else {
      const archive = join(scratch, 'inputs.tar')
      await run('git', ['--no-replace-objects', '-C', upstream, 'archive', '--output', archive, commit,
        'apps/desktop/native/shared-texture', 'apps/desktop/scripts/native-package-builds.mjs',
        'apps/desktop/scripts/verify-shared-texture.mjs', 'apps/desktop/scripts/verify-app-cast-helper.ts',
        'packages/shared-texture/frame-forwarding/native', 'packages/computer-use/app-cast/native'])
      await run('tar', ['-xf', archive, '-C', scratch])
    }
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
      let bin
      if (is040) {
        // rc.2 ships the signed companion in CUA. Stage it for app-cast too
        // so viewing a window never requires enabling the CUA plugin.
        assert.ok(inputs[windowsProvider][target], 'No locked Windows CUA companion for ' + target)
        assert.equal(await packageVersion(runtime, windowsProvider), version)
        bin = join(runtime, 'node_modules', windowsProvider, 'native/bin', 'win-' + arch)
      } else {
        await stagePackage(runtime, scratch, kit, inputs[kit])
        bin = join(scratch, 'node_modules', appCast, 'native/bin', target)
        // The pinned C++17 WinRT headers use <experimental/coroutine>. MSVC 14.51
        // requires an explicit opt-in (STL1011) even when no coroutine is used.
        const helperEnv = { ...env, CL: '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS' }
        await run(process.execPath, [join(scratch, 'packages/computer-use/app-cast/native/build.mjs'),
          '--arch', arch, '--output-directory', bin], { env: helperEnv, replaceEnv: true })
        const { verifyAppCastHelper } = await load('verify-app-cast-helper.ts')
        verifyAppCastHelper(scratch, arch, await packageVersion(runtime, kit))
      }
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
  const { commit, version, nativeLock } = await frameInputs(runtime)
  assert.equal(receipt.dshVersion, version, 'Frame Runtime differs from the shell version')
  assert.equal(receipt.dshCommit, commit, 'Frame Runtime differs from the shell commit')
  assert.equal(receipt.frameNatives.commit, commit, 'Frame sources differ from the shell commit')
  assert.equal(receipt.frameNatives.inputsSHA256, await sha256File(nativeLock), 'Unexpected native frame inputs')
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
    await verifyMacCapture(runtime)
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
