import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildFrameNatives, installFrameNatives, verifyMacCapture } from '../scripts/frame-natives.mjs'
import { candidate040, desktop040 } from '../../scripts/dsh040/desktop-inputs.mjs'

const shellBuild = process.env.EDUWORK_TEST_NATIVE_SHELL
const runtime = process.env.EDUWORK_TEST_RUNTIME
const platform = process.platform + '-' + process.arch
const load = async path => JSON.parse(await readFile(path, 'utf8'))

test('the platform check rejects missing and cross-target frame builds before copying', async () => {
  for (const receipt of [{}, { frameNatives: { platform: 'darwin-arm64' } }]) {
    await assert.rejects(installFrameNatives({ platform: 'win32-x64', receipt }), /mismatched native frame build/)
  }
})

test('unsupported shells do not acquire native compiler inputs', { skip: ['win32', 'darwin'].includes(process.platform) }, async () => {
  assert.equal(await buildFrameNatives({}), undefined)
})

test('0.4 frame inputs pin the shell imports, native sources and platform helpers', async () => {
  const inputs = await load(join(candidate040, 'frame-native-inputs.json'))
  const sources = await load(join(candidate040, 'upstream-electron.json'))
  const tools = await load(join(candidate040, 'desktop-probe/package-lock.json'))
  assert.equal(tools.packages[''].dependencies['node-api-headers'], tools.packages['node_modules/node-api-headers'].version)
  const hash = /^[0-9a-f]{64}$/
  for (const name of ['channel', 'import-cache', 'ingress', 'main', 'preload', 'presenter', 'probe', 'transfer']) {
    assert.match(sources['apps/desktop/src/shared-texture/' + name + '.ts'], hash)
  }
  for (const path of ['apps/desktop/native/shared-texture/scripts/build.ts', 'apps/desktop/scripts/verify-shared-texture.mjs',
    'packages/shared-texture/frame-forwarding/native/receiver.cc']) assert.match(inputs.sources[path], hash)
  assert.match(inputs['@deepseek-ai/dsh-cua-windows']['win32-x64'].helper, hash)
  for (const platform of ['darwin-arm64', 'darwin-x64']) {
    const { helper, owner } = inputs['@deepseek-ai/dsh-cua-macos'][platform]
    assert.match(helper, hash)
    assert.match(owner, hash)
  }
})

test('a 0.4 Runtime rejects a stale frame build before installing any helper', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'eduwork-frame-version-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  const name = '@deepseek-ai/dsh-app-cast'
  const dir = join(runtime, 'node_modules', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: desktop040.packageVersion }))
  const platform = 'win32-x64'
  const frameNatives = { platform, commit: desktop040.commit, inputsSHA256: '0'.repeat(64) }
  const receipt = { dshVersion: desktop040.packageVersion, dshCommit: desktop040.commit, frameNatives }
  const install = overrides => installFrameNatives({ platform, runtime, receipt: { ...receipt, ...overrides } })
  await assert.rejects(install({ dshVersion: '0.3.0-rc.5' }), /shell version/)
  await assert.rejects(install({ frameNatives: { ...frameNatives, commit: 'stale' } }), /shell commit/)
  await assert.rejects(install({}), /Unexpected native frame inputs/)
  await assert.rejects(readFile(join(dir, 'native')), { code: 'ENOENT' })
})

