import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, chmod, rename } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { ContentUpdates } from '../content-updates.mjs'
import { compareVersions, contentFeed, contentUpdateSource, digest, verifiedManifest, validateBundle } from '../content-update-protocol.mjs'
import { loadUserConfig } from '../user-config.mjs'
import { readConfiguration } from '../configuration-file.mjs'
import { createContentUpdate } from '../../scripts/create-content-update.mjs'
import { writeBundledSkillsManifest } from '../../scripts/write-bundled-skills-manifest.mjs'
import { desktopPaths } from '../../dsh-electron/src/desktop-paths.mjs'

test('academic calendars follow signed configuration trials, revisions and offline restarts', async t => {
  const f = await fixture(t)
  const calendar = { schemaVersion: 2, academicYear: 'test-year', revision: 1,
    terms: [{ id: 'spring', name: 'Spring', firstDay: '2027-03-01', lastDay: '2027-03-07',
      phases: [{ kind: 'teaching', name: 'Teaching', firstDay: '2027-03-01', lastDay: '2027-03-07' }] }] }
  const planFile = join(f.root, 'calendar-plan.json'), keyFile = join(f.root, 'key.pem')
  await writeFile(keyFile, f.keys.privateKey.export({type: 'pkcs8', format: 'pem'}))
  await writeFile(join(f.root, 'config.json'), JSON.stringify({features: {visionFallback: true}}))
  await writeFile(join(f.root, 'year.json'), JSON.stringify(calendar))
  const plan = { channel: 'development', revision: 1, requires,
    configuration: { path: 'config.json', revision: 1, academicCalendars: ['year.json'] } }
  await writeFile(planFile, JSON.stringify(plan))
  const output = join(f.root, 'release')
  const manifest = await createContentUpdate({config: f.configPath, planFile, keyFile, output})
  const envelope = await readFile(join(output, 'development/latest.json'))
  f.responses.set(f.source.baseURL + '/development/latest.json', envelope)
  f.responses.set(manifest.bundle.url, await readFile(join(output, 'bundles', new URL(manifest.bundle.url).pathname.split('/').at(-1))))
  let manager = await f.open()
  await manager.check()
  assert.equal((await manager.download()).state, 'ready')
  const applied = await manager.prepare()
  assert.deepEqual(JSON.parse(await readFile(applied.academicCalendarsFile)), [calendar])
  await manager.ready()
  f.responses.clear()
  await writeFile(applied.academicCalendarsFile, 'stale file')
  manager = await f.open()
  assert.deepEqual(JSON.parse(await readFile((await manager.prepare()).academicCalendarsFile)), [calendar])
  assert.equal(f.requests.length, 2)

  const updated = {...calendar, revision: 2, breaks: [{id: 'vacation', name: 'Vacation', firstDay: '2027-03-08', lastDay: '2027-03-12'}]}
  const changed = f.release(2, {configuration: 2}, undefined, {academicCalendars: [updated]})
  await manager.importOffline(offlineBytes(changed))
  assert.deepEqual(JSON.parse(await readFile((await manager.prepare()).academicCalendarsFile)), [updated])
  await manager.rollback(Error('trial failed'))
  assert.deepEqual(JSON.parse(await readFile((await manager.prepare()).academicCalendarsFile)), [calendar])
  const replacement = f.release(2, {configuration: 2}, undefined, {academicCalendars: [calendar]})
  await assert.rejects(manager.importOffline(offlineBytes(replacement), {retryFailed: true}), /不能替换/)
  for (const [item, error] of [
    [f.release(3), /遗漏/],
    [f.release(3, undefined, undefined, { academicCalendars: [{...updated, revision: 1}] }), /修订号/],
    [f.release(3, undefined, undefined, { academicCalendars: [calendar, calendar] }), /每学年/],
    [f.release(3, undefined, undefined, { academicCalendars: [{...calendar, terms: []}] }), /缺少学期/],
  ]) await assert.rejects(manager.importOffline(offlineBytes(item)), error)
})

const version='0.3.6-dev.20260916.1'
const requires={minClient:version,dsh:'0.1.5-rc.2',capabilities:['package:@eduwork/dsh-oidc']}
const skill=(body='---\nname: example\ndescription: Example skill\n---\nUse the installed tools.')=>{
  const bytes=Buffer.from(body)
  return {entries:[{name:'example',requires}],files:[{path:'example/SKILL.md',data:bytes.toString('base64'),bytes:bytes.length,sha256:digest(bytes)}]}
}
async function fixture(t,permissions={},mac=false) {
  const directory=await mkdtemp(join(tmpdir(),'eduwork-content-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const paths=mac?desktopPaths({appRoot:join(directory,'Example.app/Contents/Resources/app'),appData:join(directory,'Application Support'),platform:'darwin',
    settings:{distribution:'example',productVersion:version,product:'../product',node:'../runtime/node',configurationOwnership:'user'}}):null
  const root=paths?.root??join(directory,'Original app'),product=paths?.product??join(root,'resources/product'),configPath=paths?.config??join(root,'config/eduwork.jsonc')
  await mkdir(join(product,'skills/example'),{recursive:true});await mkdir(dirname(configPath),{recursive:true})
  const builtin=Buffer.from('builtin skill'),keys=generateKeyPairSync('ed25519')
  await writeFile(join(product,'skills/example/SKILL.md'),builtin)
  if(mac)await writeBundledSkillsManifest({root,product,output:paths.skillsManifestPath})
  else await writeFile(join(root,'RELEASE-MANIFEST.json'),JSON.stringify({files:[{path:'resources/product/skills/example/SKILL.md',sha256:digest(builtin)}]}))
  const source={publisher:'example',baseURL:'https://updates.example.test/content',publicKey:keys.publicKey.export({type:'spki',format:'pem'}),configuration:true,skills:false,...permissions}
  const base={schemaVersion:1,product:{name:'Custom name'},desktop:{closeAction:'exit'},features:{visionFallback:false,maxConcurrentRequests:3},organizations:[],contentUpdates:source}
  await writeFile(configPath,JSON.stringify(base))
  const environment={version,dshVersion:requires.dsh,capabilities:requires.capabilities},responses=new Map(),requests=[]
  const fetchImpl=async url=>{requests.push(url);return new Response(responses.get(url)??'',{status:responses.has(url)?200:404})}
  const options={root,product,configPath,version,distribution:'example',identity:{dshVersion:requires.dsh,managedPackages:{'@eduwork/dsh-oidc':{}}},policy:'development',fetchImpl,
    ...(mac?{dataRoot:paths.updateDataRoot,skillsManifestPath:paths.skillsManifestPath}:{})}
  const open=async()=>new ContentUpdates(options).init()
  const release=(revision,components={configuration:revision},bundle={schemaVersion:1,configuration:{features:{visionFallback:true}}},extra={})=>{
    const bytes=Buffer.from(JSON.stringify(bundle)),manifest={schemaVersion:1,publisher:source.publisher,channel:'development',revision,requires,components,bundle:{url:`${source.baseURL}/bundles/${revision}.json`,bytes:bytes.length,sha256:digest(bytes)},...extra}
    const payload=Buffer.from(JSON.stringify(manifest)),envelope={schemaVersion:1,payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')}
    responses.set(source.baseURL+'/'+manifest.channel+'/latest.json',JSON.stringify(envelope));responses.set(manifest.bundle.url,bytes)
    return {manifest,envelope,bytes}
  }
  return {directory,root,product,configPath,base,source,keys,environment,responses,requests,options,open,release}
}

const offlineBytes = release => Buffer.from(JSON.stringify({schemaVersion:1,manifest:release.envelope,bundle:release.bytes.toString('base64')}))

test('stable startup cancels pending dev content without lowering revision floor or changing active configuration', async t => {
  const f = await fixture(t)
  f.release(9)
  let manager = await f.open(); await manager.check(); await manager.download()
  const key = manager.state.pending
  f.options.policy = 'stable'
  manager = await f.open(); await manager.prepare(); await manager.ready()
  assert.equal(manager.state.pending, null)
  assert.equal(manager.state.highest, 9)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback, false)
  assert.equal((await manager.cached(key)).manifest.revision, 9)
  f.release(8, {configuration: 8}, undefined, {channel: 'stable'})
  await manager.check()
  assert.equal(manager.snapshot().state, 'current')
})

