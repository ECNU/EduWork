import assert from 'node:assert/strict'
import { readFile, realpath } from 'node:fs/promises'
import { resolve, relative, isAbsolute, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { versionParts } from '../dsh-host/release-policy.mjs'
import { desktopBuildTargets } from './desktop-build-targets.mjs'

// The recipe name is retained in receipts and existing callers. npm Runtime
// and plugin packages are still inputs to this single supported desktop route.
export function desktopBuildRecipe(value = '') {
  if (value === 'npm') throw new Error('The legacy --recipe npm desktop build is retired. Remove --recipe npm or use --recipe pinned-source; npm Runtime and plugin assembly remain supported. See docs/BUILD.md.')
  if (value && value !== 'pinned-source') throw new Error('Unknown desktop build recipe: ' + value)
  return 'pinned-source'
}

// One product version policy shared by assembly, receipts and publication.
// Deliberately exclude build metadata and unqualified prerelease labels from filenames.
export function desktopVersion(version) {
  versionParts(version)
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:alpha|beta|rc)\.[1-9]\d*|dev\.\d{8}\.[1-9]\d*))?$/, 'Unsupported desktop release version')
  const prerelease = version.includes('-')
  return { version, prerelease, channel: prerelease ? 'development' : 'stable', automaticUpdates: true }
}

const read = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
async function inside(root, path) {
  assert.ok(typeof path === 'string' && path && !isAbsolute(path), 'Build inputs must be repository-relative paths')
  const base = await realpath(root), target = await realpath(resolve(base, path))
  const suffix = relative(base, target)
  assert.ok(suffix && suffix !== '..' && !suffix.startsWith('../') && !suffix.startsWith('..\\') && !isAbsolute(suffix), 'Build input escapes its repository')
  return target
}

export function validateBuildRequest({ version, publish, notesApproved, releaseNotes, platform, ref }) {
  const identity = desktopVersion(version)
  const targets = desktopBuildTargets(platform ?? '')
  if (publish) {
    assert.equal(ref, 'refs/heads/main', 'Publication requires reviewed main')
    assert.ok(['windows', 'macos', 'macos-x64'].every(name => targets.some(target => target.platform === name)),
      'Publication requires Windows and both Mac architectures')
    assert.equal(notesApproved, true, 'Publication requires approved release notes')
    assert.equal(releaseNotes, `docs/releases/${version}.md`, 'Use version-specific release notes')
  }
  return identity
}

export async function desktopBuildPlan({ core, edition = core, version, includeLegacyValidation = true, dshVersion }) {
  core = await realpath(core); edition = await realpath(edition)
  const recipe = await read(await inside(core, 'config/desktop-build.json'))
  assert.equal(recipe.schemaVersion, 1)
  assert.equal(recipe.runtimeMode, 'source', 'Unsupported build recipe; do not silently select another runtime')
  const identity = desktopVersion(version)
  let override
  // Product versions alone never switch the Runtime or opt a distribution into a trial.
  if (dshVersion !== undefined) {
    const { desktop040 } = await import('./dsh040/desktop-inputs.mjs')
    assert.equal(dshVersion, desktop040.packageVersion, 'Unknown desktop Runtime override')
    assert.equal(core, edition, 'The 0.4 input check is public-only')
    assert.match(version, /-dev\./, 'The 0.4 input check requires a development version')
    override = desktop040
    identity.developmentOnly = true
    identity.automaticUpdates = false
  }
  const sourceLock = await inside(core, override ? `third_party/dsh/candidate-v${override.packageVersion}/LOCK.json` : recipe.sourceLock)
  const lock = await read(sourceLock)
  if (override) {
    assert.equal(lock.packageVersion, override.packageVersion)
    assert.equal(lock.commit, override.commit, 'Unexpected 0.4 source')
    assert.equal(lock.runtime.npm.packageLockSHA256, override.packageLockSHA256)
    assert.equal(lock.runtime.npm.appBootSHA256, override.appBootSHA256)
  }
  assert.equal(lock.repository, 'https://github.com/deepseek-ai/deepseek-harness.git')
  assert.match(lock.commit, /^[a-f0-9]{40}$/)
  versionParts(lock.packageVersion)
  const plan = { schemaVersion: 1, ...identity, core, edition, sourceLock,
    candidate: dirname(sourceLock), upstreamRepository: lock.repository, upstreamCommit: lock.commit,
    dshVersion: lock.packageVersion, publisherDescriptors: null, verifyPublisherBootstrap: false,
    validationScript: null }
  if (core !== edition) {
    const institutional = await read(await inside(edition, 'edition/desktop-build.json'))
    assert.equal(institutional.schemaVersion, 1)
    assert.equal(institutional.verifyPublisherBootstrap, true, 'Institution builds must qualify the signed first launch')
    plan.publisherDescriptors = await inside(edition, institutional.publisherDescriptors)
    if (includeLegacyValidation) plan.validationScript = await inside(edition, institutional.validationScript)
    plan.verifyPublisherBootstrap = true
  }
  return plan
}

export function desktopCacheInputPaths(plan) {
  const candidate = relative(plan.core, plan.candidate).split('\\').join('/')
  return {
    downloads: [
      'config/desktop-build.json',
      'config/macos-native.lock.json',
      'config/appimage.lock.json',
      'config/windows-native-licenses.lock.json',
      'dsh-desktop/internal/productruntime/builtin/node-runtime-manifest.json',
      'dsh-desktop/internal/productruntime/builtin/python-runtime-manifest.json',
      `${candidate}/desktop-probe/package-lock.json`,
      'packages/dsh-knowledge-studio/packages/artifact-services/lib/transcription-components.js',
    ],
    npmRuntime: [`${candidate}/npm-runtime/package-lock.json`],
    sourceNpm: [
      `${candidate}/source-probe/package-lock.json`,
      `${candidate}/desktop-compiler/package-lock.json`,
      `${candidate}/desktop-probe/package-lock.json`,
      'scripts/electron-builder/package-lock.json',
    ],
    macosNative: [
      'config/macos-native.lock.json',
      'scripts/prepare-macos-release-inputs.mjs',
      'scripts/lib/native-compile-cache.mjs',
    ],
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { ...Object.fromEntries(['core', 'edition', 'version', 'dsh-version'].map(key => [key, { type: 'string' }])), identity: { type: 'boolean' } } })
  const env = process.env
  if (values['dsh-version'] !== undefined) {
    assert(!values.identity && env.PUBLISH_RELEASE !== 'true', 'An input check cannot supply a release identity')
  }
  validateBuildRequest({ version: values.version, publish: env.PUBLISH_RELEASE === 'true', notesApproved: env.RELEASE_NOTES_APPROVED === 'true',
    releaseNotes: env.RELEASE_NOTES, platform: env.SELECTED_PLATFORMS || 'both', ref: env.GITHUB_REF })
  console.log(JSON.stringify(values.identity ? desktopVersion(values.version) : await desktopBuildPlan({ ...values, dshVersion: values['dsh-version'] })))
}
