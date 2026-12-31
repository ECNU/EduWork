import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Script } from 'node:vm'
import { privateDesktopPeers, qualifiedDesktopBaseline } from '../../dsh-host/dsh-compatibility.mjs'
import lock from '../../third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json' with { type: 'json' }
import { adaptPrivateManifest040, privateCompiler040, privateSources040 } from './private-inputs.mjs'

const identity = {
  source: 'npm-lock', dshVersion: lock.packageVersion, dshCommit: lock.commit,
  packageLockSHA256: lock.runtime.npm.packageLockSHA256,
}
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const source = dir => json(new URL('../../' + dir + '/package.json', import.meta.url))
const retired = '@deepseek-ai/dsh-client-ui-settings-plugins'

test('0.4 compiler accepts only its own private inputs and leaves normal desktop policy intact', async () => {
  const plugin = await source('dsh-plugins/workbench-native')
  const pristine = structuredClone(plugin)
  for (const change of [{ source: 'source' }, { dshVersion: '0.3.0-rc.5' }, { dshCommit: '0'.repeat(40) },
    { packageLockSHA256: '0'.repeat(64) }, { developmentOnly: true }, { distribution: 'eduwork' }, { published: false }]) {
    assert.throws(() => adaptPrivateManifest040(plugin, { ...identity, ...change }), /private plugin/)
  }
  for (const name of ['@eduwork/dsh-calendar', '@eduwork/dsh-artifact-services', '@eduwork/dsh-oidc',
    '@chatecnu-work/dsh-plugin-manager-native', '@eduwork/desktop-services', '@other/example']) {
    assert.throws(() => adaptPrivateManifest040({ ...plugin, name }, identity), /private plugin/)
  }
  assert.throws(() => privateDesktopPeers(plugin, identity))
  assert.equal(qualifiedDesktopBaseline(identity), undefined)
  assert.deepEqual(plugin, pristine)
})

test('0.4 keeps a dedicated compiler lock and rejects a 0.3 toolchain before loading the Host', async () => {
  const candidates = join(import.meta.dirname, '../../third_party/dsh')
  const dir = join(candidates, 'candidate-v0.4.0-rc.2/desktop-compiler')
  const manifest = await json(join(dir, 'package.json'))
  const locked = await json(join(dir, 'package-lock.json'))
  assert.equal(manifest.private, true)
  assert.equal(manifest.name, 'eduwork-dsh-040-desktop-compiler')
  assert.equal(locked.packages[''].name, manifest.name)
  assert.deepEqual(manifest.dependencies, { esbuild: '0.28.2', lightningcss: '1.33.0' })
  assert.deepEqual(locked.packages[''].dependencies, manifest.dependencies)
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    assert.equal(locked.packages['node_modules/' + name].version, version)
  }
  await assert.rejects(privateCompiler040({
    version: '0.0.0-dev.20261231.1',
    compiler: join(candidates, 'candidate-v0.3.0-rc.5/desktop-compiler'),
  }), /Unexpected compiler package\.json/)
})

test('0.4 compiler rejects release builds and mixed compiler modes', async () => {
  for (const version of [undefined, '1.0.0', '1.0.0-rc.1']) {
    await assert.rejects(privateCompiler040({ version }), /isolated development version/)
  }
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../build-pinned-dsh-plugin-clients.mjs'),
    '--dsh030-compiler', 'old', '--dsh040-compiler', 'new', '--runtime', '.', '--dependencies', '.',
    '--output', 'dist/mixed', '--report', 'dist/mixed.json'], { windowsHide: true, encoding: 'utf8', cwd: join(import.meta.dirname, '../..') })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /single DSH compiler/)
})

test('22 product sources target the new peers and remove obsolete settings and plugin management', async () => {
  const studio = await source('packages/dsh-knowledge-studio')
  assert.equal(Object.keys(privateSources040).length, 22)
  const counts = {}
  for (const [dir, name] of Object.entries(privateSources040)) {
    const manifest = await source(dir)
    assert.equal(manifest.name, name)
    const original = structuredClone(manifest)
    assert.equal(adaptPrivateManifest040(manifest, identity), manifest)
    assert.equal(manifest.private, true)
    assert(!manifest.dsh?.client?.inject?.includes(retired))
    const expected = { '@deepseek-ai/cordis': '4.3.0', '@deepseek-ai/schemastery': '3.21.0',
      react: '19.3.1', 'react-dom': '19.3.1', yaml: '2.9.1',
      '@eduwork/dsh-artifact-services': studio.dependencies['@eduwork/dsh-artifact-services'] }
    for (const [key, range] of Object.entries(manifest.peerDependencies)) {
      assert.notEqual(key, retired)
      assert.notEqual(key, '@chatecnu-work/dsh-plugin-manager-native')
      if (key.startsWith('@deepseek-ai/dsh-')) assert.equal(range, identity.dshVersion)
      else assert.equal(range, expected[key] ?? original.peerDependencies[key])
      counts[key] = (counts[key] ?? 0) + 1
    }
    if (name === '@eduwork/workbench-native') {
      for (const page of ['layout', 'sidebar', 'session']) assert(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-' + page))
    }
    if (dir === 'dsh-plugins/client-ui-component-inventory') assert.equal(manifest.peerDependenciesMeta, undefined)
    assert.deepEqual(adaptPrivateManifest040(structuredClone(manifest), identity), manifest)
  }
  assert.equal(counts.react, 8)
  assert.equal(counts['react-dom'], 1)
  assert.equal(counts.yaml, 2)
  assert.equal(counts['@eduwork/dsh-artifact-services'], 2)
})

const stage = process.env.EDUWORK_DSH040_PRIVATE_STAGE
test('staged private sources and all 12 client registrations match the candidate', {
  skip: !stage && 'Set EDUWORK_DSH040_PRIVATE_STAGE after running the compiler',
}, async () => {
  const directories = await readdir(join(stage, 'dsh-plugins'))
  assert.deepEqual(directories.sort(), Object.keys(privateSources040).map(dir => dir.split('/')[1]).sort())
  let clients = 0
  for (const [dir, name] of Object.entries(privateSources040)) {
    const manifest = await json(join(stage, dir, 'package.json'))
    assert.deepEqual(manifest, adaptPrivateManifest040(await source(dir), identity))
    if (!manifest.dsh?.client) continue
    const code = await readFile(join(stage, dir, 'lib/client.js'), 'utf8')
    const calls = []
    new Script(code).runInNewContext({ window: { __ModuleLoader__: { load: spec => calls.push(spec) } } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].id, name)
    assert.equal(typeof calls[0].factory, 'function')
    if (dir.endsWith('conversation-brand')) {
      assert(code.includes('EduWorkReferenceCard = fileCardRuntime(react, _deepseek_ai_dsh_client_ui_primitives_client)'))
      assert(code.includes('renderSlot("conversation.input.reference.icon"'))
      assert(code.includes('fileBytes: this.__fileBytes'))
      assert(code.includes('"hero.preview": "开发版"'))
      assert(code.includes('"hero.preview": "DEV"'))
    }
    if (dir.endsWith('agent-preset-product')) {
      assert(code.includes('"remote:pluginManager"'))
      assert(code.includes('_deepseek_ai_dsh_client_ui_primitives_client.Switch'))
      assert(code.includes('section.setOptionalEnabled('))
    }
    if (dir.endsWith('skill-live')) assert(code.includes('ctx.remote.$on("settings/document-updated", clearAll)'))
    clients++
  }
  assert.equal(clients, 12)
})