test('signed configuration delivers child defaults independently and preserves local edits', async t => {
  const f=await fixture(t)
  const compatible={...requires,dsh:'0.1.7-rc.2'}
  f.options.identity.dshVersion=compatible.dsh
  f.release(1,{configuration:1},{schemaVersion:1,configuration:{features:{maxActiveSubagents:2}}},{requires:compatible})
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  assert.equal(loadUserConfig(f.configPath).features.maxActiveSubagents,2)
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,3)
  const local={...f.base,features:{...f.base.features,maxActiveSubagents:5}}
  await writeFile(f.configPath,JSON.stringify(local))
  f.release(2,{configuration:2},{schemaVersion:1,configuration:{features:{maxActiveSubagents:1}}},{requires:compatible})
  await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  assert.equal(loadUserConfig(f.configPath).features.maxActiveSubagents,5)
  assert.ok(manager.snapshot().configurationConflicts.includes('features.maxActiveSubagents'))
})

test('a failed startup rolls a prepared content trial back to the previous configuration', async t => {
  const f=await fixture(t)
  f.release(1,{configuration:1})
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open()
  const prepared=await manager.prepare()
  assert.equal(prepared.configurationRevision,1)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true,'the prepared trial is visible before Host startup')
  const trial=manager.state.trial
  assert.ok(trial,'the content journal records the trial')
  assert.equal(await manager.rollback(Error('Synthetic startup failure')),true)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,false,'rollback restores the previous configuration')
  const journal=JSON.parse(await readFile(manager.statePath,'utf8'))
  assert.equal(journal.trial,null)
  assert.equal(journal.pending,null)
  assert.deepEqual(journal.rejected,[trial])
  assert.equal(journal.active.configuration,undefined)
})

test('a ready content trial is already committed when a later startup failure is reported', async t => {
  const f=await fixture(t)
  f.release(1,{configuration:1})
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open()
  await manager.prepare()
  await manager.ready()
  assert.equal(manager.state.trial,null,'ready commits the trial before advertising success')
  assert.equal(await manager.rollback(Error('Synthetic renderer failure during desktop ready')),false)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true)
  const journal=JSON.parse(await readFile(manager.statePath,'utf8'))
  assert.equal(journal.active.configuration,manager.selected.configuration)
})
async function moveFixture(f) {
  const destination=join(f.directory,'Moved app with spaces')
  // Both paths are children of this test's own temporary directory.
  await rename(f.root,destination)
  Object.assign(f,{root:destination,configPath:join(destination,'config/eduwork.jsonc'),product:join(destination,'resources/product')})
  Object.assign(f.options,{root:f.root,configPath:f.configPath,product:f.product})
}

for(const mode of ['online','offline']) test(`Windows read-only replacement failure survives relocation and ${mode} retry without losing data`,{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t,{skills:true}),release=f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()})
  let manager=await f.open();await manager.check();await manager.download()
  const key=manager.state.pending,original=await readFile(f.configPath,'utf8')
  await writeFile(join(f.root,'data/history.txt'),'keep this history')
  await chmod(f.configPath,0o444)
  try {
    manager=await f.open()
    await assert.rejects(manager.prepare(),error=>error.code==='EDUWORK_CONTENT_IO'&&error.cause.code==='EPERM')
    assert.equal(await readFile(f.configPath,'utf8'),original)
    assert.deepEqual(manager.state.rejected,[])
    assert.equal(manager.state.retryable,key)
    assert.equal(manager.state.pending,null)
  } finally {await chmod(f.configPath,0o600)}
  await moveFixture(f)
  manager=await f.open()
  assert.equal(manager.state.highest,1)
  if(mode==='online') {
    assert.equal((await manager.check({repair:true})).state,'available')
    assert.equal((await manager.download()).state,'ready')
  } else {
    f.responses.clear();f.requests.length=0
    assert.equal((await manager.importOffline(offlineBytes(release))).state,'ready')
    assert.equal(f.requests.length,0)
  }
  manager=await f.open()
  const prepared=await manager.prepare()
  assert.equal(prepared.configurationRevision,1);assert.equal(prepared.skillsRevision,1)
  await manager.ready()
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true)
  assert.equal(await readFile(join(f.root,'data/history.txt'),'utf8'),'keep this history')
  assert.equal(await readFile(manager.configurationFile.backup,'utf8'),original)
  assert.deepEqual((await readdir(dirname(manager.configurationFile.backup))).filter(name=>name.endsWith('.jsonc')),['eduwork.previous.jsonc'])
  assert.deepEqual(manager.state.rejected,[])
})

for(const mode of ['online','offline']) test(`legacy rejection requires explicit ${mode} retry after relocation and preserves local edits`,async t=>{
  const f=await fixture(t),release=f.release(1),first=await f.open()
  await first.check();await first.download()
  const key=first.state.pending
  // Exact journal shape written by releases that misclassified local I/O failures.
  await writeFile(first.statePath,JSON.stringify({schemaVersion:1,active:{},pending:null,trial:null,rejected:[key],highest:1}))
  f.base.features.maxConcurrentRequests=7
  await writeFile(f.configPath,JSON.stringify(f.base))
  await moveFixture(f)
  let manager=await f.open();await manager.prepare()
  assert.equal((await manager.check({repair:true})).state,'error')
  await assert.rejects(manager.importOffline(offlineBytes(release)),/未通过启动检查/)
  if(mode==='online') {
    assert.equal((await manager.check({repair:true,retryFailed:true})).state,'available')
    assert.equal((await manager.download()).state,'ready')
  } else {
    f.responses.clear();f.requests.length=0
    assert.equal((await manager.importOffline(offlineBytes(release),{retryFailed:true})).state,'ready')
    assert.equal(f.requests.length,0)
  }
  manager=await f.open();assert.equal((await manager.prepare()).configurationRevision,1);await manager.ready()
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,7)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true)
  assert.equal(manager.state.highest,1)
  assert.deepEqual(manager.state.rejected,[])
})

test('manual recovery never waives signatures, content hashes, compatibility or the exact revision floor',async t=>{
  const f=await fixture(t),release=f.release(2),first=await f.open()
  await first.check();await first.download()
  const key=first.state.pending
  await writeFile(first.statePath,JSON.stringify({schemaVersion:1,active:{},pending:null,trial:null,rejected:[key],highest:2}))
  const manager=await f.open(),before=await readFile(manager.statePath,'utf8')
  const altered=JSON.parse(offlineBytes(release));altered.manifest.signature=Buffer.alloc(64).toString('base64url')
  await assert.rejects(manager.importOffline(Buffer.from(JSON.stringify(altered)),{retryFailed:true}),/签名/)
  const corrupt=JSON.parse(offlineBytes(release));corrupt.bundle=Buffer.alloc(release.bytes.length).toString('base64')
  await assert.rejects(manager.importOffline(Buffer.from(JSON.stringify(corrupt)),{retryFailed:true}))
  const different=f.release(2,{configuration:2},{schemaVersion:1,configuration:{features:{maxConcurrentRequests:9}}})
  await assert.rejects(manager.importOffline(offlineBytes(different),{retryFailed:true}),/修订号/)
  const lower=f.release(1)
  await assert.rejects(manager.importOffline(offlineBytes(lower),{retryFailed:true}),/修订号/)
  const wrongChannel=f.release(2,undefined,undefined,{channel:'stable'})
  await assert.rejects(manager.importOffline(offlineBytes(wrongChannel),{retryFailed:true}),/身份/)
  manager.environment.dshVersion='0.0.1'
  await assert.rejects(manager.importOffline(offlineBytes(release),{retryFailed:true}),/DSH/)
  assert.equal(await readFile(manager.statePath,'utf8'),before)
  assert.equal(manager.state.pending,null)
})

