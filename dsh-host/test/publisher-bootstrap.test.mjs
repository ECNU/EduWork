import { readConfiguration } from '../configuration-file.mjs'
import test from 'node:test'
import { writeBundledSkillsManifest } from '../../scripts/write-bundled-skills-manifest.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { publisherBootstrap, preparePublisherContent, readPublisherBootstrap, retryPublisherContent } from '../publisher-bootstrap.mjs'
import { ContentUpdates } from '../content-updates.mjs'
import { digest, historicalConfiguration, validateBundle } from '../content-update-protocol.mjs'
import { loadUserConfig } from '../user-config.mjs'
import { desktopPaths } from '../../dsh-electron/src/desktop-paths.mjs'

const version = '0.3.6-dev.20260917.1'
const save = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)) }
async function fixture(t, platform = 'win32') {
  const root = await mkdtemp(join(tmpdir(), 'eduwork-bootstrap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = desktopPaths({ appRoot: join(root, platform === 'darwin' ? 'EduWork.app/Contents/Resources/app' : 'application/resources/app'),
    platform, appData: join(root, 'Application Support'), settings: { distribution: 'example', productVersion: version,
      configurationOwnership: 'publisher', ...(platform === 'darwin' ? { publisherConfig: '../product/resources/desktop/eduwork.jsonc' } : {}), product: '../product', node: '../runtime/node' } })
  const keys = generateKeyPairSync('ed25519')
  const source = { publisher: 'example', baseURL: 'https://updates.example.test/content', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }), configuration: true, skills: false }
  const descriptor = { schemaVersion: 1, updates: { provider: 'github', repository: 'example/desktop' }, contentUpdates: source }
  const descriptorPath = join(paths.product, 'resources/desktop/publisher-bootstrap.json')
  const seedPath = join(paths.product, 'resources/desktop/eduwork.jsonc')
  await save(descriptorPath, descriptor)
  await save(seedPath, { schemaVersion: 1, product: { name: 'Example' }, organizations: [], features: { maxConcurrentRequests: 3 } })
  const options = { ownership: 'publisher', product: paths.product, distribution: 'example', version, configPath: paths.config, dataRoot: paths.updateDataRoot }
  const responses = new Map(), requests = []
  const fetchImpl = async url => { requests.push(url); return new Response(responses.get(url) ?? '', { status: responses.has(url) ? 200 : 503 }) }
  const open = async () => {
    const bootstrap = await publisherBootstrap(options)
    const manager = await new ContentUpdates({ ...options, root: paths.root, configPath: bootstrap.configPath, skillsManifestPath: paths.skillsManifestPath,
      identity: { dshVersion: '0.1.5-rc.2', ...options.identity }, policy: 'development', fetchImpl }).init({ publisher: bootstrap })
    // Exercise platform compatibility independently of the test host OS.
    manager.environment.platform = platform
    return { bootstrap, manager }
  }
  const publish = (baseURL, revision, components, content, changes = {}) => {
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, ...content }))
    const manifest = { schemaVersion: 1, publisher: source.publisher, channel: 'development', revision,
      requires: { minClient: version, capabilities: [], platforms: ['win32', 'darwin'] }, components,
      bundle: { url: `${baseURL}/bundles/${revision}.json`, bytes: bytes.length, sha256: digest(bytes) }, ...changes }
    const payload = Buffer.from(JSON.stringify(manifest))
    const envelope = { schemaVersion: 1, payload: payload.toString('base64url'), signature: sign(null, payload, keys.privateKey).toString('base64url') }
    responses.set(baseURL + '/' + manifest.channel + '/latest.json', JSON.stringify(envelope))
    responses.set(manifest.bundle.url, bytes)
    return { manifest, envelope, bytes, offline: Buffer.from(JSON.stringify({ schemaVersion: 1, manifest: envelope, bundle: bytes.toString('base64') })) }
  }
  const release = (revision = 1, changes = {}, configuration = { organizations: [{ id: 'example', title: 'Example school' }], features: { maxConcurrentRequests: 2 } }) =>
    publish(source.baseURL, revision, { configuration: revision }, { configuration }, changes)
  const offerSkills = revision => publish(skillsBaseURL, revision, { skills: revision },
    { skills: legacySkills({ minClient: version, capabilities: [] }) })
  return { root, paths, options, descriptor, descriptorPath, seedPath, open, release, responses, requests, offerSkills }
}
async function snapshot(folder) {
  const entries = []
  for (const item of await readdir(folder, { withFileTypes: true })) entries.push([item.name, item.isDirectory() ? await snapshot(join(folder, item.name)) : digest(await readFile(join(folder, item.name)))])
  return entries
}

test('platform descriptors isolate update sources and invalid overrides never fall back', async t => {
  const f = await fixture(t)
  const mac = { ...f.descriptor, contentUpdates: { ...f.descriptor.contentUpdates, baseURL: 'https://updates.example.test/macos' } }
  const override = join(dirname(f.descriptorPath), 'publisher-bootstrap.darwin.json')
  await save(override, mac)
  const win = await readPublisherBootstrap({ ...f.options, platform: 'win32' })
  const darwin = await readPublisherBootstrap({ ...f.options, platform: 'darwin' })
  assert.equal(win.contentUpdates.baseURL, f.descriptor.contentUpdates.baseURL)
  assert.equal(darwin.contentUpdates.baseURL, mac.contentUpdates.baseURL)
  assert.equal(await readPublisherBootstrap({ ...f.options, ownership: 'user', platform: 'darwin' }), null)
  await save(override, { ...mac, organizations: [{ id: 'forbidden' }] })
  await assert.rejects(readPublisherBootstrap({ ...f.options, platform: 'darwin' }), /只能包含更新渠道/)
  await assert.rejects(readPublisherBootstrap({ ...f.options, platform: '../outside' }), /不支持/)
})

for (const platform of ['win32', 'darwin']) test(`${platform}: clean install downloads once, commits after ready and starts offline across app versions`, async t => {
  const f = await fixture(t, platform), bundleBefore = await snapshot(f.paths.product)
  f.release()
  let { bootstrap, manager } = await f.open()
  assert.equal(bootstrap.hasBaseline, false)
  const prepared = await preparePublisherContent(manager, bootstrap)
  assert.equal(prepared.configurationRevision, 1)
  assert.equal(prepared.configurationPatch,undefined)
  assert.equal(loadUserConfig(bootstrap.configPath).features.maxConcurrentRequests, 2)
  assert.deepEqual(manager.state.active, {})
  await manager.ready()
  const configPath = bootstrap.configPath
  f.responses.clear(); f.requests.length = 0
  f.options.version = '0.3.7'
  ;({ bootstrap, manager } = await f.open())
  assert.equal(bootstrap.configPath, configPath)
  assert.equal((await preparePublisherContent(manager, bootstrap)).configurationRevision, 1)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await snapshot(f.paths.product), bundleBefore)
  if (platform === 'darwin') assert.equal(configPath.startsWith(f.paths.root), false)
})

