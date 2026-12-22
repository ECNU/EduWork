import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidatePath } from '../scripts/dsh030/check.mjs'
import { computeCiCacheKeys, countExternalLockDependencies, MIN_CACHED_PACKAGE_DEPENDENCIES } from '../scripts/ci-cache-keys.mjs'
import { buildCiCacheSummary, writeCiCacheSummary } from '../scripts/record-ci-cache-summary.mjs'

function makeLock(externalCount) {
  const packages = { '': { name: 'fixture', version: '1.0.0' } }
  for (let i = 0; i < externalCount; i += 1) {
    packages[`node_modules/pkg-${i}`] = {
      version: '1.0.0',
      resolved: `https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.0.0.tgz`,
      integrity: 'sha512-fixture',
    }
  }
  return JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages })
}

async function coreFixture() {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-ci-cache-keys-'))
  const files = {
    'config/desktop-build.json': JSON.stringify({ schemaVersion: 1, runtimeMode: 'source', sourceLock: 'third_party/dsh/candidate/LOCK.json' }),
    'config/macos-native.lock.json': '{"version":"native-a"}',
    'config/appimage.lock.json': '{"version":"appimage-a"}',
    'config/windows-native-licenses.lock.json': '{"schemaVersion":1,"whisper":{"1.8.3":{"url":"https://example.test/LICENSE","sha256":"a"}},"model":{"url":"https://example.test/M","sha256":"b"}}',
    'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json': '{"version":"node-a"}',
    'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json': '{"version":"python-a"}',
    'third_party/dsh/candidate/LOCK.json': JSON.stringify({
      schemaVersion: 1,
      repository: 'https://github.com/deepseek-ai/deepseek-harness.git',
      commit: '38a6a5c965aa99ab525161efb7cc5cf1fe62fced',
      packageVersion: '0.2.2-rc.3',
    }),
    'third_party/dsh/candidate/desktop-probe/package-lock.json': '{"lock":"desktop"}',
    'third_party/dsh/candidate/desktop-compiler/package-lock.json': '{"lock":"compiler"}',
    [candidatePath + '/npm-runtime/package-lock.json']: '{"lock":"plugin-runtime"}',
    'third_party/dsh/candidate/npm-runtime/package-lock.json': '{"lock":"runtime"}',
    'third_party/dsh/candidate/source-probe/package-lock.json': '{"lock":"source"}',
    'scripts/electron-builder/package-lock.json': '{"lock":"builder"}',
    'scripts/prepare-macos-release-inputs.mjs': 'export const fixture = true\n',
    'scripts/lib/native-compile-cache.mjs': 'export const fixture = true\n',
    'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js': 'export const fixture = true\n',
    'packages/dsh-decision/package-lock.json': makeLock(0),
    'dsh-plugins/calendar/package-lock.json': makeLock(2),
    'dsh-plugins/calendar-subscriptions/package-lock.json': makeLock(MIN_CACHED_PACKAGE_DEPENDENCIES),
    'packages/dsh-memory/package-lock.json': makeLock(25),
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
    assert.ok(a.npm_runtime_key)
    assert.ok(a.dsh_source_npm_key)
    assert.ok(!Object.values(a).some(key => /[a-f0-9]{40}/i.test(key)))
  } finally {
    await Promise.all([first.cleanup(), second.cleanup()])
  }
})

test('source-probe plugin updates do not invalidate stable npm-runtime caches', async () => {
  const fixture = await coreFixture()
  try {
    const options = { coreRoot: fixture.root, os: 'macOS', arch: 'ARM64', env: {}, exec: execWith(toolVersions) }
    const initial = await computeCiCacheKeys(options)

    await writeFile(join(fixture.root, 'third_party/dsh/candidate/source-probe/package-lock.json'), '{"lock":"plugin-patch"}')
    const afterPluginPatch = await computeCiCacheKeys(options)
    assert.notEqual(afterPluginPatch.dsh_source_npm_key, initial.dsh_source_npm_key)
    assert.equal(afterPluginPatch.npm_runtime_key, initial.npm_runtime_key)
    assert.equal(afterPluginPatch.downloads_key, initial.downloads_key)
    assert.equal(afterPluginPatch.native_key, initial.native_key)

    await writeFile(join(fixture.root, 'third_party/dsh/candidate/npm-runtime/package-lock.json'), '{"lock":"runtime-v2"}')
    const afterRuntimeUpdate = await computeCiCacheKeys(options)
    assert.notEqual(afterRuntimeUpdate.npm_runtime_key, afterPluginPatch.npm_runtime_key)
    assert.equal(afterRuntimeUpdate.dsh_source_npm_key, afterPluginPatch.dsh_source_npm_key)
  } finally { await fixture.cleanup() }
})

