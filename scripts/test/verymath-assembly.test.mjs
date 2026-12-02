import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readPublicPlan } from '../project-plugin-catalog.mjs'
import { readPublishedPackageLocks } from '../published-package-inputs.mjs'
import { productOptionalBundlePolicy } from '../optional-product-bundles.mjs'
import { writeNativeProfile } from '../../dsh-host/native-profile.mjs'

const name = '@eduwork/dsh-verymath'
const plan = await readPublicPlan()
const locks = await readPublishedPackageLocks(plan.candidate)
const policy = productOptionalBundlePolicy(locks)

test('the actual desktop recipe ships a published, exact VeryMath bundle with an opt-in default', async () => {
  const lock = locks.find(row => row.name === name)
  assert.ok(lock, 'VeryMath catalog visibility alone does not preinstall the package')
  assert.equal(lock.publicationStatus, 'published')
  assert.match(lock.commit, /^[a-f0-9]{40}$/)
  assert.match(lock.tarballSHA256, /^[a-f0-9]{64}$/)
  const manifest = JSON.parse(await readFile(join(plan.candidate, 'source-probe/package.json'), 'utf8'))
  const installed = JSON.parse(await readFile(join(plan.candidate, 'source-probe/package-lock.json'), 'utf8'))
  assert.equal(manifest.dependencies[name], lock.version)
  assert.equal(installed.packages[''].dependencies[name], lock.version)
  const dependency = installed.packages['node_modules/' + name]
  assert.equal(dependency.version, lock.version)
  assert.equal(dependency.resolved, lock.npm.tarball)
  assert.equal(dependency.integrity, lock.npm.integrity)
  assert.ok(policy.optionalBundles.includes(name))
  assert.ok(policy.disabledByDefaultBundles.includes(name))
})

for (const previous of ['fresh', 'upgrade', 'manual-enabled', 'manual-disabled']) {
  test(`VeryMath product policy preserves native activation and skill preferences (${previous})`, async t => {
    const profile = await mkdtemp(join(tmpdir(), 'eduwork-verymath-assembly-'))
    t.after(() => rm(profile, { recursive: true, force: true }))
    const file = join(profile, 'package.json')
    const preferences = JSON.stringify([{ id: 'verymath', config: { disabledSkills: ['paper-to-skill'], pythonExecutable: 'python3' } }])
    if (previous !== 'fresh') {
      await writeFile(file, JSON.stringify({
        dependencies: previous.startsWith('manual-') ? { [name]: '0.1.0' } : {},
        dsh: { profile: { bundles: previous === 'manual-enabled' ? [name] : [] } },
      }))
      await writeFile(join(profile, 'cordis.patch.yml'), preferences)
    }
    const options = { profile, bundles: ['synthetic-core', ...policy.optionalBundles], ...policy, patches: [] }
    await writeNativeProfile(options)
    await writeNativeProfile(options)
    let saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.dsh.profile.bundles.includes(name), previous === 'manual-enabled')
    assert.ok(saved.eduwork.optionalBundles.includes(name))
    for (const enabled of [true, false]) {
      saved.dsh.profile.bundles = saved.dsh.profile.bundles.filter(bundle => bundle !== name)
      if (enabled) saved.dsh.profile.bundles.push(name)
      await writeFile(file, JSON.stringify(saved))
      await writeNativeProfile(options)
      saved = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(saved.dsh.profile.bundles.includes(name), enabled)
    }
    if (previous !== 'fresh') assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), preferences)
  })
}