// Exercise the same staging and smoke checks as a release without modifying
// the shared npm installation or launching a capture under a user's grants.
test('the actual native shell connects the frame transport and includes the capture helper',
  { skip: !shellBuild && 'Set EDUWORK_TEST_NATIVE_SHELL and EDUWORK_TEST_RUNTIME' }, async t => {
    assert.ok(runtime)
    const receipt = await load(join(shellBuild, 'source-receipt.json'))
    const root = await mkdtemp(join(tmpdir(), 'eduwork-frame-test-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const app = join(root, 'app')
    const addons = join(app, 'lib/native', platform)
    await cp(join(shellBuild, 'lib/native', platform), addons, { recursive: true })
    const modules = 'node_modules/@deepseek-ai'
    const copiedRuntime = join(root, 'product/d')
    for (const name of ['libreoffice-kit', 'dsh-app-cast', ...(process.platform === 'darwin' ? ['dsh-cua-macos'] : [])]) {
      const manifest = join(modules, name, 'package.json')
      await cp(join(runtime, manifest), join(copiedRuntime, manifest))
    }
    if (process.platform === 'darwin') {
      const provider = join(modules, 'dsh-cua-macos')
      for (const path of ['native/bin', 'cua-helper.json']) {
        await cp(join(runtime, provider, path), join(copiedRuntime, provider, path), { recursive: true })
      }
    }
    const args = { shellBuild, app, platform, receipt, runtime: copiedRuntime }
    await installFrameNatives(args)
    // Let Windows unload the three DLLs before removing the fixture.
    const probe = join(import.meta.dirname, '../scripts/frame-natives.mjs')
    const result = JSON.parse(execFileSync(process.execPath, [probe, 'check', app, copiedRuntime],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 }))
    assert.equal(result.platform, platform)
    assert.equal(result.transport, 'connected and closed')
    assert.equal(result.helper, process.platform === 'win32' ? 'ready and stopped' : 'companion signature verified')
    const bin = join(copiedRuntime, modules, 'dsh-app-cast/native/bin', platform)
    async function repeat() {
      if (process.platform === 'win32') await rm(bin, { recursive: true })
      return installFrameNatives(args)
    }
    const kit = join(copiedRuntime, modules, 'libreoffice-kit/package.json')
    const original = await load(kit)
    await writeFile(kit, JSON.stringify({ ...original, version: '0.0.0' }))
    await assert.rejects(repeat(), /Capture helper SDK|differs from the shell build/)
    await writeFile(kit, JSON.stringify(original))
    if (process.platform === 'win32' && receipt.dshVersion === desktop040.packageVersion) {
      const altered = join(root, 'altered')
      await cp(join(shellBuild, 'app-cast'), join(altered, 'app-cast'), { recursive: true })
      await writeFile(join(altered, 'app-cast', platform, 'dsh-app-cast-helper.exe'), 'tampered')
      await rm(bin, { recursive: true })
      await assert.rejects(installFrameNatives({ ...args, shellBuild: altered }), /Unexpected Windows CUA companion/)
    }
    const receiver = join(addons, 'frame-forwarding.json')
    const record = await load(receiver)
    await writeFile(receiver, JSON.stringify({ ...record, capabilities: [] }))
    await assert.rejects(repeat(), /Unexpected receiver capabilities/)
    await writeFile(receiver, JSON.stringify({ ...record, sha256: '0'.repeat(64) }))
    await assert.rejects(repeat(), /Unexpected native addon/)
    if (process.platform === 'darwin') {
      await writeFile(receiver, JSON.stringify(record))
      const applications = await verifyMacCapture(copiedRuntime)
      assert.deepEqual(applications.map(app => app.platform).sort(), ['darwin-arm64', 'darwin-x64'])
      const other = applications.find(app => app.platform !== platform)
      const contents = join(copiedRuntime, other.path, 'Contents')
      for (const [name, error] of [
        ['Helpers/dsh-app-cast-helper', /Unexpected macOS CUA companion/],
        ['MacOS/dsh-cua-native', /Unexpected macOS CUA owner/],
        ['Resources/LICENSE.frame-forwarding', /Unexpected macOS CUA application digest/],
      ]) {
        const path = join(contents, name)
        const original = await readFile(path)
        await writeFile(path, 'altered')
        await assert.rejects(repeat(), error)
        await writeFile(path, original)
      }
      const current = join(copiedRuntime, modules, 'dsh-cua-macos/native/bin', other.platform, 'current.json')
      await writeFile(current, JSON.stringify({ bundle: '0'.repeat(64) }))
      await assert.rejects(repeat(), /Unexpected CUA generation/)
    }
  })