test('a failed manually retried health check is rejected again instead of retrying on every launch',async t=>{
  const f=await fixture(t),release=f.release(1),manager=await f.open()
  await manager.importOffline(offlineBytes(release));await manager.prepare();await manager.rollback()
  await manager.importOffline(offlineBytes(release),{retryFailed:true});await manager.prepare()
  // Desktop never reports ready on the second attempt either.
  const next=await f.open();await next.prepare()
  assert.equal((await next.check({repair:true})).state,'error')
  await assert.rejects(next.importOffline(offlineBytes(release)),/未通过启动检查/)
  assert.equal(next.state.highest,1)
})

test('interrupted file application rolls back then offers the same signed revision again',async t=>{
  const f=await fixture(t),release=f.release(1),manager=await f.open()
  await manager.importOffline(offlineBytes(release))
  manager.state.trial=manager.state.pending;manager.state.trialPhase='applying';await manager.save()
  await manager.configurationFile.apply({scope:manager.scope,key:manager.state.pending,revision:1,patch:{features:{visionFallback:true}}})
  // Terminate after the file replacement but before Host startup is recorded.
  const next=await f.open()
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,false)
  assert.deepEqual(next.state.rejected,[])
  assert.equal((await next.check({repair:true})).state,'available')
  await next.download();assert.equal((await next.prepare()).configurationRevision,1);await next.ready()
})

for(const code of ['EACCES','EBUSY','EROFS','ENOSPC']) test(`${code} after file activation keeps a retryable journal even if rollback initially fails`,async t=>{
  const f=await fixture(t),release=f.release(1),manager=await f.open()
  await manager.importOffline(offlineBytes(release));await manager.prepare()
  const error=Object.assign(new Error('synthetic filesystem failure'),{code})
  manager.configurationFile.rollback=async()=>{throw error}
  const wrapped=Object.assign(new Error('first-run recovery',{cause:error}),{code:'EDUWORK_BOOTSTRAP_REQUIRED'})
  await assert.rejects(manager.rollback(wrapped),{code})
  const next=await f.open()
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,false)
  assert.deepEqual(next.state.rejected,[])
  assert.equal((await next.check({repair:true})).state,'available')
})

test('Windows journal write failure during crash recovery does not reset the revision floor',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t),release=f.release(7),manager=await f.open()
  await manager.importOffline(offlineBytes(release));await manager.prepare()
  const before=await readFile(manager.statePath,'utf8')
  await chmod(manager.statePath,0o444)
  try {await assert.rejects(f.open(),{code:'EPERM'});assert.equal(await readFile(manager.statePath,'utf8'),before)}
  finally {await chmod(manager.statePath,0o600)}
  const next=await f.open()
  assert.equal(next.state.highest,7)
  assert.equal(next.state.rejected.length,1)
})

test('content activates by writing the one config after restart, keeps one backup and commits after desktop ready',async t=>{
  const f=await fixture(t,{skills:true}),original=await readFile(f.configPath,'utf8'),manager=await f.open()
  f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()})
  await manager.prepare();assert.equal((await manager.check()).state,'available')
  assert.equal((await manager.download()).state,'ready')
  assert.equal(manager.snapshot().configurationRevision,0)
  assert.equal(await readFile(f.configPath,'utf8'),original)
  const restarted=await f.open(),prepared=await restarted.prepare()
  assert.equal(prepared.configurationRevision,1);assert.equal(prepared.skillsRevision,1)
  assert.equal(prepared.configurationPatch,undefined)
  const effective=loadUserConfig(f.configPath)
  assert.equal(effective.features.visionFallback,true);assert.equal(effective.features.maxConcurrentRequests,3)
  assert.equal(effective.closeAction,'exit');assert.equal(effective.product.name,'Custom name')
  assert.match(await readFile(join(prepared.skillRoot,'example/SKILL.md'),'utf8'),/installed tools/)
  assert.equal(await readFile(join(f.product,'skills/example/SKILL.md'),'utf8'),'builtin skill')
  await restarted.ready()
  const stable=await f.open();assert.equal((await stable.prepare()).configurationRevision,1)
  await stable.selectPolicy('stable');assert.equal(stable.snapshot().configurationRevision,1)
  f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()},{channel:'stable'})
  assert.equal((await stable.check()).state,'current')
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true)
  assert.equal(await readFile(restarted.configurationFile.backup,'utf8'),original)
})

test('failed trial and interrupted startup roll back both components without a restart loop',async t=>{
  const f=await fixture(t,{skills:true})
  f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()})
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  f.release(2,{configuration:2,skills:2},{schemaVersion:1,configuration:{features:{visionFallback:false}},skills:skill('updated')})
  await manager.check();await manager.download()
  const trial=await f.open();assert.equal((await trial.prepare()).configurationRevision,2)
  // Simulate termination before desktopReady; journal still points at revision 1.
  const afterCrash=await f.open(),restored=await afterCrash.prepare()
  assert.equal(restored.configurationRevision,1);assert.equal(restored.skillsRevision,1)
  assert.equal((await afterCrash.check()).state,'error')
  f.release(3,{configuration:3,skills:3},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()});await afterCrash.check();await afterCrash.download()
  const next=await f.open();await next.prepare();assert.equal(await next.rollback(),true)
  assert.equal(await next.rollback(),false)
  assert.equal((await (await f.open()).prepare()).configurationRevision,1)
})

test('macOS signed content uses external state and validates the packaged Skill manifest without writing inside the app',async t=>{
  const f=await fixture(t,{skills:true},true)
  const snapshot=async folder=>{
    const entries=[]
    for(const item of await readdir(folder,{withFileTypes:true})) {
      const path=join(folder,item.name)
      if(item.isDirectory())entries.push([item.name,await snapshot(path)])
      else entries.push([item.name,digest(await readFile(path))])
    }
    return entries
  }
  const before=await snapshot(f.root),originalConfig=await readFile(f.configPath,'utf8')
  f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()})
  let manager=await f.open()
  assert.equal(manager.store.startsWith(f.root),false)
  assert.equal((await manager.check()).state,'available')
  assert.equal((await manager.download()).state,'ready')
  manager=await f.open();const prepared=await manager.prepare()
  assert.equal(prepared.configurationRevision,1);assert.equal(prepared.skillsRevision,1)
  assert.equal(prepared.skillRoot.startsWith(f.root),false)
  await manager.ready()
  assert.equal((await (await f.open()).prepare()).skillsRevision,1)
  assert.deepEqual(await snapshot(f.root),before)
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,true)
  assert.equal(await readFile(manager.configurationFile.backup,'utf8'),originalConfig)
  await writeFile(join(f.product,'skills/example/SKILL.md'),'local edit')
  f.release(2,{configuration:2,skills:2},{schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()})
  await manager.check();assert.equal((await manager.download()).state,'error')
  assert.match(manager.snapshot().message,/本地修改/)
})

