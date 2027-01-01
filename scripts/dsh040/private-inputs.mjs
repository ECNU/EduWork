// Development compiler only. These are source directories, not an npm package allowlist.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import generic from '../../config/distributions/generic.json' with { type: 'json' }
import { pinnedDistribution } from '../pinned-distribution.mjs'
import lock from '../../third_party/dsh/candidate-v0.4.0-rc.2/LOCK.json' with { type: 'json' }
import { productPackages } from '../packages/catalog.mjs'
import service from '../../packages/dsh-knowledge-studio/packages/artifact-services/package.json' with { type: 'json' }

const entries = pinnedDistribution(generic).plugins.map(({ source, name, root }) => {
  assert.equal(root, 'core')
  assert.match(source, /^dsh-plugins\/[a-z0-9-]+$/)
  assert.match(name, /^@(eduwork|chatecnu-work)\//)
  return [source, name.replace(/\/search-auto$/, '')]
})
const products = new Map([...entries,
  ['dsh-plugins/skill-control-native', '@chatecnu-work/dsh-skill-control-native'],
  ['dsh-plugins/client-ui-extensions', '@eduwork/dsh-client-ui-extensions'],
])
export const privateSources040 = Object.freeze(Object.fromEntries(products))
const owned = new Set(products.values())
assert.equal(owned.size, 22, 'Review the private 0.4 plugin set')
assert.equal(products.size, owned.size)
assert(!productPackages.some(({ name }) => owned.has(name)), 'Published packages cannot be private compiler inputs')
const shared = '@eduwork/dsh-artifact-services'
assert.equal(service.name, shared)
const inventory = '@chatecnu-work/dsh-client-ui-component-inventory'
const retired = '@deepseek-ai/dsh-client-ui-settings-plugins'
const versions = new Map([
  ['@deepseek-ai/cordis', '4.3.0'], ['@deepseek-ai/schemastery', '3.21.0'],
  ['yaml', '2.9.1'], ['react', '19.3.1'], ['react-dom', '19.3.1'], [shared, service.version],
])

// The three derivatives use the rc.2 client code and its complete injection graph.
// Compare with the actual npm manifests during compilation.
const derivatives = new Map([
  ['@chatecnu-work/dsh-client-ui-conversation-brand', ['ui-conversation', [
    'api-session-controller', 'client-commands', 'client-file-upload', 'client-input-trigger', 'client-locale',
    'client-ui-layout', 'client-ui-renderer', 'client-ui-session', 'client-ui-session-status', 'client-ui-settings',
    'client-ui-workspace', 'client-ui-context-menu', 'client-ui-responsive',
  ]]],
  ['@chatecnu-work/dsh-client-ui-agent-preset-product', ['ui-agent-preset', [
    'api-session-controller', 'client-connection', 'client-locale', 'client-ui-conversation', 'client-ui-session',
    'client-ui-settings', 'client-ui-workspace', 'api-remotes', 'client-ui-responsive',
  ]]],
  ['@chatecnu-work/dsh-client-ui-skill-live', ['ui-skill', [
    'api-session-controller', 'client-locale', 'client-ui-conversation', 'client-ui-renderer',
    'client-ui-tool', 'client-input-trigger', 'api-remotes', 'client-ui-sidebar-right',
  ]]],
])
const dsh = suffix => '@deepseek-ai/dsh-' + suffix
const derivativeFiles = {
  'ui-conversation': {
    'client.js': '47a2b1c12351252ed6944700f9a634c63b887147063f07fd30f59f654a5d8edf',
    'index.js': 'b65f824d40aa1ade768bf74b2310d0508438b79d0ba2e9ccd0a9b72a14108ac6',
  },
  'ui-agent-preset': {
    'client.js': '5ddf84e070a915d4ca23fe328bcf19924bc090e6c443d74ae2746e06d04613b7',
    'index.js': 'dce7253b3bbe793a121b969751a25ebcb2d3eef480bd025a1f20a5ac9890b544',
  },
  'ui-skill': {
    'client.js': '7381c36cd27b2fa33b8096c01865e27ff5a1db21abcf2632863185938e57e86d',
    'index.js': '8f546f3e000abab99f33f1f66446c69192bfa1efa2405d08ac0cd4ffbcd8a29f',
  },
}

export function adaptPrivateManifest040(manifest, identity) {
  assert(identity?.source === 'npm-lock' && identity.dshVersion === lock.packageVersion &&
    identity.dshCommit === lock.commit && identity.packageLockSHA256 === lock.runtime.npm.packageLockSHA256 &&
    !['published', 'distribution', 'developmentOnly'].some(key => Object.hasOwn(identity, key)) &&
    owned.has(manifest.name), 'Expected a private plugin and a verified 0.4 compiler input')
  const peers = { ...manifest.peerDependencies }
  const client = manifest.dsh?.client
  if (client?.inject?.includes(retired)) {
    const workbench = manifest.name === '@eduwork/workbench-native'
    assert(workbench || manifest.name === inventory, 'Unexpected retired settings injection')
    const replacement = workbench ? ['client-ui-layout', 'client-ui-sidebar', 'client-ui-session'].map(dsh) : []
    client.inject = client.inject.flatMap(name => name === retired ? replacement : [name])
    delete peers[retired]
  }
  // The About section no longer installs community plugins.
  if (manifest.name === inventory) {
    const manager = '@chatecnu-work/dsh-plugin-manager-native'
    if (Object.hasOwn(peers, manager)) {
      assert.equal(manifest.peerDependenciesMeta?.[manager]?.optional, true)
      delete peers[manager]
      delete manifest.peerDependenciesMeta[manager]
      if (!Object.keys(manifest.peerDependenciesMeta).length) delete manifest.peerDependenciesMeta
    }
  }
  const derivative = derivatives.get(manifest.name)
  if (derivative) {
    const [upstream, injections] = derivative
    const original = dsh('client-' + upstream)
    assert.deepEqual(manifest.chatecnuWork.replaces, [original])
    manifest.chatecnuWork.contractVersion = original.split('/')[1] + '@' + identity.dshVersion
    manifest.chatecnuWork.upstreamCommit = identity.dshCommit
    client.inject = injections.map(dsh)
    peers['@deepseek-ai/cordis'] = versions.get('@deepseek-ai/cordis')
    if (upstream === 'ui-conversation') peers['@deepseek-ai/schemastery'] = versions.get('@deepseek-ai/schemastery')
    if (upstream === 'ui-skill') {
      delete peers[dsh('client-ui-input-trigger')]
      peers[dsh('client-input-trigger')] = identity.dshVersion
    }
  }
  manifest.peerDependencies = Object.fromEntries(Object.entries(peers).map(([name, range]) => [
    name, /^@deepseek-ai\/dsh(?:-|$)/.test(name) ? identity.dshVersion : versions.get(name) ?? range,
  ]))
  manifest.private = true
  return manifest
}

const json = async file => JSON.parse(await readFile(file, 'utf8'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function installed(root, name, version) {
  const path = join(root, 'node_modules', name, 'package.json')
  const manifest = await json(path)
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, version, 'Incorrect version of ' + name)
  return manifest
}

export async function privateCompiler040({ runtime, compiler, dependencies, version }) {
  assert.match(version ?? '', /^\d+\.\d+\.\d+-dev\.[0-9a-zA-Z.-]+$/, 'Expected an isolated development version')
  const lockRoot = join(import.meta.dirname, '../../third_party/dsh/candidate-v0.4.0-rc.2/desktop-compiler')
  for (const file of ['package.json', 'package-lock.json']) {
    assert.equal(sha(await readFile(join(compiler, file))), sha(await readFile(join(lockRoot, file))), 'Unexpected compiler ' + file)
  }
  // Only a desktop build needs the separate #576 adapter.
  const { verifyDesktopRuntime040 } = await import('./desktop-inputs.mjs')
  const identity = await verifyDesktopRuntime040(runtime)
  const locked = await json(join(lockRoot, 'package-lock.json'))
  for (const [name, version] of Object.entries(locked.packages[''].dependencies)) await installed(compiler, name, version)
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery', 'yaml']) await installed(runtime, name, versions.get(name))
  for (const [name, [upstream, injections]] of derivatives) {
    const source = await installed(runtime, dsh('client-' + upstream), identity.dshVersion)
    for (const [file, digest] of Object.entries(derivativeFiles[upstream])) {
      assert.equal(sha(await readFile(join(runtime, 'node_modules', source.name, 'lib', file))), digest, 'Unexpected upstream ' + name + '/' + file)
    }
    assert.deepEqual(source.dsh.client, { inject: injections.map(dsh), platform: 'web' }, 'Unexpected injection graph for ' + name)
  }
  // Provider bundles, not the media service's independent Node rendering dependencies.
  const react = dsh('client-ui-react')
  await installed(runtime, react, identity.dshVersion)
  for (const module of ['react', 'react-dom', 'react-dom-client']) {
    const file = join(runtime, 'node_modules', react, 'lib/client.' + module + '.js')
    const code = await readFile(file, 'utf8')
    const target = versions.get(module === 'react' ? 'react' : 'react-dom')
    assert(code.includes('exports.version=`' + target + '`'), 'Unexpected client provider ' + module)
  }
  // Only the shared service is used by this compilation. The full set of
  // development bundles must be checked separately at desktop assembly.
  const manifest = await installed(dependencies, shared, versions.get(shared))
  const root = join(dependencies, 'node_modules', shared)
  for (const key of ['name', 'version', 'main', 'exports', 'dependencies', 'type']) {
    assert.deepEqual(manifest[key], service[key], 'Unexpected artifact service ' + key)
  }
  assert((await stat(join(root, manifest.main))).isFile())
  const manifestSHA256 = sha(await readFile(join(root, 'package.json')))
  return { identity, externalPackages: [{ name: shared, version: manifest.version, source: 'development', manifestSHA256 }] }
}