test('cancelling preparation before the first download starts no request or progress', async t => {
  const f = await fixture(t)
  f.release()
  const { bootstrap, manager } = await f.open()
  let releasePrepare, prepareStarted, progress = 0, cancelled = false
  const started = new Promise(resolve => { prepareStarted = resolve })
  const original = manager.prepare.bind(manager)
  manager.prepare = async () => {
    prepareStarted()
    await new Promise(resolve => { releasePrepare = resolve })
    return original()
  }
  const pending = preparePublisherContent(manager, bootstrap, {
    onDownload: () => { progress++ },
    cancelled: () => cancelled,
  })
  await started
  cancelled = true
  manager.close()
  releasePrepare()
  await assert.rejects(pending, /cancelled/)
  assert.equal(progress, 0, 'Cancellation must not show late download progress')
  assert.equal(f.requests.length, 0, 'Cancellation must not create a new configuration request')
})

test('cancelling after the manifest check does not start the bundle download', async t => {
  const f = await fixture(t)
  f.release()
  const { bootstrap, manager } = await f.open()
  let releaseCheck, checkReturned, cancelled = false
  const checked = new Promise(resolve => { checkReturned = resolve })
  const originalCheck = manager.check.bind(manager)
  manager.check = async (...args) => {
    const result = await originalCheck(...args)
    checkReturned()
    await new Promise(resolve => { releaseCheck = resolve })
    return result
  }
  const pending = preparePublisherContent(manager, bootstrap, { cancelled: () => cancelled })
  await checked
  const requestsAfterCheck = f.requests.length
  cancelled = true
  manager.close()
  releaseCheck()
  await assert.rejects(pending, /cancelled/)
  assert.equal(f.requests.length, requestsAfterCheck, 'A cancelled preparation must not start the bundle request')
  assert.equal(f.requests.some(url => url.includes('/bundles/')), false)
})