test('configuration can update while Skills are opted out and locally edited', async t => {
  const f = await fixture(t, { skills: false })
  const local = join(f.product, 'skills/example/SKILL.md')
  await writeFile(local, 'local edit')
  f.release(1, { configuration: 1, skills: 1 }, { schemaVersion: 1, configuration: { features: { visionFallback: true } }, skills: skill() })
  const manager = await f.open()
  assert.equal((await manager.check()).state, 'available')
  assert.equal((await manager.download()).state, 'ready')
  const prepared = await manager.prepare()
  assert.equal(prepared.configurationRevision, 1)
  assert.equal(prepared.skillRoot, undefined)
  await manager.ready()
  assert.equal(await readFile(local, 'utf8'), 'local edit')
})

test('invalid signature, digest, dependencies and forbidden config never change installed content',async t=>{
  const f=await fixture(t),manager=await f.open()
  const offer=f.release(1)
  const other=generateKeyPairSync('ed25519')
  offer.envelope.signature=sign(null,Buffer.from(offer.envelope.payload,'base64url'),other.privateKey).toString('base64url')
  f.responses.set(f.source.baseURL+'/development/latest.json',JSON.stringify(offer.envelope))
  assert.equal((await manager.check()).state,'error')
  f.release(2);await manager.check()
  f.responses.set(f.source.baseURL+'/bundles/2.json','corrupt')
  assert.equal((await manager.download()).state,'error');assert.equal(manager.state.pending,null)
  f.release(3,undefined,undefined,{requires:{...requires,minClient:'0.4.0'}})
  assert.equal((await manager.check()).state,'requires_software')
  f.release(4,undefined,undefined,{requires:{...requires,capabilities:['tool:missing']}})
  assert.equal((await manager.check()).state,'requires_software')
  f.release(5,{configuration:5},{schemaVersion:1,configuration:{updates:{provider:'disabled'}}})
  await manager.check();assert.equal((await manager.download()).state,'error')
  assert.equal(manager.state.pending,null)
  f.release(6,{configuration:6},{schemaVersion:1,configuration:{features:{visionFallback:'invalid'}}})
  await manager.check();assert.equal((await manager.download()).state,'error')
  assert.equal(loadUserConfig(f.configPath).features.visionFallback,false)
  assert.equal((await readdir(manager.store)).filter(name=>name.startsWith('.stage-')).length,0)
})

test('a newer full package supersedes stale config and cancels incompatible pending content',async t=>{
  const f=await fixture(t);f.release(1)
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  f.base.contentUpdates.bundled={configuration:2}
  await writeFile(f.configPath,JSON.stringify(f.base))
  manager=await f.open();assert.equal((await manager.prepare()).configurationPatch,undefined)
  assert.equal(manager.snapshot().configurationRevision,2)
  f.release(3);await manager.check();await manager.download()
  f.options.version='0.4.0';f.options.identity.dshVersion='0.2.0'
  manager=await f.open();assert.deepEqual(await manager.prepare(),{})
  assert.equal(manager.state.pending,null)
})

test('local bundled skill edits prevent replacement; personal and workspace skills are untouched',async t=>{
  const f=await fixture(t,{skills:true,configuration:false}),manager=await f.open()
  await mkdir(join(f.root,'data/personal-skills'),{recursive:true})
  await writeFile(join(f.root,'data/personal-skills/SKILL.md'),'personal')
  await writeFile(join(f.product,'skills/example/SKILL.md'),'local edit')
  f.release(1,{skills:1},{schemaVersion:1,skills:skill()})
  await manager.check();assert.equal((await manager.download()).state,'error')
  assert.equal(await readFile(join(f.product,'skills/example/SKILL.md'),'utf8'),'local edit')
  assert.equal(await readFile(join(f.root,'data/personal-skills/SKILL.md'),'utf8'),'personal')
})

test('configuration management is opt-in and a missing generic config remains usable',async t=>{
  const f=await fixture(t,{skills:true});f.base.contentUpdates.configuration=false
  await writeFile(f.configPath,JSON.stringify(f.base))
  const manager=await f.open();f.release(1)
  assert.equal((await manager.check()).state,'error')
  await rm(f.configPath)
  const disabled=await f.open();assert.equal(disabled.snapshot().enabled,false)
  assert.deepEqual(await disabled.prepare(),{})
})

test('manual edits between first download and restart are retained; disabling config still permits combined Skills releases',async t=>{
  const f=await fixture(t,{skills:true}),manager=await f.open()
  f.release(1,{configuration:1,skills:1},{schemaVersion:1,configuration:{features:{maxConcurrentRequests:4}},skills:skill()})
  await manager.check();await manager.download()
  const local={...f.base,features:{...f.base.features,maxConcurrentRequests:7}}
  await writeFile(f.configPath,JSON.stringify(local))
  let next=await f.open();await next.prepare();await next.ready()
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,7)
  assert.ok(next.snapshot().configurationConflicts.includes('features.maxConcurrentRequests'))
  local.contentUpdates.configuration=false
  await writeFile(f.configPath,JSON.stringify(local))
  next=await f.open()
  f.release(2,{configuration:2,skills:2},{schemaVersion:1,configuration:{features:{maxConcurrentRequests:6}},skills:skill('updated skill')})
  await next.check();assert.equal((await next.download()).state,'ready')
  const disabled=await f.open(),prepared=await disabled.prepare();await disabled.ready()
  assert.equal(prepared.skillsRevision,2)
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,7)
  assert.equal(loadUserConfig(f.configPath).contentUpdates.configuration,false)
})

test('signed skills reject path traversal, executable payloads, duplicate files and undeclared entries',async t=>{
  const f=await fixture(t)
  for(const path of ['../escape','example/../../escape','example/CON.txt','example/file.exe','example/file.dll','example/file:stream','/abs','example\\file','example/end.','unlisted/SKILL.md']) {
    const skills=skill();skills.files[0].path=path
    const item=f.release(1,{skills:1},{schemaVersion:1,skills})
    assert.throws(()=>validateBundle(item.bytes,item.manifest,f.environment),undefined,path)
  }
  const skills=skill();skills.files.push({...skills.files[0],path:'EXAMPLE/skill.md'})
  const item=f.release(1,{skills:1},{schemaVersion:1,skills})
  assert.throws(()=>validateBundle(item.bytes,item.manifest,f.environment),/重复/)
})

test('signed manifest is bound to publisher/channel and same-origin content root',async t=>{
  const f=await fixture(t)
  for(const extra of [{publisher:'other'},{channel:'stable'},{bundle:{url:'https://evil.example.test/x',bytes:2,sha256:'a'.repeat(64)}}]) {
    const item=f.release(1,undefined,undefined,extra)
    assert.throws(()=>verifiedManifest(item.envelope,f.source,'development'))
  }
  assert.equal(compareVersions('0.3.6-dev.20260916.10','0.3.6-dev.20260916.9'),1)
  assert.equal(compareVersions('0.3.6','0.3.6-dev.20260916.10'),1)
})

