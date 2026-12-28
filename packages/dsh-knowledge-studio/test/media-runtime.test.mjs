import test from 'node:test'
import {makeCancelSignal} from '@remotion/renderer'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMediaRuntime,inspectMediaRuntime} from '../packages/artifact-services/lib/runtime.js'
import {renderMedia} from '../packages/artifact-services/lib/media.js'
import {prepareComposition,renderFrame,renderReviewFrames} from '../packages/artifact-services/lib/remotion.js'
import {mediaParameters} from '../lib/capabilities.js'

test('capability discovery does not download a browser and silent video is an explicit selection',async()=>{
  const missing=await inspectMediaRuntime({environment:{}})
  assert.equal(missing.available,false)
  assert.match(missing.reason,/^本机媒体/)
  const invalid=await inspectMediaRuntime({environment:{DSH_MEDIA_NODE_ENV:'relative'}})
  assert.equal(invalid.available,false)
  assert.doesNotMatch(invalid.reason,/relative/)
  const silent=mediaParameters('video',{speech:[],music:[]}).find(parameter=>parameter.id==='narration')
  assert.equal(silent.default,'off')
  assert.deepEqual(silent.options.map(option=>option.value),['off'])
  const voiced=mediaParameters('video',{speech:[{id:'local',available:true,voices:[{id:'voice',title:'Voice'}]}],music:[]}).find(parameter=>parameter.id==='narration')
  assert.equal(voiced.default,'on')
  assert.deepEqual(voiced.options.map(option=>option.value),['on','off'])
})