test('network failure leaves a retryable first-run state; signed offline import uses the same journal', async t => {
  const f = await fixture(t), { bootstrap, manager } = await f.open()
  await assert.rejects(preparePublisherContent(manager, bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  assert.equal(manager.state.pending, null)
  const release = f.release()
  f.responses.clear(); f.requests.length = 0
  await manager.importOffline(release.offline)
  const next = await f.open()
  assert.equal((await preparePublisherContent(next.manager, next.bootstrap)).configurationRevision, 1)
  assert.equal(f.requests.length, 0)
  await next.manager.ready()
  await assert.rejects(next.manager.importOffline(release.offline), /修订号/)
})

for (const platform of ['win32', 'darwin']) for (const dshVersion of ['0.2.0-rc.1', '0.2.0-rc.2']) {
  test(`unchanged signed configuration bootstraps ${dshVersion} on ${platform} without an exact kernel pin`, async t => {
    const f = await fixture(t, platform)
    f.options.version = '0.4.0-alpha.2'
    f.options.identity = { dshVersion, managedPackages: { '@eduwork/dsh-oidc': {} } }
    const requires = { minClient: '0.4.0-0', maxClientExclusive: '0.5.0',
      capabilities: ['package:@eduwork/dsh-oidc'], platforms: [platform] }
    const old = f.release(4, { requires: { ...requires, dsh: '0.2.0-rc.2' } })
    const first = await f.open()
    if (dshVersion === '0.2.0-rc.1') {
      await assert.rejects(preparePublisherContent(first.manager, first.bootstrap), /DSH/)
      assert.equal(first.manager.state.highest, 0)
    }
    // Requirements alone change: preserve the signed configuration bytes and
    // component revision, but issue a higher signed manifest revision.
    const corrected = f.release(5, { requires, components: { configuration: 4 } })
    assert.deepEqual(corrected.bytes, old.bytes)
    assert.equal((await preparePublisherContent(first.manager, first.bootstrap)).configurationRevision, 4)
    await first.manager.ready()
    const local = (await readConfiguration(f.paths.config)).value
    local.features.maxConcurrentRequests = 9
    await save(f.paths.config, local)
    f.responses.clear(); f.requests.length = 0
    const second = await f.open()
    assert.equal((await preparePublisherContent(second.manager, second.bootstrap)).configurationRevision, 4)
    assert.equal(f.requests.length, 0)
    assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests, 9)
    await assert.rejects(second.manager.importOffline(old.offline), /修订号/)
  })
}

test('omitting a kernel pin still enforces the client API, platform and required capabilities', async t => {
  const f = await fixture(t)
  f.options.version = '0.4.0-alpha.2'
  f.options.identity = { dshVersion: '0.2.0-rc.2' }
  const { bootstrap, manager } = await f.open()
  for (const [requires, message] of [
    [{ minClient: '0.4.1', capabilities: [] }, /客户端版本/],
    [{ minClient: '0.3.0', maxClientExclusive: '0.4.0-0', capabilities: [] }, /客户端版本/],
    [{ minClient: '0.4.0-0', capabilities: [], platforms: ['linux'] }, /操作系统/],
    [{ minClient: '0.4.0-0', capabilities: ['package:@eduwork/dsh-oidc'] }, /工具能力/],
  ]) {
    f.release(5, { requires })
    await assert.rejects(preparePublisherContent(manager, bootstrap), message)
    assert.equal(manager.state.highest, 0)
  }
})

test('wrong signer, corrupt bytes, wrong channel and platform incompatibility cannot initialize an installation', async t => {
  const f = await fixture(t), { bootstrap, manager } = await f.open()
  const release = f.release()
  const tampered = JSON.parse(release.offline)
  tampered.manifest.signature = Buffer.alloc(64).toString('base64url')
  await assert.rejects(manager.importOffline(Buffer.from(JSON.stringify(tampered))), /签名/)
  f.responses.set(release.manifest.bundle.url, Buffer.alloc(release.bytes.length))
  await assert.rejects(preparePublisherContent(manager, bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  await assert.rejects(manager.importOffline(f.release(2, { channel: 'stable' }).offline), /身份/)
  await assert.rejects(manager.importOffline(f.release(3, { requires: { minClient: version, capabilities: [], platforms: ['linux'] } }).offline), /操作系统/)
  assert.equal(manager.state.pending, null)
  f.release(4)
  assert.equal((await preparePublisherContent(manager, bootstrap)).configurationRevision, 4)
})

test('legacy publisher config migrates locally without overwriting it or importing future versions and feed overrides', async t => {
  const f = await fixture(t), folder = dirname(f.paths.config)
  const old = join(folder, 'eduwork.0.3.6-dev.20260916.1.jsonc'), future = join(folder, 'eduwork.9.0.0.jsonc')
  await save(old, { schemaVersion: 1, organizations: [{ id: 'example' }], updates: { provider: 'disabled' }, desktop: { closeAction: 'exit' }, features: { visionFallback: true } })
  const before = await readFile(old, 'utf8')
  await save(future, { schemaVersion: 1, organizations: [{ id: 'future-school' }] })
  await save(f.paths.config, { schemaVersion: 1, organizations: [] })
  const { bootstrap, manager } = await f.open()
  assert.equal(bootstrap.migratedFrom, old)
  assert.equal(bootstrap.hasBaseline, true)
  await preparePublisherContent(manager, bootstrap)
  assert.equal(f.requests.length, 0)
  const effective = loadUserConfig(bootstrap.configPath)
  assert.equal(effective.organizations[0].id, 'example')
  assert.equal(effective.closeAction, 'exit')
  assert.equal(effective.updates.provider, 'github')
  assert.equal(effective.features.visionFallback, true)
  assert.equal(await readFile(old, 'utf8'), before)
  f.release()
  await manager.check(); await manager.download()
  const next = await f.open()
  await preparePublisherContent(next.manager, next.bootstrap)
  assert.equal(loadUserConfig(next.bootstrap.configPath).organizations[0].id, 'example')
  await next.manager.rollback()
  const fallback = await f.open()
  assert.deepEqual(await preparePublisherContent(fallback.manager, fallback.bootstrap), {})
})

async function legacyKeychainFailure(t, split = false) {
  const f = await fixture(t, 'darwin')
  if (split) { await enableSplit(f); f.offerSkills(1) }
  f.release(12)
  const { manager, bootstrap } = await f.open()
  await preparePublisherContent(manager, bootstrap)
  await manager.rollback(new Error('System credential encryption is unavailable'))
  // Keep the exact old journal shape, including the signed content receipt.
  for (const feed of split ? [manager.configurationFeed, manager.skillsFeed] : [manager]) {
    const state = JSON.parse(await readFile(feed.statePath, 'utf8'))
    state.rejection = { key: state.rejected[0], reason: 'System credential encryption is unavailable' }
    await save(feed.statePath, state)
  }
  f.requests.length = 0
  return f
}

test('after keychain access returns, both signed feeds can finish an old first run offline', async t => {
  const f = await legacyKeychainFailure(t, true)
  f.responses.clear()
  const { manager, result } = await launch(f)
  assert.equal(result.configurationRevision, 12)
  assert.equal(result.skillsRevision, 1)
  assert.deepEqual(manager.configurationFeed.state.rejected, [])
  assert.deepEqual(manager.skillsFeed.state.rejected, [])
  assert.equal((await launch(f)).result.configurationRevision, 12)
  assert.deepEqual(f.requests, [])
})

test('a real Host failure after legacy credential recovery stays rejected and shows the new cause', async t => {
  const f = await legacyKeychainFailure(t)
  const retry = await f.open()
  assert.equal((await preparePublisherContent(retry.manager, retry.bootstrap)).configurationRevision, 12)
  assert.equal(await retry.manager.rollback(new Error('Host failed on retry')), true)
  const next = await f.open()
  await assert.rejects(preparePublisherContent(next.manager, next.bootstrap), error =>
    error.code === 'EDUWORK_BOOTSTRAP_REQUIRED' && /Host failed on retry/.test(error.message) &&
    !/System credential encryption/.test(error.message))
  assert.equal(next.manager.state.rejected.length, 1)
  assert.equal(next.manager.state.rejection.reason, 'System credential encryption is unavailable')
})

test('credential recovery never trusts a damaged or mismatched cached release', async t => {
  const f = await legacyKeychainFailure(t)
  const { manager } = await f.open()
  const key = manager.state.rejection.key
  const original = structuredClone(manager.state)
  for (const change of [{ highest: 13 }, { calendarReceipt: { key, digest: '0'.repeat(64) } },
    { rejection: { key, reason: 'Host: System credential encryption is unavailable' } }]) {
    await save(manager.statePath, { ...original, ...change })
    const other = await f.open()
    assert.deepEqual(await other.manager.prepare(), {})
    assert.deepEqual(other.manager.state.rejected, [key])
  }
  await save(manager.statePath, original)
  const switched = await f.open()
  switched.manager.policy = 'stable'
  assert.deepEqual(await switched.manager.prepare(), {})
  const manifestPath = join(manager.store, key, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await save(manifestPath, { ...manifest, signature: 'invalid' })
  const unsigned = await f.open()
  assert.deepEqual(await unsigned.manager.prepare(), {})
  assert.deepEqual(unsigned.manager.state.rejected, [key])
  await save(manifestPath, manifest)
  await writeFile(join(manager.store, key, 'bundle.json'), 'corrupt')
  const next = await f.open()
  assert.deepEqual(await next.manager.prepare(), {})
  assert.deepEqual(next.manager.state.rejected, [key])
})

test('failed first trial does not loop or accept the rejected signed revision', async t => {
  const f = await fixture(t), release = f.release()
  const first = await f.open(); await preparePublisherContent(first.manager, first.bootstrap)
  // No desktopReady: interrupted process must not trust its pending trial.
  const next = await f.open()
  await assert.rejects(preparePublisherContent(next.manager, next.bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  await assert.rejects(next.manager.importOffline(release.offline), /未通过启动检查/)
  f.release(2)
  assert.equal((await preparePublisherContent(next.manager, next.bootstrap)).configurationRevision, 2)
})

test('Windows first-run config write failure exposes recovery and restarts after permissions recover',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t);f.release()
  const first=await f.open(),original=await readFile(first.bootstrap.configPath,'utf8')
  await chmod(first.bootstrap.configPath,0o444)
  try {
    await assert.rejects(preparePublisherContent(first.manager,first.bootstrap),error=>error.code==='EDUWORK_BOOTSTRAP_REQUIRED'&&/写入权限/.test(error.message))
    assert.equal(await readFile(first.bootstrap.configPath,'utf8'),original)
    assert.deepEqual(first.manager.state.rejected,[])
  } finally {await chmod(first.bootstrap.configPath,0o600)}
  const next=await f.open()
  assert.equal((await preparePublisherContent(next.manager,next.bootstrap)).configurationRevision,1)
  await next.manager.ready()
  assert.equal(loadUserConfig(next.bootstrap.configPath).organizations[0].id,'example')
})

test('startup retry action recovers an old rejection only after a verified download, retaining rejection on failure',async t=>{
  const f=await fixture(t),release=f.release(),first=await f.open()
  await preparePublisherContent(first.manager,first.bootstrap)
  const next=await f.open()
  f.responses.set(release.manifest.bundle.url,'corrupt')
  await assert.rejects(retryPublisherContent(next.manager))
  assert.equal(next.manager.state.pending,null)
  assert.equal(next.manager.state.rejected.length,1)
  f.responses.set(release.manifest.bundle.url,release.bytes)
  assert.equal((await retryPublisherContent(next.manager)).state,'ready')
  assert.equal(next.manager.state.rejected.length,0)
  const recovered=await f.open()
  assert.equal((await preparePublisherContent(recovered.manager,recovered.bootstrap)).configurationRevision,1)
  await recovered.manager.ready()
})

test('generic edition never reads the publisher feed; local source and update preferences override bootstrap defaults', async t => {
  const f = await fixture(t)
  assert.equal(await publisherBootstrap({ ...f.options, ownership: 'user' }), null)
  assert.equal(f.requests.length, 0)
  const first = await f.open()
  await save(first.bootstrap.configPath, { schemaVersion: 1, organizations: [], updates: { provider: 'disabled' }, contentUpdates: { ...f.descriptor.contentUpdates, baseURL: 'https://other.example.test/content' } })
  const next = await f.open(), effective = loadUserConfig(next.bootstrap.configPath)
  assert.equal(effective.contentUpdates.baseURL, 'https://other.example.test/content')
  assert.equal(effective.updates.provider, 'disabled')
})

test('damaged download cache does not change the local config and can be repaired without allowing rollback', async t => {
  const f = await fixture(t)
  f.release()
  const first = await f.open(); await preparePublisherContent(first.manager, first.bootstrap); await first.manager.ready()
  const key = first.manager.state.active.configuration
  await writeFile(join(first.manager.store, key, 'bundle.json'), 'broken cache')
  const next = await f.open()
  assert.equal((await preparePublisherContent(next.manager, next.bootstrap)).configurationRevision, 1)
  assert.equal(loadUserConfig(next.bootstrap.configPath).organizations[0].id, 'example')
  await next.manager.check({repair:true});await next.manager.download()
  assert.equal(next.manager.snapshot().state,'ready')
  await next.manager.prepare()
  await next.manager.ready()
  // Same revision number but a different signed identity is still rejected.
  const wrong = f.release(1, { components: { configuration: 2 } })
  await assert.rejects(next.manager.importOffline(wrong.offline), /修订号/)
})

test('a syntax error in the editable config is reported without overwriting it or creating more backups', async t => {
  const f = await fixture(t)
  f.release()
  const first = await f.open()
  await preparePublisherContent(first.manager, first.bootstrap); await first.manager.ready()
  await writeFile(first.bootstrap.configPath, '{partial')
  f.responses.clear(); f.requests.length = 0
  const backupBefore=await readFile(first.manager.configurationFile.backup,'utf8')
  await assert.rejects(f.open(),/JSONC 格式错误/)
  assert.equal(f.requests.length, 0)
  assert.equal(await readFile(first.bootstrap.configPath, 'utf8'), '{partial')
  assert.equal(await readFile(first.manager.configurationFile.backup,'utf8'),backupBefore)
  assert.deepEqual((await readdir(dirname(first.manager.configurationFile.backup))).filter(name=>name.endsWith('.jsonc')),['eduwork.previous.jsonc'])
})

test('upgrade from the old layered layout materializes the signed effective config once and retires only unchanged obsolete files after ready',async t=>{
  const f=await fixture(t),item=f.release(),source=f.descriptor.contentUpdates
  const scope=digest(JSON.stringify(['example',source.publisher,source.baseURL,source.publicKey]))
  const oldCache=join(f.paths.updateDataRoot,'publisher-bootstrap',scope,'eduwork.jsonc')
  const baseline={schemaVersion:1,organizations:[{id:'old-school'}],features:{maxConcurrentRequests:8},updates:f.descriptor.updates,contentUpdates:source}
  await save(oldCache,baseline)
  const folder=dirname(f.paths.config),old=join(folder,'eduwork.0.3.6-dev.20260916.1.jsonc')
  await save(old,baseline)
  const stale={schemaVersion:1,organizations:[{id:'stale-root'}]};await save(f.paths.config,stale)
  const key=`1-${item.manifest.bundle.sha256}`,directory=join(f.paths.updateDataRoot,'content-updates',scope,key)
  await save(join(directory,'manifest.json'),item.envelope)
  await writeFile(join(directory,'bundle.json'),item.bytes)
  await save(join(f.paths.updateDataRoot,'content-updates',scope,'state.json'),{schemaVersion:1,active:{configuration:key},pending:null,trial:null,rejected:[],highest:1})
  const sentinel=join(f.paths.updateDataRoot,'personal-history.json');await save(sentinel,{untouched:true})
  const {bootstrap,manager}=await f.open()
  assert.equal(bootstrap.configPath,f.paths.config)
  assert.equal(loadUserConfig(f.paths.config).organizations[0].id,'example')
  assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests,2)
  assert.deepEqual(JSON.parse(await readFile(manager.configurationFile.backup,'utf8')),stale)
  await preparePublisherContent(manager,bootstrap)
  assert.ok(await readFile(old))
  await manager.ready()
  await assert.rejects(readFile(old),{code:'ENOENT'})
  await assert.rejects(readFile(oldCache),{code:'ENOENT'})
  assert.deepEqual(JSON.parse(await readFile(sentinel,'utf8')),{untouched:true})
  const local=(await readConfiguration(f.paths.config)).value
  local.organizations=[{id:'uat-school'}];local.contentUpdates.configuration=false
  await save(f.paths.config,local)
  const next=await f.open();await preparePublisherContent(next.manager,next.bootstrap)
  assert.equal(loadUserConfig(f.paths.config).organizations[0].id,'uat-school')
  assert.deepEqual((await readdir(folder)).filter(name=>name.endsWith('.jsonc')),['eduwork.jsonc'])
})

const plain = value => JSON.parse(JSON.stringify(value))
function legacySkills(requires) {
  const skill = Buffer.from('# Legacy skill\n')
  return {
    entries: [{ name: 'legacy', requires }],
    files: [{ path: 'legacy/SKILL.md', data: skill.toString('base64'), bytes: skill.length, sha256: digest(skill) }],
  }
}
test('historical combined content yields configuration only; incompatible skills remain ineligible for activation', () => {
  const requires = { minClient: version, dsh: '0.1.7-rc.2', capabilities: [] }
  const configuration = { organizations: [{ id: 'example' }] }
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, configuration, skills: legacySkills(requires) }))
  const manifest = { requires, components: { configuration: 1, skills: 1 }, bundle: { bytes: bytes.length, sha256: digest(bytes) } }
  assert.deepEqual(historicalConfiguration(bytes, manifest), configuration)
  assert.throws(() => validateBundle(bytes, manifest, { version: '0.4.0', dshVersion: '0.2.0-rc.1', capabilities: [] }), /DSH/)
  assert.throws(() => historicalConfiguration(Buffer.alloc(bytes.length), manifest), /摘要/)
})
const retired = 'https://updates.example.test/legacy'
const oldProfile = { id: 'example', oidc: { issuer: 'https://school.example.test', clientId: 'synthetic-public-client' }, keyBinding: { type: 'legacy' }, provider: { id: 'school', baseURL: 'https://school.example.test/api/v1' } }
const newProfile = { id: 'example', auth: { discoveryUrl: 'https://school.example.test/.well-known/openid-configuration', clientId: 'synthetic-public-client' }, provider: { id: 'school', modelSource: 'discovery' } }
async function migrationFixture(t, layout = 'root') {
  const f = await fixture(t)
  f.descriptor.migrateFrom = [retired]
  await save(f.descriptorPath, f.descriptor)
  const oldSource = { ...f.descriptor.contentUpdates, baseURL: retired }
  const oldValue = { schemaVersion: 1, organizations: [oldProfile, { id: 'personal', label: 'Keep me' }], contentUpdates: oldSource, desktop: { closeAction: 'exit' } }
  let oldPath = f.paths.config
  if (layout === 'cache') {
    const scope = digest(JSON.stringify(['example', oldSource.publisher, oldSource.baseURL, oldSource.publicKey]))
    oldPath = join(f.paths.updateDataRoot, 'publisher-bootstrap', scope, 'eduwork.jsonc')
    await save(f.paths.config, { schemaVersion: 1, organizations: [] })
  } else if (layout === 'version') {
    oldPath = join(dirname(f.paths.config), 'eduwork.0.3.5.jsonc')
    delete oldValue.contentUpdates
  }
  await save(oldPath, oldValue)
  return { ...f, oldValue, oldPath, oldSource }
}
for (const layout of ['root', 'cache', 'version']) test(`declared feed migration (${layout}) requires new signed configuration before Host starts and retains extra profiles`, async t => {
  const f = await migrationFixture(t, layout)
  f.release(1, {}, { organizations: [newProfile] })
  const first = await f.open()
  assert.equal(first.bootstrap.requiresConfiguration, true)
  assert.equal(first.manager.source.baseURL, f.descriptor.contentUpdates.baseURL)
  await preparePublisherContent(first.manager, first.bootstrap)
  const value = loadUserConfig(f.paths.config)
  assert.deepEqual(plain(value.organizations), [newProfile, { id: 'personal', label: 'Keep me' }])
  assert.equal(value.closeAction, 'exit')
  assert.equal(first.manager.state.active.configuration, undefined)
  await first.manager.ready()
  f.responses.clear(); f.requests.length = 0
  const next = await f.open()
  assert.equal(next.bootstrap.requiresConfiguration, false)
  await preparePublisherContent(next.manager, next.bootstrap)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(loadUserConfig(f.paths.config).organizations, value.organizations)
})