test('publisher CLI output is consumable and signing-key mismatches fail before output',async t=>{
  const f=await fixture(t,{skills:true}),planFile=join(f.root,'plan.json'),keyFile=join(f.root,'key.pem'),output=join(f.root,'release')
  await writeFile(keyFile,f.keys.privateKey.export({type:'pkcs8',format:'pem'}))
  await writeFile(join(f.root,'config-patch.json'),JSON.stringify({features:{visionFallback:true}}))
  await writeFile(planFile,JSON.stringify({channel:'development',revision:1,requires,configuration:{revision:1,path:'config-patch.json'},skills:{revision:1,path:'resources/product/skills',entries:[{name:'example',requires}]}}))
  const manifest=await createContentUpdate({config:f.configPath,planFile,keyFile,output})
  const envelope=JSON.parse(await readFile(join(output,'development/latest.json'),'utf8'))
  assert.equal(verifiedManifest(envelope,f.source,'development').bundle.sha256,manifest.bundle.sha256)
  const filename=new URL(manifest.bundle.url).pathname.split('/').at(-1)
  f.responses.set(f.source.baseURL+'/development/latest.json',JSON.stringify(envelope));f.responses.set(manifest.bundle.url,await readFile(join(output,'bundles',filename)))
  const manager=await f.open();await manager.check();assert.equal((await manager.download()).state,'ready')
  const offline=await new ContentUpdates({...f.options,dataRoot:join(f.root,'offline-data')}).init()
  assert.equal((await offline.importOffline(await readFile(join(output,'content-1-offline.json')))).state,'ready')
  assert.equal((await offline.prepare()).configurationRevision,1)
  await offline.ready()
  await writeFile(keyFile,generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}))
  await assert.rejects(createContentUpdate({config:f.configPath,planFile,keyFile,output:join(f.root,'bad')}),/签名/)
})

test('offline clients catch every component from the latest snapshot and unchanged revisions stay active',async t=>{
  const f=await fixture(t,{skills:true}),snapshot=(configuration,skills)=>({schemaVersion:1,configuration:{features:{maxConcurrentRequests:configuration}},skills:skill('skill revision '+skills)})
  let manager=await f.open()
  f.release(1,{configuration:1,skills:1},snapshot(1,1));await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  f.release(2,{configuration:2,skills:1},snapshot(2,1))
  // The device misses release 2, then sees a later Skills-only change.
  f.release(3,{configuration:2,skills:2},snapshot(2,2));await manager.check();await manager.download()
  manager=await f.open();let prepared=await manager.prepare();await manager.ready()
  assert.equal(prepared.configurationRevision,2);assert.equal(prepared.skillsRevision,2)
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,2)
  const oldSkillRoot=prepared.skillRoot
  f.release(4,{configuration:3,skills:2},snapshot(3,2));await manager.check();await manager.download()
  manager=await f.open();prepared=await manager.prepare();await manager.ready()
  assert.equal(prepared.configurationRevision,3);assert.equal(prepared.skillsRevision,2)
  assert.equal(prepared.skillRoot,oldSkillRoot)
  // Reopening must not drop newer configuration because another component is bundled.
  f.base.contentUpdates.bundled={configuration:1,skills:2};await writeFile(f.configPath,JSON.stringify(f.base))
  manager=await f.open();prepared=await manager.prepare()
  assert.equal(prepared.configurationRevision,3);assert.equal(prepared.skillRoot,undefined)
  f.release(5,{configuration:4},{schemaVersion:1,configuration:{features:{maxConcurrentRequests:4}}})
  assert.equal((await manager.check()).state,'error')
  assert.match(manager.snapshot().message,/所有组件/)
})

test('a newer unpinned revision replaces an active revision pinned to an older runtime',async t=>{
  // Issue #9: revision 1 pinned the old DSH; after a runtime upgrade revision 2 was offered on every launch but failed to install.
  const f=await fixture(t)
  f.release(1)
  let manager=await f.open();await manager.prepare();await manager.check()
  assert.equal((await manager.download()).state,'ready')
  manager=await f.open();await manager.prepare();await manager.ready()
  assert.match(manager.state.active.configuration,/^1-/)
  f.options.identity.dshVersion='0.2.0-rc.2'
  const unpinned={minClient:version,capabilities:requires.capabilities}
  f.release(2,{configuration:2},{schemaVersion:1,configuration:{features:{visionFallback:true}}},{requires:unpinned})
  manager=await f.open();await manager.prepare()
  assert.equal((await manager.check()).state,'available')
  const downloaded=await manager.download()
  assert.equal(downloaded.state,'ready',downloaded.message)
  const restarted=await f.open(),prepared=await restarted.prepare()
  assert.equal(prepared.configurationRevision,2)
  await restarted.ready()
  assert.match(restarted.state.active.configuration,/^2-/)
  assert.equal((await (await f.open()).check()).state,'current')
})

test('signed configuration sets and moves the organization relay for remote access',async t=>{
  const f=await fixture(t)
  const organizations=[{id:'university'}]
  const offer=(revision,relay)=>f.release(revision,{configuration:revision},{schemaVersion:1,configuration:{organizations,remoteAccess:{relay,oidcProfileId:'university'}}})
  offer(1,'https://remote.example.test')
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  assert.deepEqual(loadUserConfig(f.configPath).remoteAccess,{relay:'https://remote.example.test/',oidcProfileId:'university'})
  offer(2,'https://relay.example.test')
  await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  assert.equal(loadUserConfig(f.configPath).remoteAccess.relay,'https://relay.example.test/')
})

test('a first-run Host failure retains explicit retry and records the first cause',async t=>{
  const f=await fixture(t)
  f.release(1)
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare()
  assert.equal(await manager.rollback(new Error('Host exited: plugin failed')),true)
  assert.equal(manager.state.rejected.length,1)
  const later=await f.open();await later.prepare()
  assert.equal((await later.check({repair:true})).state,'error')
  assert.match(later.snapshot().message,/最近失败原因：Host exited: plugin failed/)
  assert.equal((await later.check({repair:true,retryFailed:true})).state,'available')
  await later.download()
  const retried=await f.open()
  assert.equal((await retried.prepare()).configurationRevision,1)
  await retried.rollback(new Error('Synthetic second failure'))
  assert.match((await retried.check()).message,/最近失败原因：Synthetic second failure/)
  assert.equal(retried.state.rejection.reason,'Host exited: plugin failed')
})

test('a rejected update reports the original Host failure on later checks',async t=>{
  const f=await fixture(t)
  f.release(1)
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare();await manager.ready()
  f.release(2);await manager.check();await manager.download()
  const trial=await f.open();await trial.prepare()
  assert.equal(await trial.rollback(new Error('Host exited: plugin failed')),true)
  const later=await f.open();await later.prepare()
  const status=await later.check({repair:true})
  assert.equal(status.state,'error')
  assert.match(status.message,/未通过启动检查.*最近失败原因：Host exited: plugin failed/)
  assert.equal((await later.check({repair:true,retryFailed:true})).state,'available')
})

test('network failures name their cause instead of "fetch failed"',async()=>{
  const { networkErrorMessage }=await import('../content-updates.mjs')
  const failed=code=>new TypeError('fetch failed',{cause:Object.assign(new Error(code),{code})})
  assert.match(networkErrorMessage(failed('ENOTFOUND')),/DNS.*（ENOTFOUND）/)
  assert.match(networkErrorMessage(failed('UNABLE_TO_VERIFY_LEAF_SIGNATURE')),/证书/)
  assert.match(networkErrorMessage(failed('ECONNRESET')),/拒绝或中断/)
  assert.match(networkErrorMessage(Object.assign(new Error('timeout'),{name:'TimeoutError'})),/超时.*（TIMEOUT）/)
  assert.match(networkErrorMessage(new TypeError('fetch failed')),/^暂时无法连接配置服务/)
  assert.equal(networkErrorMessage(new Error('内容签名无效')),'内容签名无效')
})

test('persisted rejection reasons redact credentials and remain bounded',async t=>{
  const f=await fixture(t)
  f.release(1)
  let manager=await f.open();await manager.check();await manager.download()
  manager=await f.open();await manager.prepare()
  await manager.rollback(new Error('Authorization: Bearer test-token '+ 'x'.repeat(4000)))
  const later=await f.open();await later.prepare()
  assert.doesNotMatch(later.state.rejection.reason,/test-token/)
  assert.ok(later.state.rejection.reason.length<=2000)
  assert.match(later.state.rejection.reason,/REDACTED/)
})

