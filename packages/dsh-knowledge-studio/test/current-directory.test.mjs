import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,realpath,readFile,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {installImageTools} from '../packages/artifact-services/lib/image-tools.js'
import {ImageService} from '../packages/artifact-services/lib/images.js'
import {installTranscriptionTools} from '../packages/artifact-services/lib/transcription-tools.js'

test('relative image and audio inputs and outputs follow cwd without expanding project boundaries',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'artifact-cwd-'))),child=join(root,'child'),outside=await realpath(await mkdtemp(join(tmpdir(),'artifact-outside-')))
  await mkdir(child)
  t.after(()=>Promise.all([root,outside].map(path=>rm(path,{recursive:true,force:true}))))
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==','base64')
  for(const dir of [root,child,outside]) {await writeFile(join(dir,'image.png'),png);await writeFile(join(dir,'audio.wav'),Buffer.from('RIFF0000WAVEfmt '))}
  let cwd=child,imageRequest,audioRequest
  const tools=new Map(),session={id:'s',header:{cwd:root}},exec={agent:{session},signal:new AbortController().signal}
  const ctx={tools:{register:tool=>tools.set(tool.name,tool)},on(){},get:name=>name==='workingDirectory'?{get:s=>{assert.equal(s,session);return cwd}}:undefined,
    fs:{resolve:async(path,{cwd})=>resolve(cwd,path),processPath:path=>path}}
  const images=new ImageService()
  images.register({id:'test',generate(){throw new Error('must not generate')},capabilities:{edit:true,editMaxImages:1},async edit(request){
    imageRequest=request
    const path=join(request.projectPath,'edited.png')
    await writeFile(path,png)
    return {path}
  }})
  installImageTools(ctx,{images})
  installTranscriptionTools(ctx,{transcription:{list:async()=>[{id:'test',available:true}],async transcribe(request){audioRequest=request;return {text:'synthetic'}}}})
  const edit=tools.get('image_edit')
  const outcome=await edit.execute({provider:'test',prompt:'edit',images:['image.png']},exec)
  assert.equal(outcome.relativePath,'edited.png')
  assert.equal(JSON.parse(outcome.reportJSON).relativePath,'edited.png')
  const savedCard=JSON.stringify(edit.output.presentationMeta({},outcome))
  assert.equal(imageRequest.images[0],join(child,'image.png'))
  assert.equal(imageRequest.projectPath,child)
  await tools.get('speech_transcribe').execute({provider:'test',input_path:'audio.wav'},exec)
  assert.equal(audioRequest.inputPath,join(child,'audio.wav'))
  assert.ok(audioRequest.directory.startsWith(child))
  await assert.rejects(tools.get('image_edit').execute({provider:'test',prompt:'edit',images:[join(root,'image.png')]},exec),/outside workspace/)
  cwd=root
  const original=await edit.execute({provider:'test',prompt:'edit',images:['image.png']},exec)
  assert.equal(imageRequest.projectPath,root)
  assert.equal(edit.output.presentationMeta({},original).relativePath,'edited.png')
  await writeFile(join(root,'edited.png'),'different file')
  const restored=JSON.parse(savedCard)
  assert.equal(restored.relativePath,'child/edited.png')
  assert.deepEqual(await readFile(join(session.header.cwd,restored.relativePath)),png)
  assert.deepEqual(await readFile(join(child,'edited.png')),png)
  cwd=outside
  await assert.rejects(tools.get('image_edit').execute({provider:'test',prompt:'edit',images:['image.png']},exec),/outside workspace/)
  await assert.rejects(tools.get('speech_transcribe').execute({provider:'test',input_path:'audio.wav'},exec),/outside workspace/)
  assert.deepEqual(await readFile(join(outside,'image.png')),png)
})