test('failed migration download remains retryable; an uncommitted trial restores old fields and only a new revision can retry', async t => {
  const f = await migrationFixture(t), first = await f.open()
  await assert.rejects(preparePublisherContent(first.manager, first.bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations[0]), oldProfile)
  f.release(1, {}, { organizations: [newProfile] })
  const retry = await f.open()
  assert.equal(retry.bootstrap.requiresConfiguration, true)
  await preparePublisherContent(retry.manager, retry.bootstrap)
  const interrupted = await f.open()
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations[0]), oldProfile)
  await assert.rejects(preparePublisherContent(interrupted.manager, interrupted.bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  f.release(2, {}, { organizations: [newProfile] })
  await preparePublisherContent(interrupted.manager, interrupted.bootstrap)
  await interrupted.manager.ready()
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations[0]), newProfile)
  assert.deepEqual((await readdir(dirname(interrupted.manager.configurationFile.backup))).filter(name => name.endsWith('.jsonc')), ['eduwork.previous.jsonc'])
})

test('a previously initialized single config migrates only the explicitly retired source and preserves local edits', async t => {
  const f = await fixture(t), oldSource = { ...f.descriptor.contentUpdates }
  f.release(1, {}, { organizations: [oldProfile], features: { maxConcurrentRequests: 2 } })
  const original = await f.open()
  await preparePublisherContent(original.manager, original.bootstrap); await original.manager.ready()
  const local = (await readConfiguration(f.paths.config)).value
  local.organizations.push({ id: 'personal' }); local.features.maxConcurrentRequests = 9
  await save(f.paths.config, local)
  f.descriptor.contentUpdates.baseURL = 'https://updates.example.test/v2'
  f.descriptor.migrateFrom = [oldSource.baseURL]
  await save(f.descriptorPath, f.descriptor)
  f.release(1, {}, { organizations: [newProfile], features: { maxConcurrentRequests: 3 } })
  const next = await f.open()
  assert.equal(next.bootstrap.requiresConfiguration, true)
  await preparePublisherContent(next.manager, next.bootstrap); await next.manager.ready()
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations), [newProfile, { id: 'personal' }])
  assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests, 9)
})