test('native package checks follow the plugin Runtime lock independently of the desktop', async t => {
  const fixture = await coreFixture()
  t.after(fixture.cleanup)
  const options = { coreRoot: fixture.root, os: 'Linux', arch: 'X64' }
  const desktop = await computeCiCacheKeys(options)
  const keys = id => computeCiCacheKeys({ ...options, packageId: id })
  const decision = await keys('dsh-decision')
  assert.equal(decision.pkg_runtime_enabled, 'true')
  assert.equal((await keys('dsh-memory')).pkg_runtime_enabled, 'false')
  assert.equal((await keys('dsh-calendar')).npm_runtime_key, decision.npm_runtime_key)
  assert.notEqual(decision.npm_runtime_key, desktop.npm_runtime_key)
  await writeFile(join(fixture.root, candidatePath, 'npm-runtime/package-lock.json'), '{"lock":"next"}')
  assert.notEqual((await keys('dsh-decision')).npm_runtime_key, decision.npm_runtime_key)
  assert.equal((await computeCiCacheKeys(options)).npm_runtime_key, desktop.npm_runtime_key)
})

test('lock and native toolchain changes invalidate their corresponding keys', async () => {
  const fixture = await coreFixture()
  try {
    const options = { coreRoot: fixture.root, os: 'macOS', arch: 'ARM64', env: {}, exec: execWith(toolVersions) }
    const initial = await computeCiCacheKeys(options)
    await writeFile(join(fixture.root, 'third_party/dsh/candidate/desktop-probe/package-lock.json'), '{"lock":"changed"}')
    const changedLock = await computeCiCacheKeys(options)
    assert.notEqual(changedLock.downloads_key, initial.downloads_key)
    assert.notEqual(changedLock.dsh_source_npm_key, initial.dsh_source_npm_key)
    assert.equal(changedLock.npm_runtime_key, initial.npm_runtime_key)
    assert.equal(changedLock.native_key, initial.native_key)

    await writeFile(join(fixture.root, 'config/windows-native-licenses.lock.json'), '{"schemaVersion":1,"whisper":{},"model":{}}')
    const changedLicenses = await computeCiCacheKeys(options)
    assert.notEqual(changedLicenses.downloads_key, changedLock.downloads_key)

    await writeFile(join(fixture.root, 'config/macos-native.lock.json'), '{"version":"native-b"}')
    const changedNativeLock = await computeCiCacheKeys(options)
    assert.notEqual(changedNativeLock.native_key, changedLicenses.native_key)

    const changedToolchain = await computeCiCacheKeys({
      ...options,
      exec: execWith({ ...toolVersions, cc: 'Apple clang version 19.0.0' }),
    })
    assert.notEqual(changedToolchain.native_key, changedNativeLock.native_key)
    assert.equal(changedToolchain.downloads_key, changedNativeLock.downloads_key)
  } finally { await fixture.cleanup() }
})

test('package caches skip tiny locks and remain package-scoped for heavier locks', async () => {
  const fixture = await coreFixture()
  try {
    assert.equal(countExternalLockDependencies(JSON.parse(makeLock(0))), 0)
    assert.equal(countExternalLockDependencies(JSON.parse(makeLock(3))), 3)
    const base = { coreRoot: fixture.root, os: 'Linux', arch: 'X64' }
    const decision = await computeCiCacheKeys({ ...base, packageId: 'dsh-decision' })
    const calendar = await computeCiCacheKeys({ ...base, packageId: 'dsh-calendar' })
    const subscriptions = await computeCiCacheKeys({ ...base, packageId: 'dsh-calendar-subscriptions' })
    const memory = await computeCiCacheKeys({ ...base, packageId: 'dsh-memory' })

    assert.equal(decision.pkg_npm_enabled, 'false')
    assert.equal(decision.pkg_npm_key, '')
    assert.equal(calendar.pkg_npm_enabled, 'false')
    assert.equal(calendar.pkg_npm_key, '')

    assert.equal(subscriptions.pkg_npm_enabled, 'true')
    assert.equal(memory.pkg_npm_enabled, 'true')
    assert.notEqual(subscriptions.pkg_npm_key, memory.pkg_npm_key)
    assert.ok(memory.pkg_npm_restore_key.endsWith('dsh-memory-'))
  } finally { await fixture.cleanup() }
})

test('record-ci-cache-summary writes split cache telemetry and normalizes skipped save outcomes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'eduwork-cache-summary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'evidence-public/ci-cache-summary.json')
  const stepSummary = join(dir, 'step-summary.md')
  const env = {
    CACHE_SAVE_STEP_OUTCOME: 'skipped',
    DOWNLOADS_KEY: 'dl-1',
    DOWNLOADS_HIT: 'true',
    NATIVE_KEY: '',
    NATIVE_HIT: '',
    NPM_RUNTIME_KEY: 'rt-1',
    NPM_RUNTIME_HIT: 'true',
    DSH_SOURCE_NPM_KEY: 'src-1',
    DSH_SOURCE_NPM_HIT: 'false',
    DSH_SOURCE_NPM_SAVE_OUTCOME: 'success',
  }
  const built = buildCiCacheSummary(env)
  assert.equal(built.downloads.saveOutcome, 'skipped')
  assert.equal(built.npmRuntime.cacheHit, true)
  assert.equal(built.dshSourceNpm.saveOutcome, 'success')
  writeCiCacheSummary({ output, stepSummaryPath: stepSummary, env })
  const saved = JSON.parse(await readFile(output, 'utf8'))
  assert.deepEqual(saved, built)
  assert.match(await readFile(stepSummary, 'utf8'), /### Cache summary/)
})