// Only change the opt-in flag. Preserve the exact effective configuration
// generated by the preceding successful trial.
async function componentSwitch(t,disabled,channel='development') {
  const f=await fixture(t,{skills:true})
  f.options.policy=channel
  const offer=(r,c,s)=>f.release(r,{configuration:c,skills:s},
    {schemaVersion:1,configuration:{features:{maxConcurrentRequests:c+2}},skills:skill('skill '+s)},{channel:f.options.policy})
  const boot=async(commit=true)=>{
    const m=await f.open(), prepared=await m.prepare()
    if(commit)await m.ready()
    return {m,prepared}
  }
  const toggle=async(on,edit)=>{
    const value=(await readConfiguration(f.configPath)).value
    value.contentUpdates[disabled]=on
    if(edit)value.features.maxConcurrentRequests=edit
    await writeFile(f.configPath,JSON.stringify(value))
  }
  const initial=offer(1,1,1)
  await (await f.open()).importOffline(offlineBytes(initial))
  const before=await boot()
  assert.equal(before.prepared.skillsRevision,1)
  await toggle(false)
  const {m}=await boot()
  return {f,offer,boot,toggle,m,initial}
}

for(const [off,c,s] of [['skills',1,1],['skills',1,2],['skills',2,1],['skills',2,2],['configuration',2,1],['configuration',2,2]]) {
  test(`disabled ${off}: fetch only enabled changes and resume after opt-in (config ${c}, Skills ${s})`,async t=>{
    const {f,offer,boot,toggle,m}=await componentSwitch(t,off)
    if(c!==1||s!==1)offer(2,c,s)
    const needed=(off==='skills'?c:s)>1
    assert.equal((await m.check()).state,needed?'available':'current')
    assert.equal((await m.download()).state,needed?'ready':'current')
    assert.equal(f.requests.length,needed?2:1)
    const waiting=await boot()
    assert.equal(waiting.m.snapshot()[off+'Revision'],0)
    assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,off==='configuration'?3:c+2)
    assert.equal((await boot()).m.state.trial,null)
    await toggle(true)
    f.requests.length=0
    let reopened=await boot()
    if(!needed&&(c>1||s>1)) {
      assert.equal((await reopened.m.check()).state,'available')
      assert.equal((await reopened.m.download()).state,'ready')
      reopened=await boot()
    } else assert.deepEqual(f.requests,[])
    assert.equal(reopened.prepared.skillsRevision,s)
    assert.equal(await readFile(join(reopened.prepared.skillRoot,'example/SKILL.md'),'utf8'),'skill '+s)
    assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,c+2)
    assert.equal(reopened.prepared.configurationRevision,c)
    assert.equal((await boot(false)).m.state.trial,null)
  })
}

for(const [c,s] of [[1,2],[2,1],[2,2]])test(`legacy missing Skills reference resumes the last verified local snapshot (${c},${s})`,async t=>{
  const {f,offer,boot,toggle,m}=await componentSwitch(t,'skills')
  await m.importOffline(offlineBytes(offer(2,c,s)))
  const {m:closed}=await boot()
  const saved=JSON.parse(await readFile(closed.statePath))
  delete saved.deferred
  delete saved.active.skills
  await writeFile(closed.statePath,JSON.stringify(saved))
  await toggle(true)
  f.responses.clear()
  const resumed=await boot(false)
  assert.equal(resumed.m.state.trial,saved.calendarReceipt.key)
  assert.equal(resumed.prepared.skillsRevision,s)
  await resumed.m.ready()
  assert.equal((await boot(false)).m.state.trial,null)
  assert.deepEqual(f.requests,[])
})

for(const failure of ['wrong-channel','old-floor','incompatible','bad-signature','bad-body','changed-content','changed-calendar','local-edit']) {
  test('deferred activation respects '+failure,async t=>{
    const {f,offer,m,boot,toggle}=await componentSwitch(t,'skills')
    const update=offer(2,2,2)
    await m.importOffline(offlineBytes(update))
    const {m:closed}=await boot()
    const path=join(closed.store,closed.state.calendarReceipt.key)
    if(failure==='wrong-channel')f.options.policy='stable'
    if(failure==='incompatible')f.options.identity.dshVersion='0.0.1'
    if(failure==='bad-body')await writeFile(join(path,'bundle.json'),'tampered')
    if(failure==='old-floor')await writeFile(closed.statePath,JSON.stringify({...closed.state,highest:3}))
    if(failure==='bad-signature')await writeFile(join(path,'manifest.json'),JSON.stringify({...update.envelope,signature:Buffer.alloc(64).toString('base64url')}))
    if(failure==='changed-content') {
      const replacement=offer(2,2,3)
      await writeFile(join(path,'manifest.json'),JSON.stringify(replacement.envelope))
      await writeFile(join(path,'bundle.json'),replacement.bytes)
    }
    if(failure==='changed-calendar')await writeFile(closed.statePath,JSON.stringify({...closed.state,calendarReceipt:{...closed.state.calendarReceipt,digest:'f'.repeat(64)}}))
    if(failure==='local-edit')await writeFile(join(f.product,'skills/example/SKILL.md'),'edited')
    await toggle(true)
    const resumed=await boot(false)
    assert.notEqual(resumed.prepared.skillsRevision,2)
    assert.equal(resumed.m.state.trial,null)
    assert.equal(resumed.m.state.highest,failure==='old-floor'?3:2)
    assert.deepEqual(f.requests,[])
  })
}

test('a rejected deferred trial cannot auto-retry, lower the floor, or replace an accepted digest',async t=>{
  const {f,offer,boot,toggle,m,initial}=await componentSwitch(t,'skills')
  const update=offer(2,2,2)
  await m.importOffline(offlineBytes(update))
  await boot()
  await toggle(true)
  const trial=await boot(false)
  assert.equal(trial.prepared.skillsRevision,2)
  assert.equal(await trial.m.rollback(Error('health check failed')),true)
  const fresh=await f.open()
  await assert.rejects(fresh.importOffline(offlineBytes(update)),/未通过启动检查/)
  assert.equal((await fresh.check({repair:true})).state,'error')
  await assert.rejects(fresh.importOffline(offlineBytes(initial),{retryFailed:true}),/修订号/)
  await assert.rejects(fresh.importOffline(offlineBytes(offer(2,2,3)),{retryFailed:true}),/修订号/)
  const again=await boot(false)
  assert.equal(again.m.state.trial,null)
  assert.equal(again.prepared.skillsRevision,1)
  assert.equal(again.prepared.configurationRevision,2)
  assert.equal(again.m.state.highest,2)
})

test('restoring disabled configuration retains a conflicting local edit',async t=>{
  const {f,offer,m,boot,toggle}=await componentSwitch(t,'configuration')
  await m.importOffline(offlineBytes(offer(2,2,2)))
  await boot()
  await toggle(true,7)
  const resumed=await boot()
  assert.equal(resumed.prepared.configurationRevision,2)
  assert.equal(loadUserConfig(f.configPath).features.maxConcurrentRequests,7)
  assert.ok(resumed.m.snapshot().configurationConflicts.includes('features.maxConcurrentRequests'))
})

test('disabled Skills keep their previous revision floor over multiple configuration updates',async t=>{
  const {f,offer,m,boot,toggle}=await componentSwitch(t,'skills')
  await toggle(true)
  await (await boot()).m.importOffline(offlineBytes(offer(2,1,2)))
  await boot()
  await toggle(false)
  const disabled=await boot()
  await disabled.m.importOffline(offlineBytes(offer(3,2,3)))
  const closed=await boot()
  await assert.rejects(closed.m.importOffline(offlineBytes(offer(4,3,1))),/组件修订号不能倒退/)
  assert.equal(closed.m.state.highest,3)
  await toggle(true)
  assert.equal((await boot()).prepared.skillsRevision,3)
  await toggle(false)
  assert.equal((await boot()).prepared.skillRoot,undefined)
  await toggle(true)
  assert.equal((await boot()).prepared.skillsRevision,3)
  assert.deepEqual(f.requests,[])
})