for (const initialized of [false, true]) test(`switching from a configuration-only feed enables Skills once (initialized=${initialized})`, async t => {
  const f = await migrationFixture(t)
  if (initialized) {
    f.descriptor.migrateFrom = []
    await save(f.descriptorPath, f.descriptor)
    await f.open()
  }
  f.descriptor.migrateFrom = [retired]
  f.descriptor.configurationOnlySources = [retired]
  f.descriptor.contentUpdates.skills = true
  await save(f.descriptorPath, f.descriptor)
  const next = await f.open()
  assert.equal(next.manager.source.baseURL, f.descriptor.contentUpdates.baseURL)
  assert.equal(next.manager.source.skills, true)
  const local = (await readConfiguration(f.paths.config)).value
  local.contentUpdates.skills = false
  await save(f.paths.config, local)
  assert.equal((await f.open()).manager.source.skills, false)
})

test('an unlisted retired feed keeps its Skills preference; unrelated URLs cannot opt in', async t => {
  const f = await migrationFixture(t)
  f.descriptor.contentUpdates.skills = true
  await save(f.descriptorPath, f.descriptor)
  assert.equal((await f.open()).manager.source.skills, false)
  f.descriptor.configurationOnlySources = [f.descriptor.contentUpdates.baseURL]
  await save(f.descriptorPath, f.descriptor)
  await assert.rejects(f.open(), /configurationOnlySources/)
})

for (const kind of ['custom-source', 'different-key', 'disabled', 'explicit-config']) test(`publisher migration respects ${kind}`, async t => {
  const f = await migrationFixture(t)
  f.descriptor.configurationOnlySources = [retired]
  f.descriptor.contentUpdates.skills = true
  await save(f.descriptorPath, f.descriptor)
  if (kind === 'custom-source') f.oldValue.contentUpdates.baseURL = 'https://uat.example.test/content'
  if (kind === 'different-key') f.oldValue.contentUpdates.publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })
  if (kind === 'disabled') f.oldValue.contentUpdates.configuration = false
  if (kind === 'explicit-config') f.options.migrateLegacy = false
  await save(f.paths.config, f.oldValue)
  const first = await f.open()
  assert.equal(first.bootstrap.requiresConfiguration, false)
  await preparePublisherContent(first.manager, first.bootstrap)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations), f.oldValue.organizations)
  assert.equal(first.manager.source.baseURL, f.oldValue.contentUpdates.baseURL)
})

