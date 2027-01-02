import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopVersion, desktopBuildPlan, desktopBuildRecipe, validateBuildRequest } from '../scripts/desktop-build-plan.mjs'
import { windowsStages } from '../scripts/lib/windows-stages.mjs'
import { macosStages } from '../scripts/lib/macos-stages.mjs'
import { pinnedDshInputs, verifyPinnedDshReceipt } from '../scripts/pinned-dsh-contract.mjs'

test('only an explicit public dev input check selects the pinned 0.4 compiler and Runtime', async () => {
  const core = join(import.meta.dirname, '..'), version = '0.5.3-dev.20270102.1', dshVersion = '0.4.0-rc.2'
  const defaults = await desktopBuildPlan({ core, version })
  assert.equal(defaults.dshVersion, '0.3.0-rc.5')
  const { plan, verifyReceipt } = await pinnedDshInputs({ version, dshVersion })
  assert.equal(plan.dshVersion, dshVersion)
  assert.equal(plan.upstreamCommit, '29eacede0b60be1d4943f53ab40854d55a207ffd')
  assert.equal(plan.sourceLock, join(plan.core, 'third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json'))
  assert.equal(plan.developmentOnly, true)
  assert.equal(plan.automaticUpdates, false)
  const receipt = { source: 'npm-lock', dshVersion, dshCommit: plan.upstreamCommit,
    packageLockSHA256: '89aaf37dbe18a337706d1764f87e74601a9ca8be6c0e8479fb74419fba73ca2d' }
  verifyReceipt(receipt)
  assert.throws(() => verifyPinnedDshReceipt(receipt), /Runtime version/)
  for (const change of [{ source: 'source' }, { dshCommit: defaults.upstreamCommit }, { packageLockSHA256: 'a'.repeat(64) }]) {
    assert.throws(() => verifyReceipt({ ...receipt, ...change }))
  }
  for (const change of [{ version: '0.5.3' }, { version: '0.5.3-rc.1' }, { dshVersion: '0.4.0-rc.3' }, { edition: import.meta.dirname }]) {
    await assert.rejects(desktopBuildPlan({ core, version, dshVersion, ...change }), /development version|override|public-only/)
  }
})

test('desktop builds only select the pinned recipe while keeping the existing explicit name', () => {
  assert.equal(desktopBuildRecipe(), 'pinned-source')
  assert.equal(desktopBuildRecipe('pinned-source'), 'pinned-source')
  assert.throws(() => desktopBuildRecipe('npm'), /retired/)
  assert.throws(() => desktopBuildRecipe('typo'), /Unknown desktop build recipe/)
  for (const catalog of [windowsStages, macosStages]) {
    for (const recipe of [undefined, 'pinned-source']) {
      const desktop = catalog({ coreRoot: '/synthetic', recipe }).find(stage => stage.name === 'desktop')
      assert.ok(desktop.requires.includes('product'))
      assert.ok(!desktop.requires.includes('install-host'))
    }
    assert.throws(() => catalog({ recipe: 'npm' }), /retired/)
  }
})

test('product prerelease semantics are consistent across future versions', () => {
  for (const version of ['0.4.0-alpha.1', '0.4.0-beta.2', '1.0.0-rc.1', '0.3.6-dev.20260928.2']) {
    assert.deepEqual(desktopVersion(version), { version, prerelease: true, channel: 'development', automaticUpdates: true })
  }
  assert.deepEqual(desktopVersion('1.2.3'), { version: '1.2.3', prerelease: false, channel: 'stable', automaticUpdates: true })
  for (const value of ['../0.4.0', '0.4.0-alpha.0', '0.4.0-alpha.01', '00.4.0', '0.4.0+local', '0.4.0-preview']) assert.throws(() => desktopVersion(value))
})

test('publication preflight preserves main, both-platform and notes requirements', () => {
  const request = { version: '0.4.0-alpha.1', publish: true, notesApproved: true, releaseNotes: 'docs/releases/0.4.0-alpha.1.md', platform: 'both', ref: 'refs/heads/main' }
  for (const platform of ['both', 'with-linux']) {
    validateBuildRequest({...request, platform})
    for (const change of [{ref: 'refs/heads/topic'}, {notesApproved: false}, {releaseNotes: 'other.md'}]) {
      assert.throws(() => validateBuildRequest({...request, platform, ...change}))
    }
  }
  for (const platform of ['windows', 'linux', 'macos', 'macos-arm64', 'macos-x64']) {
    assert.throws(() => validateBuildRequest({...request, platform}), /Publication requires/)
  }
})

test('candidate preflight accepts all desktop workflow selections including the combined Linux build', () => {
  const request = { version: '0.5.0-dev.20261224.1', publish: false, notesApproved: false, releaseNotes: '', ref: 'refs/heads/topic' }
  for (const platform of ['both', 'with-linux', 'windows', 'linux', 'macos', 'macos-arm64', 'macos-x64']) {
    validateBuildRequest({...request, platform})
  }
  for (const platform of [undefined, '', 'with-linuz']) {
    assert.throws(() => validateBuildRequest({...request, platform}), /Unknown/)
  }
})

test('institution recipe inherits the pinned core runtime and cannot relax bootstrap checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-build-plan-')), core = join(root, 'core'), edition = join(root, 'edition')
  t.after(() => rm(root, { recursive: true, force: true }))
  const save = async (base, path, value) => { await mkdir(join(base, path, '..'), {recursive: true}); await writeFile(join(base, path), JSON.stringify(value)) }
  await save(core, 'config/desktop-build.json', {schemaVersion: 1, runtimeMode: 'source', sourceLock: 'runtime/LOCK.json'})
  await save(core, 'runtime/LOCK.json', {repository: 'https://github.com/deepseek-ai/deepseek-harness.git', commit: 'a'.repeat(40), packageVersion: '9.0.0-rc.2'})
  await save(edition, 'edition/desktop-build.json', {schemaVersion: 1, publisherDescriptors: 'edition/publisher', verifyPublisherBootstrap: true, validationScript: 'edition/tests.ps1'})
  await mkdir(join(edition, 'edition/publisher'), {recursive: true})
  await writeFile(join(edition, 'edition/tests.ps1'), '# synthetic')
  const publicPlan = await desktopBuildPlan({core, version: '0.4.0-alpha.1'})
  assert.equal(publicPlan.dshVersion, '9.0.0-rc.2')
  assert.equal(publicPlan.verifyPublisherBootstrap, false)
  const institutionPlan = await desktopBuildPlan({core, edition, version: '0.4.0-alpha.1'})
  assert.equal(institutionPlan.sourceLock, publicPlan.sourceLock)
  assert.equal(institutionPlan.verifyPublisherBootstrap, true)
  await save(edition, 'edition/desktop-build.json', {schemaVersion: 1, verifyPublisherBootstrap: false})
  await assert.rejects(desktopBuildPlan({core, edition, version: '0.4.0-alpha.1'}), /signed first launch/)
  await save(core, 'config/desktop-build.json', {schemaVersion: 1, runtimeMode: 'source', sourceLock: '../edition/edition/desktop-build.json'})
  await assert.rejects(desktopBuildPlan({core, version: '0.4.0-alpha.1'}), /escapes/)
})
