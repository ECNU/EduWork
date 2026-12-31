// Development-only source lane. It neither consumes nor produces a published product receipt.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { loadDistributionBundleLayers, mergeDistributionConfigPatches } from '../distribution-config-patches.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { pinnedDistribution } from '../pinned-distribution.mjs'
import { productPackages, selectPackage } from '../packages/catalog.mjs'
import generic from '../../config/distributions/generic.json' with { type: 'json' }
import { bootModule, inspectPlugin, json, readInputs } from './check.mjs'

export function sourceDistribution040() {
  const distribution = pinnedDistribution(generic)
  distribution.plugins.push({ root: 'core', source: 'dsh-plugins/client-ui-extensions',
    id: 'eduwork-ui-extensions', name: '@eduwork/dsh-client-ui-extensions' })
  distribution.packages = distribution.packages.map(name => name === '@shlv/dsh-literature' ? '@eduwork/dsh-literature' : name)
  return distribution
}

const remote = '@eduwork/dsh-remote-access'
// Source trials track the checked-out package and its own importer, never the
// previous desktop release. This is independent of published npm receipts.
export async function trialSources040() {
  const core = join(import.meta.dirname, '../..')
  const rows = productPackages.filter(row => row.name !== remote)
  assert.equal(rows.length, 18, 'Review the trial package set')
  return Promise.all(rows.map(async ({ name, directory, group }) => {
    const root = selectPackage(group).directory
    const { version, name: actual } = await json(join(core, directory, 'package.json'))
    const lock = await json(join(core, root, 'package-lock.json'))
    const importer = directory === root ? '' : directory.slice(root.length + 1)
    assert.equal(actual, name)
    assert.equal(lock.packages[importer]?.version, version, 'Source lock drift for ' + name)
    return { name, version }
  }))
}

export async function trialBundles040(distribution, packages) {
  const names = new Set(packages.map(row => row.name))
  assert.equal(names.size, packages.length, 'Duplicate source package')
  assert(!names.has(remote), 'Remote access is not qualified for this trial')
  const roster = new Map((await trialSources040()).map(row => [row.name, row.version]))
  assert.deepEqual([...names].sort(), [...roster.keys()].sort(), 'Different trial plugin set')
  for (const row of packages) assert.equal(row.version, roster.get(row.name), 'Source version drift for ' + row.name)
  for (const name of [...distribution.packages, '@eduwork/dsh-desktop-pet']) {
    assert(names.has(name), 'Missing development package ' + name)
  }
  const policy = productOptionalBundlePolicy(packages, distribution.extensionDefaults)
  return {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@eduwork/dsh-memory',
      '@eduwork/dsh-academic-calendar', ...policy.optionalBundles],
    ...policy, excludedOptionalBundles: [remote],
  }
}

export async function inspectSourcePackage040(runtime, name, version) {
  assert.match(name, /^@(eduwork|chatecnu-work)\/[a-z0-9-]+$/)
  const pkg = await json(join(runtime, 'node_modules', name, 'package.json'))
  assert.equal(pkg.name, name)
  assert.equal(pkg.version, version, 'Different source version for ' + name)
  const result = await inspectPlugin(runtime, pkg)
  assert.notEqual(result.admission, 'incompatible', 'Incompatible package ' + name)
  const failed = result.peers.filter(p => p.status === 'missing' || p.status === 'mismatch')
  assert.deepEqual(failed, [], 'Unsatisfied peers for ' + name + ': ' + JSON.stringify(failed))
  for (const dep of pkg.dsh?.client?.inject ?? []) {
    assert.match(dep, /^@[a-z0-9-]+\/[a-z0-9-]+$/)
    const target = await json(join(runtime, 'node_modules', dep, 'package.json'))
    assert.equal(target.name, dep, 'Missing client dependency of ' + name)
  }
  return result
}

// Use the actual candidate loader and installed lower layers. The caller has
// already verified the desktop patches and the individual source inputs.
export async function composeTrial040(runtime, distribution, packages) {
  assert.deepEqual(distribution, sourceDistribution040())
  const receipt = await json(join(runtime, '.chatecnu-dsh-runtime.json'))
  const { lock } = await readInputs()
  assert.equal(receipt.source, 'npm-lock')
  assert.equal(receipt.dshCommit, lock.commit)
  assert.equal(receipt.dshVersion, lock.packageVersion)
  assert.equal(receipt.packageLockSHA256, lock.runtime.npm.packageLockSHA256)
  const policy = await trialBundles040(distribution, packages)
  const boot = await bootModule(runtime)
  const layers = await loadDistributionBundleLayers(runtime, policy.bundles, boot)
  const insert = [
    { id: 'eduwork-artifact-services', name: '@eduwork/dsh-artifact-services/dsh', config: { skills: false, images: { enabled: false } } },
    { id: 'eduwork-knowledge-studio', name: '@eduwork/dsh-knowledge-studio', config: { skills: false } },
    { id: 'enterprise-oidc', name: '@eduwork/dsh-oidc', config: { backend: 'desktop', allowEmptyProfiles: true, profilePathEnv: 'EDUWORK_OIDC_PROFILE' } },
    ...distribution.plugins.map(row => ({ id: row.id, name: row.name,
      config: row.source === 'dsh-plugins/brand-settings-native' ? distribution.brand : row.config ?? {} })),
  ]
  const disabled = ['session-log-deepseek', 'deepseek-account', 'account-controller', 'ui-settings-account', 'plugin-package-inventory-deepseek']
  const composition = [
    ...mergeDistributionConfigPatches([{ insert }], distribution.patches, boot.composeEntries, layers),
    { id: 'ui-cua', config: { enabled: false } }, ...disabled.map(id => ({ id, disabled: true })),
  ]
  return { composition, policy }
}