for (const oldDSH of ['0.1.5-rc.2', '0.1.7-rc.2']) test(`a retired ${oldDSH} cache supplies authenticated merge defaults but cannot start the new Host`, async t => {
  const f = await migrationFixture(t, 'cache'), target = f.descriptor.contentUpdates.baseURL
  f.descriptor.contentUpdates.baseURL = retired
  const old = f.release(4, { requires: { minClient: version, dsh: oldDSH, capabilities: [] } }, { organizations: [oldProfile], features: { maxConcurrentRequests: 7 } })
  f.descriptor.contentUpdates.baseURL = target
  const scope = digest(JSON.stringify(['example', f.oldSource.publisher, retired, f.oldSource.publicKey]))
  const key = `4-${old.manifest.bundle.sha256}`, store = join(f.paths.updateDataRoot, 'content-updates', scope)
  await save(join(store, key, 'manifest.json'), old.envelope)
  await writeFile(join(store, key, 'bundle.json'), old.bytes)
  await save(join(store, 'state.json'), { schemaVersion: 1, active: { configuration: key }, pending: null, trial: null, rejected: [], highest: 4 })
  f.options.version = '0.4.0'
  f.options.identity = { dshVersion: '0.2.0-rc.1' }
  const first = await f.open()
  assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests, 7)
  assert.equal(first.bootstrap.requiresConfiguration, true)
  await assert.rejects(preparePublisherContent(first.manager, first.bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  assert.ok(await readFile(f.oldPath))
  for (const requires of [
    { dsh: oldDSH }, { dsh: '0.2.0-rc.1', platforms: ['linux'] }, { dsh: '0.2.0-rc.1', capabilities: ['missing-capability'] },
  ]) {
    f.release(1, { requires: { minClient: '0.4.0', capabilities: [], ...requires } })
    await assert.rejects(preparePublisherContent(first.manager, first.bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  }
  f.release(1, { requires: { minClient: '0.4.0', dsh: '0.2.0-rc.1', capabilities: [] } }, { organizations: [newProfile], features: { maxConcurrentRequests: 3 } })
  await preparePublisherContent(first.manager, first.bootstrap); await first.manager.ready()
  assert.deepEqual(plain(loadUserConfig(f.paths.config).organizations[0]), newProfile)
  assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests, 3)
  assert.equal(first.manager.snapshot().configurationRevision, 1, 'revision is scoped to the explicitly changed source')
  await assert.rejects(readFile(f.oldPath), { code: 'ENOENT' })
  assert.equal(JSON.parse(await readFile(join(store, 'state.json'))).highest, 4)
  assert.deepEqual(await readFile(join(store, key, 'bundle.json')), old.bytes)
})

for (const initialized of [false, true]) test(`a config-only successor cannot reactivate retired skills (initialized=${initialized})`, async t => {
  const f = await migrationFixture(t)
  if (initialized) {
    f.descriptor.migrateFrom = []
    await save(f.descriptorPath, f.descriptor)
    await f.open()
    f.descriptor.migrateFrom = [retired]
    await save(f.descriptorPath, f.descriptor)
  }
  const current = (await readConfiguration(f.paths.config)).value
  current.contentUpdates.skills = true
  await save(f.paths.config, current)
  const first = await f.open()
  assert.equal(first.manager.source.skills, false)
  assert.equal(first.bootstrap.requiresConfiguration, true)
  f.release(1, {}, { organizations: [newProfile] })
  await preparePublisherContent(first.manager, first.bootstrap)
  assert.equal(first.manager.state.active.skills, undefined)
  await first.manager.ready()
})

for (const corruption of ['signature', 'bytes']) test(`retired incompatible cache still rejects invalid ${corruption}`, async t => {
  const f = await migrationFixture(t, 'cache')
  f.descriptor.contentUpdates.baseURL = retired
  const old = f.release(4, { requires: { minClient: version, dsh: '0.1.7-rc.2', capabilities: [] } })
  const scope = digest(JSON.stringify(['example', f.oldSource.publisher, retired, f.oldSource.publicKey]))
  const key = `4-${old.manifest.bundle.sha256}`, store = join(f.paths.updateDataRoot, 'content-updates', scope)
  if (corruption === 'signature') old.envelope.signature = Buffer.alloc(64).toString('base64url')
  await save(join(store, key, 'manifest.json'), old.envelope)
  await writeFile(join(store, key, 'bundle.json'), corruption === 'bytes' ? Buffer.alloc(old.bytes.length) : old.bytes)
  await save(join(store, 'state.json'), { schemaVersion: 1, active: { configuration: key }, highest: 4 })
  f.options.version = '0.4.0'; f.options.identity = { dshVersion: '0.2.0-rc.1' }
  await assert.rejects(f.open(), corruption === 'signature' ? /签名/ : /摘要/)
  assert.ok(await readFile(f.oldPath))
  assert.equal(f.requests.length, 0)
})

test('migration descriptors reject non-HTTPS, query and credential URLs', async t => {
  const f = await fixture(t)
  for (const bad of ['http://updates.example.test', 'https://updates.example.test/?x=1', 'https://user:secret@updates.example.test', '../outside', f.descriptor.contentUpdates.baseURL]) {
    await save(f.descriptorPath, { ...f.descriptor, migrateFrom: [bad] })
    await assert.rejects(readPublisherBootstrap(f.options), /migrateFrom/)
  }
})

const skillsBaseURL = 'https://updates.example.test/skills'

async function enableSplit(f) {
  const contentUpdates = { ...f.descriptor.contentUpdates, skills: true, skillsBaseURL }
  await save(f.descriptorPath, { ...f.descriptor, contentUpdates })
  const folder = join(f.paths.product, 'skills/legacy')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), 'builtin')
  await writeBundledSkillsManifest({ root: f.paths.root, product: f.paths.product, output: f.paths.skillsManifestPath })
}

async function launch(f) {
  const { manager, bootstrap } = await f.open()
  const result = await preparePublisherContent(manager, bootstrap)
  await manager.ready()
  return { manager, result, bootstrap }
}

async function upgradeFixture(t) {
  const f = await fixture(t)
  await enableSplit(f)
  f.release(1)
  f.offerSkills(1)
  await launch(f)
  f.options.logs = join(f.root, 'logs')
  await save(join(f.options.logs, 'desktop-start.json'), { shell: 'electron', productVersion: version })
  f.options.version = '0.4.0'
  f.requests.length = 0
  return f
}

