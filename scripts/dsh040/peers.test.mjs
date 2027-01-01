import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { inspectPeers } from './peers.mjs'

const runtime = process.env.EDUWORK_DSH040_RUNTIME
const options = { skip: !runtime && 'Set EDUWORK_DSH040_RUNTIME to the isolated npm Runtime' }

test('a manifest without peers needs no dependency lookup', async () => {
  assert.deepEqual(await inspectPeers(undefined, { engines: { dsh: '*' } }), [])
})

test('a missing Runtime semver cannot be supplied by an ancestor', options, async () => {
  const nested = join(runtime, 'absent-runtime')
  await assert.rejects(inspectPeers(nested, { peerDependencies: { semver: '*' } }), { code: 'MODULE_NOT_FOUND' })
})

test('engines.dsh cannot mask mismatched peers, including installed optional ones', options, async () => {
  const peers = {
    '@deepseek-ai/dsh-session': '>=0.3.0-rc.1 <0.3.1-0',
    '@deepseek-ai/cordis': '4.2.1',
    '@deepseek-ai/schemastery': '3.21.0',
  }
  const manifest = { peerDependencies: peers, peerDependenciesMeta: { '@deepseek-ai/cordis': { optional: true } } }
  const rows = await inspectPeers(runtime, manifest)
  assert.deepEqual(await inspectPeers(runtime, { ...manifest, engines: { dsh: '0.4.0-rc.2' } }), rows)
  assert.deepEqual(rows.map(row => [row.name, row.version, row.status]), [
    ['@deepseek-ai/dsh-session', '0.4.0-rc.2', 'mismatch'],
    ['@deepseek-ai/cordis', '4.3.0', 'mismatch'],
    ['@deepseek-ai/schemastery', '3.21.0', 'satisfied'],
  ])
})

test('DSH prereleases participate in ranges and missing peers stay visible', options, async () => {
  const rows = await inspectPeers(runtime, {
    peerDependencies: {
      '@deepseek-ai/dsh': '>=0.3.0 <0.4.0',
      '@deepseek-ai/dsh-session': 'workspace:^',
      '@deepseek-ai/dsh-tools': ' ',
      'eduwork-missing-peer': '*',
      'eduwork-optional-peer': '*',
    },
    peerDependenciesMeta: { 'eduwork-optional-peer': { optional: true } },
  })
  assert.deepEqual(rows.map(row => row.status), ['satisfied', 'satisfied', 'mismatch', 'missing', 'optional-missing'])
  assert.deepEqual(rows.slice(-2).map(row => row.version), [null, null])
  assert.ok(rows.every(row => row.source === 'runtime'))
  await assert.rejects(inspectPeers(runtime, { peerDependencies: { '../outside': '*' } }), /Invalid peer package name/)
})

test('React peers identify the renderer declared minimum as their source', options, async () => {
  const rows = await inspectPeers(runtime, { peerDependencies: { react: '^19', 'react-dom': '^18' } })
  assert.deepEqual(rows, [
    { name: 'react', range: '^19', version: '19.3.1', status: 'satisfied', source: 'renderer-devDependency-minimum' },
    { name: 'react-dom', range: '^18', version: '19.3.1', status: 'mismatch', source: 'renderer-devDependency-minimum' },
  ])
})
