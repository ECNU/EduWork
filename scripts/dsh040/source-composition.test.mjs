import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { candidate as baseline } from '../dsh030/check.mjs'
import { json } from './check.mjs'
import { composeTrial040, inspectSourcePackage040, sourceDistribution040, trialBundles040 } from './source-composition.mjs'

const { dependencies } = await json(join(baseline, 'source-probe/package.json'))
const remote = '@eduwork/dsh-remote-access'
const packages = Object.entries(dependencies).filter(([name]) => name.startsWith('@eduwork/') && name !== remote)
  .map(([name, version]) => ({ name, version }))

test('the development composition preserves the native opt-in policy', async () => {
  const distribution = sourceDistribution040()
  assert.equal(distribution.plugins.length, 21)
  assert.equal(packages.length, 18)
  const policy = await trialBundles040(distribution, packages)
  assert.deepEqual(policy.excludedOptionalBundles, [remote])
  assert(!policy.bundles.includes(remote))
  assert.deepEqual(policy.disabledByDefaultBundles,
    ['auto-approval', 'diagram', 'verymath', 'external-agents'].map(name => '@eduwork/dsh-' + name))
  for (const name of ['side-chat', 'literature', 'annotation']) assert(policy.optionalBundles.includes('@eduwork/dsh-' + name))
})

test('the trial roster rejects missing, duplicate, unqualified or different source packages', async () => {
  const distribution = sourceDistribution040()
  for (const rows of [packages.slice(1), packages.concat(packages[0]), packages.concat({ name: remote }),
    packages.map((row, i) => i ? row : { ...row, version: '1.2.3-drift' })]) {
    await assert.rejects(trialBundles040(distribution, rows))
  }
})

const product = process.env.EDUWORK_DSH040_TRIAL
test('desktop trial has installed source clients, dependencies and exactly the expected lower layers',
  { skip: !product && 'Set EDUWORK_DSH040_TRIAL to the assembled development directory' }, async () => {
    const root = resolve(product)
    const runtime = join(root, 'd')
    const meta = await json(join(root, 'assembly.json'))
    assert.equal(meta.developmentOnly, true)
    assert.equal(meta.published, false)
    assert.equal(meta.pluginMode, 'source')
    assert.equal(meta.distribution, 'eduwork-dsh040-dev')
    const distribution = sourceDistribution040()
    const expected = [...new Set([...distribution.plugins.map(row => row.name.replace(/\/search-auto$/, '')),
      '@chatecnu-work/dsh-skill-control-native'])]
    assert.deepEqual([...meta.sourcePackages].sort(), expected.sort())
    const adapters = ['@eduwork/desktop-directory-flow', '@eduwork/desktop-services',
      '@chatecnu-work/dsh-credentials-native', '@chatecnu-work/dsh-desktop-boundary']
    assert.deepEqual(Object.keys(meta.desktopHost.nativePlugins).sort(), adapters.sort())
    for (const { name, version } of packages) await inspectSourcePackage040(runtime, name, version)
    for (const name of [...expected, ...adapters]) {
      const manifest = await json(join(runtime, 'node_modules', name, 'package.json'))
      assert.equal(manifest.private, true)
      await inspectSourcePackage040(runtime, name, manifest.version)
    }
    const { policy, composition } = await composeTrial040(runtime, distribution, packages)
    for (const [key, value] of Object.entries(policy)) assert.deepEqual(meta[key], value)
    assert.deepEqual(await json(join(root, 'composition.json')), JSON.parse(JSON.stringify(composition)))
  })