test('portable updates refresh both feeds even when the on-disk Skills migration is deferred', async t => {
  const f = await upgradeFixture(t)
  f.options.deferSkillsSource = true
  f.options.launch = { kind: 'electron-update-v1', version: f.options.version, healthFile: 'isolated' }
  for (const n of [2, 3]) {
    if (n === 3) await rm(join(f.options.logs, 'desktop-start.json'))
    f.release(n)
    f.offerSkills(n)
    const { result } = await launch(f)
    assert.deepEqual([result.configurationRevision, result.skillsRevision], [n, n])
  }
  await save(join(f.options.logs, 'desktop-start.json'), { shell: 'electron', productVersion: f.options.version })
  f.requests.length = 0
  await launch(f)
  assert.deepEqual(f.requests, [])
})

test('a trusted configuration-only publisher can update before startup without a Skills feed', async t => {
  const f = await fixture(t)
  f.release(1)
  await launch(f)
  f.options.logs = join(f.root, 'logs')
  await save(join(f.options.logs, 'desktop-start.json'), { shell: 'electron', productVersion: version })
  f.options.version = '0.4.0'
  f.release(2, { requires: { minClient: f.options.version, capabilities: [] } })
  assert.equal((await launch(f)).result.configurationRevision, 2)
})

test('upgrading refreshes both signed feeds before the first Host, preserving local edits and gating commit on ready', async t => {
  const f = await upgradeFixture(t)
  const local = (await readConfiguration(f.paths.config)).value
  local.features.maxConcurrentRequests = 7
  await save(f.paths.config, local)
  f.release(2, {}, { organizations: [{ id: 'example' }], features: { maxConcurrentRequests: 3 } })
  f.offerSkills(2)
  const { manager, bootstrap } = await f.open()
  const result = await preparePublisherContent(manager, bootstrap)
  assert.deepEqual([result.configurationRevision, result.skillsRevision], [2, 2])
  assert.equal(f.requests.length, 4)
  assert.equal(loadUserConfig(f.paths.config).features.maxConcurrentRequests, 7)
  for (const feed of [manager.configurationFeed, manager.skillsFeed]) {
    assert.match(feed.state.trial, /^2-/)
    assert.notEqual(feed.state.active[feed.source.component], feed.state.trial)
  }
  await manager.ready()
  assert.doesNotMatch(manager.snapshot().message, /下次启动/)
  await save(join(f.options.logs, 'desktop-start.json'), { shell: 'electron', productVersion: f.options.version })
  f.requests.length = 0
  const restart = await launch(f)
  assert.deepEqual([restart.result.configurationRevision, restart.result.skillsRevision], [2, 2])
  assert.deepEqual(f.requests, [])
})

test('upgrade keeps working offline, ignores a corrupt package and independently updates the other feed', async t => {
  const f = await upgradeFixture(t)
  f.responses.clear()
  const offline = await launch(f)
  assert.deepEqual([offline.result.configurationRevision, offline.result.skillsRevision], [1, 1])
  assert.equal(offline.manager.snapshot().state, 'error')
  assert.equal(f.requests.length, 2)
  const bad = f.release(2)
  f.responses.set(bad.manifest.bundle.url, 'bad')
  f.offerSkills(2)
  const partial = await launch(f)
  assert.equal(partial.bootstrap.contentRetry, undefined)
  assert.deepEqual([partial.result.configurationRevision, partial.result.skillsRevision], [1, 2])
  assert.equal(partial.manager.snapshot().components.configuration.state, 'error')
  assert.equal(partial.manager.snapshot().components.skills.state, 'current')
  assert.equal(partial.manager.configurationFeed.state.highest, 1)
  f.release(2)
  f.requests.length = 0
  const refreshed = await launch(f)
  assert.deepEqual([refreshed.result.configurationRevision, refreshed.result.skillsRevision], [2, 2])
  assert.equal(f.requests.filter(url => url.includes('/bundles/')).length, 1)
})

test('one extra launch retries only the unreachable feed and only on the same channel', async t => {
  const f = await upgradeFixture(t)
  const { manifest } = f.release(2)
  f.responses.delete(manifest.bundle.url)
  f.offerSkills(2)
  const start = async () => {
    const { result, bootstrap } = await launch(f)
    return { result, record: { shell: 'electron', productVersion: f.options.version, contentRetry: bootstrap.contentRetry } }
  }
  const { result, record } = await start()
  assert.deepEqual([result.configurationRevision, result.skillsRevision], [1, 2])
  assert.deepEqual(record.contentRetry, { policy: 'development', configuration: true })
  const log = join(f.options.logs, 'desktop-start.json')
  await save(log, { ...record, contentRetry: { ...record.contentRetry, policy: 'stable' } })
  f.requests.length = 0
  await start()
  assert.deepEqual(f.requests, [])
  await save(log, record)
  const failed = await start()
  assert.equal(failed.record.contentRetry, undefined)
  assert.deepEqual(f.requests, [f.descriptor.contentUpdates.baseURL + '/development/latest.json', manifest.bundle.url])
  await save(log, failed.record)
  f.requests.length = 0
  f.release(2)
  await start()
  assert.deepEqual(f.requests, [])
  await save(log, record)
  assert.equal((await start()).result.configurationRevision, 2)
  assert.equal(f.requests.length, 2)
})

test('using local defaults after an incompatible upgrade offer keeps the software update hint', async t => {
  const f = await upgradeFixture(t)
  f.release(2, { requires: { minClient: '0.5.0', capabilities: [] } })
  const { result, manager } = await launch(f)
  assert.deepEqual([result.configurationRevision, result.skillsRevision], [1, 1])
  assert.equal(manager.snapshot().components.configuration.state, 'requires_software')
  assert.equal(f.requests.length, 2)
})

test('automatic upgrade refresh respects channel, existing pending data and local switches', async t => {
  const f = await upgradeFixture(t)
  const prepared = f.release(2)
  const { manager } = await f.open()
  await manager.configurationFeed.importOffline(prepared.offline)
  f.release(3)
  f.offerSkills(2)
  const local = (await readConfiguration(f.paths.config)).value
  local.contentUpdates.skills = false
  await save(f.paths.config, local)
  const pending = await launch(f)
  assert.equal(pending.result.configurationRevision, 2)
  assert.equal(pending.result.skillsRevision, undefined)
  assert.deepEqual(f.requests, [])
  const next = await launch(f)
  assert.equal(next.result.configurationRevision, 3)
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests[0].endsWith('/development/latest.json'))
})

test('a failed upgrade Host rolls both trials back and does not retry rejected content', async t => {
  const f = await upgradeFixture(t)
  f.release(2)
  f.offerSkills(2)
  const { manager, bootstrap } = await f.open()
  const change = await preparePublisherContent(manager, bootstrap)
  assert.deepEqual([change.configurationRevision, change.skillsRevision], [2, 2])
  assert.equal(await manager.rollback(new Error('synthetic startup failure')), true)
  f.requests.length = 0
  const again = await launch(f)
  assert.deepEqual([again.result.configurationRevision, again.result.skillsRevision], [1, 1])
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests.every(url => url.endsWith('/latest.json')))
})

