import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeCiCacheKeys } from '../scripts/ci-cache-keys.mjs'

async function coreFixture() {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-ci-cache-keys-'))
  const files = {
    'config/desktop-build.json': JSON.stringify({ schemaVersion: 1, runtimeMode: 'source', sourceLock: 'third_party/dsh/candidate/LOCK.json' }),
    'config/macos-native.lock.json': '{"version":"native-a"}',
    'config/appimage.lock.json': '{"version":"appimage-a"}',
    'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json': '{"version":"node-a"}',
    'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json': '{"version":"python-a"}',
    'third_party/dsh/candidate/LOCK.json': JSON.stringify({
      schemaVersion: 1,
      repository: 'https://github.com/deepseek-ai/deepseek-harness.git',
      commit: '38a6a5c965aa99ab525161efb7cc5cf1fe62fced',
      packageVersion: '0.2.2-rc.3',
    }),
    'third_party/dsh/candidate/desktop-probe/package-lock.json': '{"lock":"desktop"}',
    'third_party/dsh/candidate/npm-runtime/package-lock.json': '{"lock":"runtime"}',
    'third_party/dsh/candidate/source-probe/package-lock.json': '{"lock":"source"}',
    'scripts/electron-builder/package-lock.json': '{"lock":"builder"}',
    'scripts/prepare-macos-release-inputs.mjs': 'export const fixture = true\n',
    'scripts/lib/native-compile-cache.mjs': 'export const fixture = true\n',
    'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js': 'export const fixture = true\n',
    'packages/dsh-decision/package-lock.json': '{"lock":"decision"}',
    'dsh-plugins/calendar/package-lock.json': '{"lock":"calendar"}',
    'dsh-plugins/calendar-subscriptions/package-lock.json': '{"lock":"subscriptions"}',
  }
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

const toolVersions = {
  xcodebuild: 'Xcode 26.6\nBuild version 17G12',
  cc: 'Apple clang version 18.0.0',
  cmake: 'cmake version 4.2.0',
  perl: 'This is perl 5, version 40, subversion 0',
  make: 'GNU Make 4.4',
}
const execWith = versions => async command => ({ stdout: versions[command] })

test('the same source files produce the same key from different checkout roots', async () => {
  const first = await coreFixture()
  const second = await coreFixture()
  try {
    const a = await computeCiCacheKeys({ coreRoot: first.root, os: 'macOS', arch: 'ARM64', env: {}, exec: execWith(toolVersions) })
    const b = await computeCiCacheKeys({ coreRoot: second.root, os: 'macOS', arch: 'ARM64', env: {}, exec: execWith(toolVersions) })
    assert.deepEqual(a, b)
    assert.ok(a.native_key)
    assert.ok(!Object.values(a).some(key => /[a-f0-9]{40}/i.test(key)))
  } finally {
    await Promise.all([first.cleanup(), second.cleanup()])
  }
})

test('lock and native toolchain changes invalidate their corresponding keys', async () => {
  const fixture = await coreFixture()
  try {
    const options = { coreRoot: fixture.root, os: 'macOS', arch: 'ARM64', env: {}, exec: execWith(toolVersions) }
    const initial = await computeCiCacheKeys(options)
    await writeFile(join(fixture.root, 'third_party/dsh/candidate/desktop-probe/package-lock.json'), '{"lock":"changed"}')
    const changedLock = await computeCiCacheKeys(options)
    assert.notEqual(changedLock.downloads_key, initial.downloads_key)
    assert.notEqual(changedLock.dsh_npm_key, initial.dsh_npm_key)
    assert.equal(changedLock.native_key, initial.native_key)

    await writeFile(join(fixture.root, 'config/macos-native.lock.json'), '{"version":"native-b"}')
    const changedNativeLock = await computeCiCacheKeys(options)
    assert.notEqual(changedNativeLock.native_key, changedLock.native_key)

    const changedToolchain = await computeCiCacheKeys({
      ...options,
      exec: execWith({ ...toolVersions, cc: 'Apple clang version 19.0.0' }),
    })
    assert.notEqual(changedToolchain.native_key, changedNativeLock.native_key)
    assert.equal(changedToolchain.downloads_key, changedNativeLock.downloads_key)
  } finally { await fixture.cleanup() }
})

test('package caches resolve plugin package locks and remain package-scoped', async () => {
  const fixture = await coreFixture()
  try {
    const base = { coreRoot: fixture.root, os: 'Linux', arch: 'X64' }
    const decision = await computeCiCacheKeys({ ...base, packageId: 'dsh-decision' })
    const calendar = await computeCiCacheKeys({ ...base, packageId: 'dsh-calendar' })
    const subscriptions = await computeCiCacheKeys({ ...base, packageId: 'dsh-calendar-subscriptions' })
    assert.notEqual(decision.pkg_npm_key, calendar.pkg_npm_key)
    assert.notEqual(calendar.pkg_npm_key, subscriptions.pkg_npm_key)
    assert.ok(decision.pkg_npm_restore_key.endsWith('dsh-decision-'))
  } finally { await fixture.cleanup() }
})