test('managed media uses the supplied browser and rejects incomplete or mixed runtime versions',async t=>{
  const root=await mkdtemp(join(tmpdir(),'artifact-runtime-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const browser=join(root,'chrome.exe')
  await writeFile(browser,'fixture')
  await writeFile(join(root,'package.json'),'{}')
  for(const name of ['remotion','@remotion/bundler','@remotion/renderer','@remotion/media','@remotion/captions','mediabunny','react','react-dom']) {
    const directory=join(root,'node_modules',name)
    await mkdir(directory,{recursive:true})
    await writeFile(join(directory,'package.json'),JSON.stringify({name,version:name==='mediabunny'?'1.55.5':name.startsWith('react')?'18.3.1':'4.0.520'}))
  }
  const environment={DSH_MEDIA_NODE_ENV:root,DSH_MEDIA_BROWSER:browser}
  const runtime=await createMediaRuntime({environment})
  assert.equal(runtime.browserExecutable,await realpath(browser))
  assert.equal(runtime.nodeEnv,await realpath(root))
  await assert.rejects(createMediaRuntime({environment:{DSH_MEDIA_NODE_ENV:root}}),/requires absolute/)
  await writeFile(join(root,'node_modules','remotion','package.json'),'{"version":"4.0.499"}')
  await assert.rejects(createMediaRuntime({environment}),/version mismatch/)
  await assert.rejects(createMediaRuntime({environment,signal:AbortSignal.abort()}),{name:'AbortError'})
})

test('Studio reuses a task browser without caching its bundle beside the installed template',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'artifact-media-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const bundles=[]
  const events=[]
  const browser={close:async()=>events.push('close')}
  const renderer={
    openBrowser:async(type,options)=>{
      assert.equal(type,'chrome')
      assert.equal(options.forceDeviceScaleFactor,1)
      assert.equal(options.browserExecutable,runtime.browserExecutable)
      events.push('open')
      return browser
    },
    selectComposition:async({puppeteerInstance})=>{events.push(puppeteerInstance);return {}},
    makeCancelSignal,
    renderMedia:async({puppeteerInstance})=>events.push(puppeteerInstance)
  }
  const runtime={browserExecutable:join(directory,'browser'),managedRequire:name=>name==='@remotion/bundler'?{bundle:async options=>{bundles.push(options);return 'serve-url'}}:renderer}
  const request={id:'cache',kind:'video',title:'Synthetic',segments:[{heading:'Synthetic',bullets:['Synthetic'],narration:''}],options:{narration:'off',subtitles:'off'}}
  await renderMedia(request,directory,undefined,()=>{},undefined,{runtime})
  await prepareComposition({entryPoint:join(directory,'src/index.ts'),id:'EcnuVideo',runtime})
  assert.deepEqual(events,['open',browser,browser,'close',undefined])
  assert.deepEqual(bundles.map(options=>options.enableCaching),[false,true])
})

test('failed selection and cancelled still release only their own browser', async () => {
  const closed = []
  const cleanup = []
  const controller = new AbortController()
  const renderer = {
    openBrowser: async () => ({
      pages: async () => [{close: async () => { cleanup.push('page') }}],
      async close() { closed.push(this); cleanup.push('browser') },
    }),
    selectComposition: async ({id}) => {
      if (id === 'missing') throw new Error('Unknown composition')
      return {id}
    },
    makeCancelSignal,
    renderStill: ({cancelSignal, puppeteerInstance}) => new Promise((_, reject) => {
      assert.equal(puppeteerInstance, active)
      cancelSignal(() => reject(new Error('Cancelled still')))
      controller.abort()
    }),
  }
  const runtime = {managedRequire: name => name === '@remotion/bundler' ? {bundle: async () => 'url'} : renderer}
  let active
  await assert.rejects(prepareComposition({runtime, id: 'active'}, async prepared => {
    active = prepared.puppeteerInstance
    await assert.rejects(prepareComposition({runtime, id: 'missing'}, () => assert.fail()), /Unknown composition/)
    assert.equal(closed.length, 1)
    assert.notEqual(closed[0], prepared.puppeteerInstance)
    assert.ok(active)
    await renderFrame(prepared, {frame: 0, signal: controller.signal})
  }), /Cancelled still/)
  assert.equal(closed.length, 2)
  assert.equal(closed[1], active)
  assert.deepEqual(cleanup, ['page', 'browser', 'page', 'browser'])
})

for (const [stage, cleanup] of [['selection', 'pages'], ['selection', 'close'], ['render', 'both'], ['success', 'close']]) {
  test(`browser cleanup preserves the first error (export: ${stage}, cleanup: ${cleanup})`, async () => {
    const original = new Error(stage === 'selection' ? 'Unknown composition' : 'Render failed')
    const closeError = new Error('Close failed')
    let closes = 0
    const browser = {
      async pages() {
        if (cleanup !== 'close') throw new Error('Pages failed')
        return []
      },
      async close() {
        closes++
        if (cleanup !== 'pages') throw closeError
      },
    }
    const renderer = {
      openBrowser: async () => browser,
      async selectComposition() { if (stage === 'selection') throw original },
    }
    const runtime = {managedRequire: name => name === '@remotion/bundler' ? {bundle: async () => 'url'} : renderer}
    const expected = stage === 'success' ? closeError : original
    await assert.rejects(prepareComposition({runtime}, async () => {
      if (stage === 'render') throw original
    }), error => error === expected)
    assert.equal(closes, 1)
  })
}

test('review frames share one render and route out-of-order results by frame number', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-'))
  t.after(() => rm(dir, {recursive: true, force: true}))
  const outputs = [15, 59, 119, 15].map((frame, i) => ({frame, output: join(dir, i + '.png')}))
  const progress = []
  const browser = {}
  const renderer = {
    makeCancelSignal,
    async renderFrames({frames, puppeteerInstance, onStart, onFrameBuffer, onFrameUpdate}) {
      assert.equal(puppeteerInstance, browser)
      assert.deepEqual(frames, [15, 59, 119])
      onStart()
      for (const [i, frame] of [59, 119, 15].entries()) {
        await onFrameBuffer(Buffer.from([frame]), frame)
        onFrameUpdate(i + 1)
      }
    },
  }
  await renderReviewFrames({renderer, puppeteerInstance: browser}, {
    outputs, onProgress: percent => progress.push(percent),
  })
  assert.deepEqual(progress, [0, 33, 67, 100])
  for (const {frame, output} of outputs) assert.deepEqual(await readFile(output), Buffer.from([frame]))
})
