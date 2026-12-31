import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { candidate as baseline } from '../dsh030/check.mjs'
import { verifyDependencyOverlay } from '../published-package-inputs.mjs'
import { checkPlugin, inspectPlugin, json, readInputs, verifyRuntime } from './check.mjs'

const runtime = process.env.EDUWORK_DSH040_RUNTIME
const options = { skip: !runtime && 'Set EDUWORK_DSH040_RUNTIME to the isolated npm Runtime' }
const version = '0.4.0-rc.2'
const source = new URL('../../packages/dsh-decision/', import.meta.url)

test('development lock pins DSH and pi-ai and preserves the published npm overlay', async () => {
  const { lock, manifest, packageLock } = await readInputs()
  assert.equal(lock.packageVersion, version)
  assert.equal(lock.sourceCheckout.tag, 'dsh-v' + version)
  assert.deepEqual(lock.qualification, { status: 'development-only', desktop: false })
  assert.equal(manifest.dependencies['@deepseek-ai/dsh-storage-sqlite'], version)
  assert.equal(manifest.dependencies['@earendil-works/pi-ai'], '1.11.0')
  for (const [name, pin] of Object.entries(manifest.dependencies)) {
    assert.equal(packageLock.packages['node_modules/' + name].version, pin, name)
  }
  verifyDependencyOverlay(await json(join(baseline, 'source-probe/package-lock.json')), packageLock)
})

test('the prepared Runtime is the selected npm build and has no product patches', options, async () => {
  const receipt = await verifyRuntime(resolve(runtime))
  assert.equal(receipt.dshVersion, version)
  assert.equal(process.versions.node, (await readInputs()).lock.node.version)
})

test('the published Decision baseline and source candidate have separate compatibility results', options, async () => {
  const installed = await json(join(baseline, 'source-probe/package-lock.json'))
  const manifest = await json(new URL('package.json', source))
  const pkgLock = await json(new URL('package-lock.json', source))
  assert.deepEqual(pkgLock.packages[''].peerDependencies, manifest.peerDependencies)
  const published = installed.packages['node_modules/' + manifest.name]
  const original = await inspectPlugin(runtime, { ...published, name: manifest.name })
  assert.equal(original.admission, 'incompatible')
  assert.equal(original.peers.find(p => p.name === '@deepseek-ai/schemastery').status, 'mismatch')
  const candidate = await inspectPlugin(runtime, manifest)
  assert.equal(candidate.admission, 'satisfied')
  assert(candidate.peers.length > 0 && candidate.peers.every(p => p.status === 'satisfied'))
  const { satisfies } = createRequire(import.meta.url)(resolve(runtime, 'node_modules/semver'))
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      for (const v of ['0.3.0-rc.5', '0.4.0-rc.1', version, '0.4.0-rc.3', '0.4.0', '0.4.1-alpha.1']) {
        assert.equal(satisfies(v, range, { includePrerelease: true }), v === version || v === '0.3.0-rc.5', name + '@' + v)
      }
    }
  }
  assert.equal(satisfies('3.21.1', manifest.peerDependencies['@deepseek-ai/schemastery']), false)
})

test('sources preserve the 0.3 peer baseline, admit only the tested 0.4 candidate and identify missing Web providers', options, async () => {
  const { satisfies } = createRequire(import.meta.url)(resolve(runtime, 'node_modules/semver'))
  const installed = await json(join(baseline, 'source-probe/package-lock.json'))
  for (const relative of ['dsh-plugins/calendar', 'dsh-plugins/calendar-subscriptions',
    'packages/dsh-academic-calendar', 'packages/dsh-desktop-pet', 'packages/dsh-auto-approval',
    'packages/dsh-verymath', 'packages/dsh-diagram', 'packages/dsh-external-agents',
    'packages/dsh-annotation', 'packages/dsh-message-edit', 'packages/dsh-oidc', 'packages/dsh-mail',
    'packages/dsh-memory', 'packages/dsh-knowledge-studio', 'packages/dsh-knowledge-studio/packages/artifact-services',
    'packages/dsh-side-chat', 'packages/dsh-literature']) {
    const dir = new URL('../../' + relative + '/', import.meta.url)
    const manifest = await json(new URL('package.json', dir))
    const shared = manifest.name === '@eduwork/dsh-artifact-services'
    const pkgLock = await json(new URL(shared ? '../../package-lock.json' : 'package-lock.json', dir))
    const locked = pkgLock.packages[shared ? 'packages/artifact-services' : '']
    assert.deepEqual(locked.peerDependencies, manifest.peerDependencies)
    assert.equal(locked.engines?.dsh, manifest.engines?.dsh)
    const published = installed.packages['node_modules/' + manifest.name]
    assert.equal((await inspectPlugin(runtime, { ...published, name: manifest.name })).admission, 'incompatible')
    if (manifest.engines?.dsh) {
      assert.equal(manifest.engines.dsh, published.engines.dsh + ' || ' + version, manifest.name)
    }
    const candidate = await inspectPlugin(runtime, manifest)
    assert.equal(candidate.admission, 'satisfied')
    const missing = manifest.name === '@eduwork/dsh-external-agents'
      ? ['@deepseek-ai/dsh-subagent-acp', '@deepseek-ai/dsh-subagent-codex'] : []
    assert.deepEqual(candidate.peers.filter(p => p.status === 'missing').map(p => p.name).sort(), missing)
    for (const peer of candidate.peers) {
      const label = manifest.name + ' → ' + peer.name
      assert.equal(peer.status, missing.includes(peer.name) ? 'missing' : 'satisfied', label)
      if (!peer.name.startsWith('@deepseek-ai/dsh-')) continue
      for (const v of ['0.3.0-rc.5', '0.4.0-rc.1', version, '0.4.0-rc.3', '0.4.0', '0.4.1-alpha.1']) {
        assert.equal(satisfies(v, peer.range, { includePrerelease: true }), v === version || v === '0.3.0-rc.5', label + '@' + v)
      }
    }
  }
})

test('the official engine check cannot suppress an incompatible peer in the Web smoke', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'eduwork-peer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const manifest = { name: 'unknown-peer', version: '1.0.0', engines: { dsh: version }, peerDependencies: {
    '@deepseek-ai/dsh-session': '0.3.0-rc.5',
  } }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  assert.equal((await inspectPlugin(runtime, manifest)).admission, 'satisfied')
  await assert.rejects(checkPlugin(runtime, dir), /Unsatisfied peers/)
})