test('cancelling a pending channel update retains the last committed deferred floor',async t=>{
  const {f,offer,boot,m}=await componentSwitch(t,'skills')
  await m.importOffline(offlineBytes(offer(2,2,4)))
  const {m:closed}=await boot()
  await closed.importOffline(offlineBytes(offer(3,3,5)))
  f.options.policy='stable'
  const {m:cancelled}=await boot()
  assert.equal(cancelled.state.pending,null)
  assert.equal(cancelled.state.highest,3)
  await assert.rejects(cancelled.importOffline(offlineBytes(offer(4,4,2))),/组件修订号不能倒退/)
  assert.equal((await cancelled.importOffline(offlineBytes(offer(4,4,4)))).state,'ready')
})

test('legacy receipts cannot resurrect a cancelled update to the other component',async t=>{
  const {f,offer,m,boot,toggle}=await componentSwitch(t,'skills')
  await m.importOffline(offlineBytes(offer(2,2,2)))
  f.options.policy='stable'
  const {m:cancelled}=await boot()
  const saved=JSON.parse(await readFile(cancelled.statePath))
  delete saved.deferred
  delete saved.active.skills
  await writeFile(cancelled.statePath,JSON.stringify(saved))
  f.options.policy='development'
  await toggle(true)
  const restored=await boot(false)
  assert.equal(restored.m.state.trial,null)
  assert.equal(restored.prepared.configurationRevision,1)
  assert.equal(restored.prepared.skillRoot,undefined)
})

for(const off of ['skills','configuration']) {
  for(const [channel,legacy] of [['stable',false],['development',false],['stable',true],['development',true]])test(`re-enabling ${off} requires a matching signed ${channel} snapshot after switching channels (legacy: ${legacy})`,async t=>{
    const previous=channel==='stable'?'development':'stable'
    const {f,offer,boot,toggle,m}=await componentSwitch(t,off,previous)
    const update=offer(2,2,2)
    await m.importOffline(offlineBytes(update))
    const closed=await boot()
    if(legacy) {
      const saved=JSON.parse(await readFile(closed.m.statePath))
      delete saved.deferred
      delete saved.active[off]
      await writeFile(closed.m.statePath,JSON.stringify(saved))
    }
    await closed.m.selectPolicy(channel)
    f.options.policy=channel
    await toggle(true)
    const reopened=await boot(false)
    assert.equal(reopened.m.state.trial,null)
    assert.equal(reopened.prepared[off+'Revision'],legacy&&off==='skills'?undefined:1)
    assert.equal((await reopened.m.check()).state,'error') // no current-channel signature yet
    const mismatch=f.release(2,{configuration:2,skills:3},JSON.parse(update.bytes),{channel})
    assert.notEqual((await reopened.m.check()).state,'available')
    await assert.rejects(reopened.m.importOffline(offlineBytes(mismatch)),/修订号|不能替换/)
    offer(2,2,2)
    assert.equal((await reopened.m.check()).state,'available')
    assert.equal((await reopened.m.download()).state,'ready')
    const root=reopened.prepared.skillRoot??join(f.product,'skills')
    const expected=off==='configuration'?'skill 2':legacy?'builtin skill':'skill 1'
    assert.equal(await readFile(join(root,'example/SKILL.md'),'utf8'),expected)
    const resumed=await boot(false)
    assert.equal(resumed.m.state.trial,closed.m.state.calendarReceipt.key)
    assert.equal(resumed.prepared[off+'Revision'],2)
    await resumed.m.ready()
    assert.equal((await boot(false)).m.state.trial,null)
  })

  test(`a newer snapshot cannot lower the signed deferred ${off} revision`,async t=>{
    const {offer,boot,m,toggle}=await componentSwitch(t,off)
    await m.importOffline(offlineBytes(offer(2,4,4)))
    const closed=await boot()
    const lower=off==='skills'?offer(3,5,3):offer(3,3,5)
    await assert.rejects(closed.m.importOffline(offlineBytes(lower)),/组件修订号不能倒退/)
    assert.equal(closed.m.state.highest,2)
    await toggle(true)
    assert.equal((await boot()).prepared[off+'Revision'],4)
  })
}

for(const method of ['online','offline','transient'])test(`${method} retry of deferred configuration keeps active Skills readable`,async t=>{
  const {offer,boot,m,toggle}=await componentSwitch(t,'configuration')
  const update=offer(2,2,2)
  await m.importOffline(offlineBytes(update))
  await boot()
  await toggle(true)
  const trial=await boot(false)
  const transient=method==='transient'
  const error=transient?Object.assign(Error('busy'),{code:'EBUSY'}):Error('health check failed')
  assert.equal(await trial.m.rollback(error),!transient)
  const {m:active,prepared}=await boot()
  assert.equal(prepared.configurationRevision,1)
  assert.equal(prepared.skillsRevision,2)
  const skillPath=join(prepared.skillRoot,'example/SKILL.md')
  assert.equal(await readFile(skillPath,'utf8'),'skill 2')
  if(!transient)assert.equal((await active.check()).state,'error')
  if(method!=='offline'){
    assert.equal((await active.check({retryFailed:!transient})).state,'available')
    assert.equal((await active.download()).state,'ready')
  } else await active.importOffline(offlineBytes(update),{retryFailed:true})
  assert.equal(await readFile(skillPath,'utf8'),'skill 2')
  assert.equal((await boot()).prepared.configurationRevision,2)
})

test('content feed selection preserves legacy sources and rejects ambiguous split roots', async t => {
  const { source } = await fixture(t, { skills: true })
  const single = contentUpdateSource(source)
  assert.deepEqual(single, { ...source, bundled: {} })
  for (const skillsBaseURL of [
    null, [source.baseURL + '-skills'], '', 'http://skills.example.test', 'https://user@skills.example.test',
    'https://skills.example.test/?channel=stable', 'https://skills.example.test/#', source.baseURL,
    'https://UPDATES.example.test:443/tmp/../content/', 'https://updates.example.test/', source.baseURL + '/skills',
    'https://updates.example.test/%63ontent/skills', source.baseURL + '%2Fskills',
  ]) assert.throws(() => contentUpdateSource({ ...source, skillsBaseURL }))
  assert.throws(() => contentUpdateSource({ ...source, baseURL: source.baseURL + '/config', skillsBaseURL: source.baseURL }), /子路径/)
  const bundled = { configuration: 3, skills: 7 }
  for (const url of [source.baseURL + '-skills', 'https://skills.example.test/content']) {
    const split = contentUpdateSource({ ...source, skillsBaseURL: url + '/', bundled })
    assert.equal(split.skillsBaseURL, url)
    assert.deepEqual(contentFeed(split, 'configuration'), { ...source, bundled, component: 'configuration', skills: false })
    assert.deepEqual(contentFeed(split, 'skills'), { ...source, bundled, component: 'skills', baseURL: url, configuration: false })
  }
})

