import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { releaseIdentity } from '../../dsh-host/release-policy.mjs'
import { Workspace } from '../lib/stage-runner.mjs'
import { privateSources040 } from './private-inputs.mjs'
import { checkClients040, desktopPaths040, desktopStages040, prepareSourceServices040 } from './desktop-stages.mjs'
import { verifyMediaTemplate } from '../verify-media-template.mjs'

const version = '0.0.0-dev.20261231.1'
const dshVersion = '0.4.0-rc.2'

test('a source service build is isolated and uses the development version only', async t => {
  const base = await mkdtemp(join(tmpdir(), 'services040-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'new'), upstream = join(base, 'upstream')
  await mkdir(upstream)
  const options = { workspace, upstream, sourceServices: true }
  await assert.rejects(desktopPaths040({ ...options, dependencies: upstream }), /exactly one/)
  await assert.rejects(desktopPaths040({ workspace }), /exactly one/)
  await assert.rejects(desktopPaths040({ ...options, workspace: join(upstream, 'out') }), /outside/)
  const paths = await desktopPaths040(options)
  const stages = desktopStages040({ ...paths, version: '0.5.3-dev.20270102.1' })
  const graph = new Workspace({ root: paths.root, stages })
  assert.deepEqual(graph.byName.get('shared-service').requires, ['compiler'])
  assert(graph.byName.get('source-clients').requires.includes('shared-service'))
  assert(graph.byName.has('shell'))
  assert(!graph.byName.has('release'))
  assert.throws(() => desktopStages040({ ...paths, version: '0.5.3' }), /development version/)
  const service = join(base, 'service')
  const transform = async (source, options) => {
    assert(source.length > 0)
    assert.equal(options.loader, 'jsx')
    return { code: 'export default null' }
  }
  await prepareSourceServices040(service, transform)
  assert((await verifyMediaTemplate(join(service, 'node_modules/@eduwork/dsh-artifact-services'))).bytes > 0)
  await assert.rejects(prepareSourceServices040(service, transform), { code: 'EEXIST' })
})

test('the 0.4 compiler and desktop Runtime precede the private clients, with optional pinned shell inputs', () => {
  for (const upstream of [undefined, 'upstream']) {
    const stages = desktopStages040({ version, dependencies: 'deps', upstream })
    const graph = new Workspace({ root: tmpdir(), stages })
    assert.deepEqual(graph.order.map(s => s.name), ['web-runtime', 'runtime', 'compiler', 'source-clients',
      ...(upstream ? ['desktop-tools', 'host-adapter', 'shell'] : [])])
    assert.deepEqual(graph.byName.get('runtime').requires, ['web-runtime'])
    assert.deepEqual(graph.byName.get('source-clients').requires, ['runtime', 'compiler'])
    if (upstream) assert.deepEqual(graph.byName.get('shell').requires, ['host-adapter', 'runtime', 'desktop-tools'])
    assert.equal(graph.byName.has('product'), false)
    assert.equal(graph.byName.has('release'), false)
  }
})

test('only isolated desktop development versions are permitted and release options are not forwarded', () => {
  for (const bad of [undefined, '0.5.2', '0.5.2-rc.1', '0.5.2-dev.local', '0.5.2-dev.20261231.0']) {
    assert.throws(() => desktopStages040({ version: bad }), /desktop development version/)
  }
  for (const option of ['--publish', '--dsh030', '--edition', '--reuse-workspace']) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'desktop-stages.mjs'), option],
      { windowsHide: true, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ERR_PARSE_ARGS_UNKNOWN_OPTION/)
  }
})

test('the workspace cannot adopt a directory or write through an input alias', async t => {
  const base = await mkdtemp(join(tmpdir(), 'desktop040-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const dependencies = join(base, 'dependencies'), upstream = join(base, 'upstream')
  const alias = join(base, 'alias'), occupied = join(base, 'occupied')
  for (const dir of [dependencies, upstream, occupied]) await mkdir(dir)
  await symlink(dependencies, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const paths = workspace => desktopPaths040({ workspace, dependencies, upstream })
  for (const dir of [import.meta.dirname, dependencies, upstream, alias]) {
    await assert.rejects(paths(join(dir, 'out')), /outside all inputs/)
  }
  await assert.rejects(paths(occupied), /new desktop workspace/)
  await paths(join(base, 'new'))
  for (const dir of [dependencies, upstream, occupied]) assert.deepEqual(await readdir(dir), [])
})

test('reject old Runtime receipts, missing private sources, duplicate clients or a publishable build', () => {
  const names = Object.values(privateSources040)
  const report = { dshVersion, productRelease: releaseIdentity(version, dshVersion),
    manifests: names.map(name => ({ name })), packages: names.slice(0, 12).map(name => ({ name })) }
  checkClients040(report, version)
  for (const alter of [
    copy => { copy.dshVersion = '0.3.0-rc.5' },
    copy => { copy.productRelease.dshVersion = '0.3.0-rc.5' },
    copy => { copy.productRelease.publishable = true },
    copy => { copy.productRelease.version = '0.5.2' },
    copy => copy.manifests.pop(),
    copy => { copy.packages[0] = copy.packages[1] },
    copy => { copy.packages[0].name = '@eduwork/dsh-memory' },
  ]) {
    const changed = structuredClone(report)
    alter(changed)
    assert.throws(() => checkClients040(changed, version))
  }
})
