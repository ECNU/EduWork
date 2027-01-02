import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import { startMacSparkleUpdates, editableMacUpdateConfiguration } from '../src/mac-sparkle-updates.mjs'
import { explicitConfigurationDefaults } from '../../dsh-host/configuration-documentation.mjs'

test('Sparkle stays disabled on Windows or in a candidate without a feed', () => {
  const fail = () => { throw Error('native module must not load') }
  assert.equal(startMacSparkleUpdates({ appPath: '/synthetic', version: '0.3.6', platform: 'win32', enabled: true, loadAddon: fail }), null)
  assert.equal(startMacSparkleUpdates({ appPath: '/synthetic', version: '0.3.6', platform: 'darwin', loadAddon: fail }), null)
})

test('explicit checks and downloads use the native driver without native dialogs', async () => {
  const calls = []
  const bridge = startMacSparkleUpdates({ appPath: '/synthetic.app/Contents/Resources/app', version: '0.3.6', platform: 'darwin', enabled: true, feeds:{stable:'https://updates.example.org/stable.xml'},
    loadAddon: path => { calls.push(path); return { setAutomaticDownload(){},install(){},probe:()=>calls.push('probe'),snapshot:()=>({state:'idle'}), start: () => calls.push('start'), check: () => calls.push('check'), setFeed:()=>{} } } })
  const before = await bridge.action('status')
  assert.equal(before.update.nativeUpdater, true)
  assert.equal(Object.hasOwn(before.update, 'nativeUI'), false)
  assert.equal(before.update.state, 'idle')
  assert.equal((await bridge.action('check-updates')).phase, 'ready')
  assert.deepEqual(calls, [join('/synthetic.app/Contents/Resources/app','native/sparkle.node'), 'start', 'probe'])
  await bridge.action('download-update');assert.equal(calls.at(-1),'check')
  assert.equal(calls.filter(call=>call==='check').length,1)
})

test('missing native framework disables updates without aborting the desktop', async () => {
  const bridge = startMacSparkleUpdates({appPath:'/synthetic.app',version:'0.3.6',platform:'darwin',enabled:true,
    loadAddon:()=>{throw Error('framework missing')}})
  assert.equal((await bridge.action('status')).update.enabled,false)
  assert.match((await bridge.action('status')).message,/framework missing/)
  await assert.rejects(bridge.action('check-updates'),/framework missing/)
})