test('cancelling an upgrade before preparation leaves both feeds untouched', async t => {
  const f = await upgradeFixture(t)
  f.release(2)
  f.offerSkills(2)
  const { manager, bootstrap } = await f.open()
  await assert.rejects(preparePublisherContent(manager, bootstrap, { cancelled: () => true }), { code: 'EDUWORK_STARTUP_CANCELLED' })
  assert.deepEqual(f.requests, [])
  assert.deepEqual([manager.configurationFeed.state.highest, manager.skillsFeed.state.highest], [1, 1])
  await assert.rejects(preparePublisherContent(manager, bootstrap, { cancelled: () => f.requests.length === 2 }),
    { code: 'EDUWORK_STARTUP_CANCELLED' })
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests.every(url => url.endsWith('/latest.json')))
  assert.equal(manager.state.pending, null)
})

test('custom feeds, pending desktop migrations, external configs, invalid startup records and downgrades opt out of startup refresh', async t => {
  const f = await upgradeFixture(t)
  const record = join(f.options.logs, 'desktop-start.json')
  for (const prior of ['0.5.0', '0.4.0', 'not a version']) {
    await save(record, { shell: 'electron', productVersion: prior })
    await launch(f)
  }
  await writeFile(record, '{')
  await launch(f)
  await save(record, { shell: 'electron', productVersion: version })
  f.options.migrateLegacy = false
  await launch(f)
  f.options.migrateLegacy = true
  f.options.deferSkillsSource = true
  await launch(f)
  f.options.launch = { kind: 'legacy-wails-v1', version: f.options.version }
  await launch(f)
  f.options.launch = { kind: 'electron-update-v1', version: '0.5.0' }
  await launch(f)
  delete f.options.launch
  f.options.deferSkillsSource = false
  const local = (await readConfiguration(f.paths.config)).value
  local.contentUpdates.skillsBaseURL = 'https://other.example.test/skills'
  await save(f.paths.config, local)
  await launch(f)
  assert.deepEqual(f.requests, [])
})

test('an upgrade uses both publisher defaults without changing rollback files, then saves the split on a normal restart', async t => {
  const f = await fixture(t)
  f.release(16, { components: { configuration: 12 } })
  const original = await launch(f)
  const local = (await readConfiguration(f.paths.config)).value
  local.contentUpdates.configuration = false
  local.contentUpdates.skills = false
  local.organizations.push({ id: 'personal' })
  local.features.maxConcurrentRequests = 9
  await save(f.paths.config, local)
  const before = await readFile(f.paths.config, 'utf8')
  await enableSplit(f)
  f.options.deferSkillsSource = true
  f.offerSkills(1)
  f.requests.length = 0
  const { manager, result } = await launch(f)
  assert.equal(result.configurationRevision, 12)
  assert.equal(manager.configurationFeed.store, original.manager.store)
  assert.equal(manager.configurationFeed.state.highest, 16)
  assert.equal(result.skillsRevision, 1)
  assert.ok(f.requests.every(url => url.startsWith(skillsBaseURL)))
  assert.equal(await readFile(f.paths.config, 'utf8'), before)

  f.options.deferSkillsSource = false
  f.responses.clear(); f.requests.length = 0
  const next = await launch(f)
  assert.equal(next.result.configurationRevision, 12)
  assert.equal(next.result.skillsRevision, 1)
  assert.equal(await readFile(join(next.result.skillRoot, 'legacy/SKILL.md'), 'utf8'), '# Legacy skill\n')
  assert.deepEqual(f.requests, [])
  const stored = loadUserConfig(f.paths.config)
  assert.equal(stored.contentUpdates.skillsBaseURL, skillsBaseURL)
  assert.equal(stored.contentUpdates.configuration, true)
  assert.equal(stored.contentUpdates.skills, true)
  assert.equal(stored.features.maxConcurrentRequests, 9)
  assert.equal(stored.organizations.at(-1).id, 'personal')
})

test('a missing Skills feed does not block signed configuration and a configuration outage does not block later Skills', async t => {
  const f = await fixture(t, 'darwin')
  await enableSplit(f)
  f.release(12)
  const { manager, result } = await launch(f)
  assert.equal(result.configurationRevision, 12)
  assert.equal(result.skillRoot, undefined)
  assert.equal(manager.snapshot().components.skills.state, 'error')
  f.responses.clear()
  f.offerSkills(1)
  const status = await manager.check()
  assert.equal(status.components.configuration.state, 'error')
  assert.equal(status.components.skills.state, 'available')
  assert.equal((await manager.download()).state, 'ready')
  const next = await launch(f)
  assert.equal(next.result.configurationRevision, 12)
  assert.equal(next.result.skillsRevision, 1)
})

test('a valid Skills signature cannot replace required configuration, online or offline', async t => {
  const f = await fixture(t)
  await enableSplit(f)
  const skill = f.offerSkills(1)
  const { manager, bootstrap } = await f.open()
  await assert.rejects(preparePublisherContent(manager, bootstrap), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  assert.ok(f.requests.every(url => !url.startsWith(skillsBaseURL)))
  await assert.rejects(manager.configurationFeed.importOffline(skill.offline), /对应组件/)
  const config = f.release(12)
  await assert.rejects(manager.skillsFeed.importOffline(config.offline), /对应组件/)
  f.responses.clear()
  await manager.importOffline(skill.offline)
  await manager.importOffline(config.offline)
  const { result } = await launch(f)
  assert.equal(result.configurationRevision, 12)
  assert.equal(result.skillsRevision, 1)
})

test('a listed retired source adopts both defaults but still requires the replacement configuration', async t => {
  const f = await migrationFixture(t)
  f.oldValue.contentUpdates.configuration = false
  await save(f.oldPath, f.oldValue)
  await enableSplit(f)
  f.offerSkills(1)
  await assert.rejects(launch(f), { code: 'EDUWORK_BOOTSTRAP_REQUIRED' })
  f.release(1, {}, { organizations: [newProfile] })
  const { result } = await launch(f)
  assert.equal(result.configurationRevision, 1)
  assert.equal(result.skillsRevision, 1)
  assert.equal(loadUserConfig(f.paths.config).organizations.at(-1).id, 'personal')
})

test('a split publisher leaves custom sources, explicit test files and existing split preferences alone', async t => {
  const f = await fixture(t)
  await f.open()
  await enableSplit(f)
  const source = f.descriptor.contentUpdates
  const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })
  for (const patch of [{ publisher: 'other' }, { publicKey: otherKey }, { baseURL: 'https://other.example.test' }, { skillsBaseURL }, null]) {
    const local = { schemaVersion: 1, contentUpdates: { ...source, ...patch } }
    await save(f.paths.config, local)
    const bootstrap = await publisherBootstrap({ ...f.options, migrateLegacy: patch !== null })
    assert.equal(bootstrap.source.skills, false)
    assert.equal(await readFile(f.paths.config, 'utf8'), JSON.stringify(local))
  }
})
