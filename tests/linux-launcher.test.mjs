import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, chmod, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { spawnSync } from 'node:child_process'
import { assertLinuxAcceptance, assertInitializedConfiguration, assertRendererSandbox, linuxRuntimeAlias } from '../scripts/accept-linux-appimage.mjs'
import { linuxStages } from '../scripts/lib/linux-stages.mjs'
import { digestPath } from '../scripts/lib/stage-runner.mjs'
const linux = { skip: process.platform !== 'linux' }

test('Acceptance checkpoints hash reports without reading private runtime sockets', linux, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ew-checkpoint-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const accept = linuxStages({ coreRoot: '/synthetic', receiptBase: {} }).find(stage => stage.name === 'accept')
  const socket = join(root, 'acceptance/SingletonSocket')
  await mkdir(dirname(socket), { recursive: true })
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  for (const name of ['acceptance/result.json', 'evidence-public/linux-appimage-acceptance.json']) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), JSON.stringify({ synthetic: true }))
  }
  for (const output of accept.outputs) assert.equal((await digestPath(join(root, output))).kind, 'file')
  assert.ok(accept.clean.includes('acceptance'), 'A rerun must clean its previous private profile')
})

test('Long build directories use short socket paths while keeping runtime files inside the workspace', linux, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-linux-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'long-directory-'.repeat(10))
  await mkdir(output)
  const alias = await linuxRuntimeAlias(output)
  t.after(alias.dispose)
  assert.ok(Buffer.byteLength(join(alias.root, 'normal/tmp/scoped_dirXXXXXX/SingletonSocket')) < 108)
  assert.equal(await realpath(alias.root), output)
  await writeFile(join(alias.root, 'synthetic'), 'fixture')
  await alias.dispose()
  assert.equal(await readFile(join(output, 'synthetic'), 'utf8'), 'fixture')
})

test('Sandbox acceptance rejects a renderer without kernel isolation', () => {
  const status = 'Seccomp:\t2\nNoNewPrivs:\t1\nNSpid:\t123 4\n'
  const browser = 'NSpid:\t100\n'
  assertRendererSandbox(status, browser)
  for (const changed of [status.replace('Seccomp:\t2', 'Seccomp:\t0'), status.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0'), status.replace('123 4', '123')]) {
    assert.throws(() => assertRendererSandbox(changed, browser))
  }
})

test('First-run configuration allows documented defaults but preserves every bundled value', () => {
  const template = '{"schemaVersion":1,"organizations":[],"product":{"name":"Synthetic"}}'
  assertInitializedConfiguration('// help\n{"schemaVersion":1,"organizations":[],"product":{"name":"Synthetic"},"desktop":{"closeAction":"tray"}}', template)
  for (const actual of ['{}', '{"schemaVersion":1}', template.replace('Synthetic', 'Changed'), template.replace('[]', '[{"id":"unexpected"}]'), '{invalid']) {
    assert.throws(() => assertInitializedConfiguration(actual, template))
  }
})

async function fixture(t, status = 0) {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-linux-launcher-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const payload = join(root, 'AppImage payload with spaces')
  await mkdir(payload)
  await copyFile(new URL('../dsh-electron/scripts/linux-launcher.sh', import.meta.url), join(payload, 'eduwork'))
  await chmod(join(payload, 'eduwork'), 0o755)
  await writeFile(join(payload, 'eduwork.bin'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$ARGUMENT_LOG"\nprintf '%s\\n' 'synthetic Electron diagnostic' >&2\nexit ${status}\n`)
  await chmod(join(payload, 'eduwork.bin'), 0o755)
  const log = join(root, 'arguments')
  return { root, log, run: (...args) => spawnSync(join(payload, 'eduwork'), args, { encoding: 'utf8', env: { ...process.env, ARGUMENT_LOG: log } }) }
}

test('Linux launcher preserves arguments and successful exit without weakening the sandbox', linux, async t => {
  const f = await fixture(t)
  const result = f.run('--ozone-platform=x11', 'path with spaces', '--')
  assert.equal(result.status, 0)
  assert.equal(await readFile(f.log, 'utf8'), '--password-store=gnome-libsecret\n--ozone-platform=x11\npath with spaces\n--\n')
  assert.doesNotMatch(result.stderr, /EduWork launch failed/)
})

test('Linux launcher retains failing status and original diagnostics with a compatibility message', linux, async t => {
  const f = await fixture(t, 42)
  const result = f.run()
  assert.equal(result.status, 42)
  assert.match(result.stderr, /synthetic Electron diagnostic/)
  assert.match(result.stderr, /the Electron sandbox was not disabled/)
  assert.match(result.stderr, /application-specific AppArmor userns policy/)
  assert.doesNotMatch(await readFile(f.log, 'utf8'), /--no-sandbox|--disable-gpu-sandbox/)
})

test('Linux launcher rejects sandbox-disabling flags before launching Electron', linux, async t => {
  const f = await fixture(t)
  for (const flag of ['--no-sandbox', '--no-sandbox=true', '--disable-gpu-sandbox', '--disable-gpu-sandbox=true']) {
    const result = f.run(flag)
    assert.equal(result.status, 78)
    assert.match(result.stderr, /Sandbox-disabling options are not supported/)
  }
  await assert.rejects(readFile(f.log), { code: 'ENOENT' })
})

test('Linux publication staging requires all acceptance checks bound to the actual source and image', () => {
  const asset = { output: '/synthetic/EduWork.AppImage', sha256: 'a'.repeat(64) }
  const sourceIdentity = { core: { commit: 'b'.repeat(40) } }
  const report = { validationProfile: 'linux-appimage-startup-v1', passed: true, asset: { name: 'EduWork.AppImage', sha256: asset.sha256 }, sourceIdentity,
    checks: Object.fromEntries(['startupAndHost', 'firstConfiguration', 'rendererSandbox', 'restrictedUserNamespaces'].map(name => [name, { passed: true }])) }
  assertLinuxAcceptance(report, asset, sourceIdentity)
  assert.throws(() => assertLinuxAcceptance({ ...report, passed: false }, asset, sourceIdentity))
  for (const name of Object.keys(report.checks)) assert.throws(() => assertLinuxAcceptance({ ...report, checks: { ...report.checks, [name]: { passed: false } } }, asset, sourceIdentity))
  assert.throws(() => assertLinuxAcceptance(report, { ...asset, sha256: 'c'.repeat(64) }, sourceIdentity))
  assert.throws(() => assertLinuxAcceptance(report, asset, { core: { commit: 'd'.repeat(40) } }))
  assert.ok(linuxStages({ coreRoot: '/synthetic', receiptBase: {} }).find(stage => stage.name === 'publish').requires.includes('accept'))
})