const feeds={stable:'https://updates.example.org/stable.xml',development:'https://updates.example.org/dev.xml'}
test('Sparkle only marks an install exit after the native handler accepts it', async () => {
  let ready = false, installs = 0
  const bridge = startMacSparkleUpdates({ appPath: '/app', version: '0.5.1', platform: 'darwin', enabled: true, feeds,
    onInstall: () => installs++, loadAddon: () => ({
      start() {}, check() {}, setFeed() {}, probe() {}, snapshot: () => ({ state: 'ready' }), setAutomaticDownload() {},
      install() { if (!ready) throw Error('No installation handler') },
    }) })
  await assert.rejects(bridge.action('install-update'), /No installation handler/)
  assert.equal(installs, 0)
  ready = true
  await bridge.action('install-update')
  assert.equal(installs, 1)
})
test('a single custom Mac appcast retains the other packaged channel through documentation and native startup', async () => {
  for (const channel of ['stable', 'development']) {
    const other = channel === 'stable' ? 'development' : 'stable'
    const updates = { macFeeds: { [channel]: 'https://custom.example.org/appcast.xml' } }
    const defaults = editableMacUpdateConfiguration({ feeds, updates, version: '0.3.6-dev.1' })
    const documented = explicitConfigurationDefaults({ schemaVersion: 1, updates }, { updates: defaults })
    const calls = []
    const service = startMacSparkleUpdates({ appPath: '/app', version: '0.3.6-dev.1', platform: 'darwin', enabled: true,
      feeds: defaults.macFeeds, policy: other, loadAddon: () => ({ setAutomaticDownload(){},install(){},probe() {}, snapshot: () => ({ state: 'idle' }),
        start: url => calls.push(url), check() {}, setFeed: url => calls.push(url) }) })
    assert.equal((await service.action('status')).update.enabled, true)
    assert.deepEqual(calls, [feeds[other]])
    await service.action('use-' + channel + '-updates')
    assert.equal(calls.at(-1), updates.macFeeds[channel])
    assert.deepEqual(documented.updates.macFeeds, defaults.macFeeds)
    assert.deepEqual(editableMacUpdateConfiguration({ feeds, updates: documented.updates, version: '0.3.6-dev.1' }), defaults)
  }
})
test('startup and explicit checks leave native dialogs closed and preserve signed content updates', async()=>{
  const {updateCoordinator}=await import('../src/update-coordinator.mjs')
  const calls=[];let policy='stable',saved
  const software=startMacSparkleUpdates({appPath:'/app',version:'0.3.6',platform:'darwin',enabled:true,feeds,
    onPolicy:async value=>{saved=value},loadAddon:()=>({setAutomaticDownload(){},install(){},probe:()=>calls.push('probe'),snapshot:()=>({state:'idle'}),start:url=>calls.push(url),check:()=>calls.push('check'),setFeed:url=>calls.push(url)})})
  const content={state:{},snapshot:()=>({enabled:true,state:'current',policy}),check:async()=>calls.push('content'),selectPolicy:async value=>{policy=value},close:async()=>{}}
  const coordinator=updateCoordinator({software,content,version:'0.3.6'})
  await coordinator.action('check-updates-background')
  assert.deepEqual(calls,[feeds.stable,'probe','content'])
  await coordinator.action('check-updates')
  assert.deepEqual(calls.slice(-2),['probe','content'])
  const status=await coordinator.action('use-development-updates')
  assert.equal(saved,'development');assert.equal(status.update.policy,'development');assert.equal(status.contentUpdate.policy,'development')
  assert.equal(calls.at(-1),feeds.development)
  await coordinator.close()
})
test('channel persistence failure restores the previous appcast',async()=>{
  const calls=[]
  const bridge=startMacSparkleUpdates({appPath:'/app',version:'0.3.6',platform:'darwin',enabled:true,feeds,
    onPolicy:async()=>{throw Error('disk full')},loadAddon:()=>({setAutomaticDownload(){},install(){},probe:()=>{},snapshot:()=>({state:'idle'}),start:()=>{},check:()=>{},setFeed:url=>calls.push(url)})})
  await assert.rejects(bridge.action('use-development-updates'),/disk full/)
  assert.deepEqual(calls,[feeds.development,feeds.stable]);assert.equal((await bridge.action('status')).update.policy,'stable')
})
test('unsafe or unconfigured channels fail closed before starting native updates',async()=>{
  for(const feeds of [{stable:'http://updates.example.org/a.xml'},{stable:'https://user:password@updates.example.org/a.xml'},{}]){
    let started=false
    const bridge=startMacSparkleUpdates({appPath:'/app',version:'0.3.6',platform:'darwin',enabled:true,feeds,
      loadAddon:()=>({setAutomaticDownload(){},install(){},probe:()=>{},snapshot:()=>({state:'idle'}),start:()=>{started=true},check:()=>{},setFeed:()=>{}})})
    assert.equal((await bridge.action('status')).update.enabled,false);assert.equal(started,false)
  }
})

test('automatic download preference uses Sparkle persistence and never forces an installation', async()=>{
  const calls=[];let automaticDownload=false
  const addon={start(){},setFeed(){},probe(){calls.push('probe')},check(){calls.push('check')},
    snapshot:()=>({state:'idle',automaticDownload}),
    setAutomaticDownload(value){automaticDownload=value;calls.push(value)},install(){calls.push('install')}}
  const bridge=startMacSparkleUpdates({appPath:'/app',version:'1',platform:'darwin',enabled:true,feeds,loadAddon:()=>addon})
  assert.equal((await bridge.action('enable-automatic-download')).update.automaticDownload,true)
  assert.deepEqual(calls,[true,'probe'])
  await bridge.action('download-update');assert.equal(calls.at(-1),'check')
  await bridge.action('disable-automatic-download')
  assert.equal((await bridge.action('status')).update.automaticDownload,false)
  await bridge.action('download-update');assert.equal(calls.at(-1),'check')
  assert.ok(!calls.includes('install'))
  await bridge.action('install-update');assert.equal(calls.at(-1),'install')
  addon.setAutomaticDownload=()=>{throw Error('busy')}
  await assert.rejects(bridge.action('enable-automatic-download'),/busy/)
})


test('appcast notes survive status transport but unsafe links do not', async () => {
  let releaseNotesURL
  const bridge = startMacSparkleUpdates({appPath:'/app',version:'1',platform:'darwin',enabled:true,feeds,
    loadAddon:()=>({start(){},setFeed(){},probe(){},check(){},install(){},setAutomaticDownload(){},
      snapshot:()=>({state:'error',releaseNotesURL,error:'Information-only update'})})})
  for (const url of ['https://example.org/notes', 'http://example.org/notes']) {
    releaseNotesURL=url
    assert.equal((await bridge.action('status')).update.releaseNotesURL,url)
  }
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:secret@example.org', '', undefined]) {
    releaseNotesURL=url
    assert.equal((await bridge.action('status')).update.releaseNotesURL,undefined)
  }
})