test('split feeds bind signed components to distinct roots', async t => {
  const f = await fixture(t, { skills: true, skillsBaseURL: 'https://updates.example.test/skills' })
  const split = loadUserConfig(f.configPath).contentUpdates
  const configuration = { features: { visionFallback: true } }
  const combined = { schemaVersion: 1, configuration, skills: skill() }
  for (const name of ['configuration', 'skills']) {
    const source = contentFeed(split, name)
    const other = contentFeed(split, name === 'skills' ? 'configuration' : 'skills')
    const issue = (components, root = source.baseURL, bundle = combined) => {
      const bytes = Buffer.from(JSON.stringify(bundle))
      return f.release(1, components, bundle, { bundle: { url: root + '/bundles/1.json', bytes: bytes.length, sha256: digest(bytes) } })
    }
    const mixed = issue({ configuration: 1, skills: 1 })
    assert.throws(() => verifiedManifest(mixed.envelope, source), /对应组件/)
    assert.throws(() => verifiedManifest(mixed.envelope, split), /对应组件/)
    const wrongURL = issue({ [name]: 1 }, other.baseURL)
    assert.throws(() => verifiedManifest(wrongURL.envelope, source), /更新源内/)
    assert.throws(() => verifiedManifest(wrongURL.envelope, other), /对应组件/)
    const hidden = issue({ [name]: 1 })
    const manifest = verifiedManifest(hidden.envelope, source)
    assert.throws(() => validateBundle(hidden.bytes, manifest, f.environment), /与清单不一致/)
    const escaped = issue({ [name]: 1 }, source.baseURL + '/%2e%2e%2fother')
    assert.throws(() => verifiedManifest(escaped.envelope, source), /歧义路径/)
  }
})

test('split content signing creates independent online and offline releases and refuses mixed plans', async t => {
  const f = await fixture(t, { skills: true, skillsBaseURL: 'https://skills.example.test/content/' })
  const split = loadUserConfig(f.configPath).contentUpdates
  const keyFile = join(f.root, 'key.pem'), planFile = join(f.root, 'plan.json')
  const plan = { channel: 'development', revision: 1, requires }
  const parts = { configuration: { revision: 12, path: 'config.json' },
    skills: { revision: 1, path: 'resources/product/skills', entries: [{ name: 'example', requires }] } }
  const publish = async (name, components) => {
    await writeFile(planFile, JSON.stringify({ ...plan, ...components }))
    return createContentUpdate({ config: f.configPath, keyFile, planFile, output: join(f.root, name) })
  }
  // Invalid combinations fail before opening a signing key or creating output.
  await assert.rejects(publish('mixed', parts), /分别签发/)
  await assert.rejects(publish('mixed', {}), /分别签发/)
  assert.ok(!(await readdir(f.root)).includes('mixed'))
  await writeFile(keyFile, f.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  await writeFile(join(f.root, 'config.json'), JSON.stringify({ features: { visionFallback: true } }))
  for (const [name, part] of Object.entries(parts)) {
    const manifest = await publish(name, { [name]: part })
    const source = contentFeed(split, name), output = join(f.root, name)
    assert.deepEqual(manifest.components, { [name]: part.revision })
    const filename = 'content-1-' + manifest.bundle.sha256 + '.json'
    assert.equal(manifest.bundle.url, source.baseURL + '/bundles/' + filename)
    const envelope = JSON.parse(await readFile(join(output, 'development/latest.json')))
    assert.deepEqual(verifiedManifest(envelope, source, 'development'), manifest)
    if (name === 'configuration') assert.deepEqual(verifiedManifest(envelope, split), manifest)
    else assert.throws(() => verifiedManifest(envelope, split), /对应组件/)
    const offline = JSON.parse(await readFile(join(output, 'content-1-offline.json')))
    assert.deepEqual(offline.manifest, envelope)
    const bytes = await readFile(join(output, 'bundles', filename))
    assert.deepEqual(Buffer.from(offline.bundle, 'base64'), bytes)
    assert.ok(validateBundle(bytes, manifest, f.environment)[name])
  }
})

async function activeSplit(t) {
  const skillsBaseURL='https://skills.example.test/active'
  const f=await fixture(t,{skills:true,skillsBaseURL})
  const offer=(revision,body)=>{
    const bundle={schemaVersion:1,skills:skill(body)}
    const bytes=Buffer.from(JSON.stringify(bundle))
    const item=f.release(revision,{skills:revision},bundle,{bundle:{
      url:skillsBaseURL+'/bundles/'+revision+'.json',bytes:bytes.length,sha256:digest(bytes)}})
    f.responses.set(skillsBaseURL+'/development/latest.json',JSON.stringify(item.envelope))
    return offlineBytes(item)
  }
  const manager=await f.open()
  await manager.importOffline(offer(7,'original'))
  await manager.importOffline(offlineBytes(f.release(16)))
  await manager.prepare()
  await manager.ready()
  return {...f,offer,feed:manager.skillsFeed}
}

test('an unreadable Skills revision journal cannot reset the floor or block configuration',async t=>{
  const f=await activeSplit(t)
  const old=f.offer(1,'old')
  f.release(17)
  const invalid='{partial'
  await writeFile(f.feed.statePath,invalid)
  const manager=await f.open()
  await manager.prepare()
  await manager.ready()
  assert.equal(manager.snapshot().components.skills.state,'error')
  await assert.rejects(manager.importOffline(old,{retryFailed:true}))
  await manager.selectPolicy('stable')
  assert.equal(manager.snapshot().components.skills.state,'error')
  await manager.selectPolicy('development')
  f.requests.length=0
  assert.equal((await manager.check()).state,'available')
  assert.equal(f.requests.length,1)
  assert.equal(await readFile(f.feed.statePath,'utf8'),invalid)
  await manager.download()
  assert.equal((await (await f.open()).prepare()).configurationRevision,17)
})

test('manual recovery of a damaged Skills cache requires the exact signed identity',async t=>{
  const f=await activeSplit(t)
  await writeFile(join(f.feed.store,f.feed.state.active.skills,'bundle.json'),'corrupt')
  const manager=await f.open()
  assert.equal((await manager.prepare()).skillRoot,undefined)
  await assert.rejects(manager.importOffline(f.offer(7,'changed'),{retryFailed:true}),/修订号/)
  f.offer(7,'original')
  f.release(16)
  assert.equal((await manager.check({retryFailed:true})).components.skills.state,'available')
  assert.equal((await manager.download()).state,'ready')
  const next=await f.open()
  const result=await next.prepare()
  assert.equal(result.configurationRevision,16)
  assert.equal(await readFile(join(result.skillRoot,'example/SKILL.md'),'utf8'),'original')
  await next.ready()
})

for(const configuration of [true,false])test('split feeds keep the '+(configuration?'active':'deferred')+' signed joint configuration floor only',async t=>{
  const f=await fixture(t,{skills:true,configuration})
  const joint={schemaVersion:1,configuration:{features:{visionFallback:true}},skills:skill()}
  const manager=await f.open()
  await manager.importOffline(offlineBytes(f.release(2,{configuration:2,skills:2},joint)))
  assert.equal((await manager.prepare()).skillsRevision,2)
  await manager.ready()
  const current=(await readConfiguration(f.configPath)).value
  current.contentUpdates.configuration=true
  current.contentUpdates.skillsBaseURL='https://skills.example.test/new'
  await writeFile(f.configPath,JSON.stringify(current))
  const split=await f.open()
  const result=await split.prepare()
  assert.equal(result.configurationRevision,configuration?2:undefined)
  assert.equal(result.skillRoot,undefined)
  assert.equal(split.skillsFeed.state.highest,0)
  await assert.rejects(split.importOffline(offlineBytes(f.release(3,{configuration:3,skills:3},joint))),/对应组件/)
  await assert.rejects(split.importOffline(offlineBytes(f.release(3,{configuration:1}))),/不能倒退/)
  await split.importOffline(offlineBytes(f.release(3)))
  assert.equal((await split.prepare()).configurationRevision,3)
  await split.ready()
})
