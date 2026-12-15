import { parsePdfDocument } from '../lib/parser.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { selectMindmapEvidence, mindmapLimit, mindmapSummary } from '../lib/mindmap-evidence.js'
import { createEvidenceBundle } from '../lib/evidence-labels.js'
import { createHash } from 'node:crypto'
import { ArtifactEngine, ArtifactStore } from '../lib/artifacts.js'
import { WorkspaceKnowledgeStore } from '../lib/store.js'
import { installKnowledgeStudioTools } from '../lib/tools.js'
import { studioInstructions } from '../lib/studio-instructions.js'

const page = n => ({
  path:'course/text.pdf', locator:'page', heading:'Page '+n, pageStart:n, pageEnd:n,
  lineStart:1, lineEnd:1, revisionHash:'rev', excerptHash:'hash', evidenceId:'ref'+n,
  content:'教材段落'.repeat(275), score:n <= 30 ? 100 - n : 0,
})

test('mindmaps balance focus with coverage, including numbered concepts across PDF page breaks', () => {
  const all = Array.from({length:360}, (_,i) => page(i+1))
  all[179].content = '第一章 概念比较 1.甲'
  all[180].content = '2.乙 3.丙'
  all[181].content = '教材正文'.repeat(205)+'4.丁 5.戊的解释'
  for (const detail of ['auto','detailed']) {
    const limit = mindmapLimit(detail)
    const selected = selectMindmapEvidence([...all].reverse(), limit)
    const bundle = createEvidenceBundle(selected, {mindmap:true})
    assert.equal(bundle.evidence.length,limit)
    assert.ok(bundle.text.length <= 56000)
    assert.match(bundle.text,/5.戊的解释/)
    assert.match(bundle.evidence.find(row=>row.pageStart===182).excerpt,/5.戊的解释/)
    assert.ok(bundle.evidence.some(item=>item.pageStart===1))
    assert.ok(bundle.evidence.some(item=>item.pageStart>350))
    assert.ok(bundle.evidence.some(item=>item.pageStart===181))
    assert.equal(all[181].content.length, 820 + '4.丁 5.戊的解释'.length)
  }
  assert.ok(mindmapLimit('overview') < mindmapLimit('auto'))
  assert.match(studioInstructions('mindmap',{detail:'detailed'}),/3～4层/)
  const tools = []
  installKnowledgeStudioTools({tools:{register:tool=>tools.push(tool)}},{},{})
  assert.deepEqual(tools.find(t=>t.name==='knowledge_studio_create_artifact').parameters.properties.detail.enum,['auto','overview','detailed'])
})

test('indexed maps use a bounded scoped scan for missing topics, without sibling prefix leakage', async t => {
  const dir=await mkdtemp(join(tmpdir(),'studio-map-index-'))
  const store = new WorkspaceKnowledgeStore(join(dir,'index.lbug'))
  t.after(async()=>{await store.close(); await rm(dir,{recursive:true,force:true})})
  await store.syncDocuments({id:'scope',title:'fixture',rootPath:dir},[
    {path:'course/a.md',version:'a',text:'# Chapter One\nFocalword'},
    {path:'course/b.md',version:'b',text:'# Chapter Two\nGeneral material'},
    {path:'course-other/c.md',version:'c',text:'Focalword Focalword'},
  ])
  const rows=await store.search('Focalword',{mindmap:true,pathPrefix:'course',limit:72})
  assert.deepEqual(rows.map(r=>r.path),['course/a.md','course/b.md'])
  assert.equal((await store.readEvidence(rows[1].evidenceId)).path,'course/b.md')
  assert.equal((await store.search('missing',{mindmap:true,pathPrefix:'course/a.md'})).length,1)
  assert.equal((await store.search('missing',{mindmap:true,pathPrefix:'gone'})).length,0)
  assert.equal((await store.search('missing',{mindmap:true})).length,3)
  assert.equal((await store.search('∫∞×=',{mindmap:true,pathPrefix:'course'})).length,2)
  assert.equal((await store.search('missing')).length,0)
})

test('generated maps cannot claim success on titles or invented citations, and keep a recoverable draft', async t => {
  const dir=await mkdtemp(join(tmpdir(),'studio-map-quality-'))
  const workspace={id:'synthetic',title:'Test'}, ref=page(12)
  let node, available=true
  const ctx={workspaceRegistry:{get:()=>workspace},agents:{get:()=>null},
    agentDefaultModel:{currentSelection:()=>({provider:'fixture',model:'fixture'})},
    llm:{stream:async function*(request){
      const prompt=request.messages[0].content[0].text
      assert.match(prompt,/3～4层/)
      assert.match(prompt,/知识点/)
      assert.doesNotMatch(prompt,/引用为可选/)
      yield {type:'text-delta',index:0,text:JSON.stringify({nodes:[{id:'root',label:'主题',body:'概述',evidenceIds:['S1']},node]})}
      yield {type:'finish',reason:{kind:'stop'}}
    }}}
  const manager={status:async()=>({indexed:true}),searchDetailed:async(_w,_query,opts)=>{
    assert.equal(opts.mindmap,true)
    assert.equal(opts.limit,mindmapLimit('detailed'))
    return {results:[ref]}
  },readEvidence:async()=>available?ref:null}
  const engine=new ArtifactEngine(ctx,manager,{artifactPath:join(dir,'artifacts.json')})
  t.after(async()=>{await engine.close();await rm(dir,{recursive:true,force:true})})
  async function generate(fields) {
    node={id:'x',parentId:'root',label:'概念',...fields}
    return engine.wait((await engine.start(workspace,'mindmap',{detail:'detailed'},'fixture')).id)
  }
  for(const fields of [{},{body:'概念',evidenceIds:['S1']},{body:'定义',evidenceIds:['S9']}]) {
    const result=await generate(fields)
    assert.equal(result.status,'failed')
    assert.match(result.message,/简述/)
    assert.ok(result.draft.text)
  }
  const valid={body:'概念的定义',evidenceIds:['S1','S9']}
  const result=await generate(valid)
  assert.equal(result.status,'completed',result.message)
  assert.deepEqual(result.content.nodes[1].evidenceIds,['ref12'])
  assert.equal(result.citations[0].pageStart,12)
  assert.equal(result.citations[0].excerpt,ref.content)
  assert.match(result.message,/1 个有简述和来源/)
  assert.match(mindmapSummary([...result.content.nodes,{id:'y',parentId:'root',label:'另一节',body:'',evidenceIds:[]}]),/1 个缺少/)
  available=false
  assert.equal((await generate(valid)).status,'failed')
})

test('reading many page citations verifies each file revision only once per read', async t => {
  const dir=await mkdtemp(join(tmpdir(),'studio-map-verify-')), workspace={id:'w',title:'Test',path:dir}
  const artifactPath=join(dir,'artifacts.json')
  const store=new ArtifactStore(artifactPath)
  const a=await store.create(workspace,'mindmap',{})
  const text='text', revisionHash=createHash('sha256').update(text).digest('hex')
  const citations=Array.from({length:84},(_,i)=>({evidenceId:'file_'+i,path:'lesson.md',revisionHash}))
  citations.push({evidenceId:'file_old',path:'lesson.md',revisionHash:'previous'})
  await store.update(a.id,{status:'completed',citations})
  let reads=0
  const fs={resolve:async path=>path,contains:()=>true,stat:async()=>({type:'file',size:4}),
    readText:async()=>{reads++;return text}}
  const engine=new ArtifactEngine({workspaceRegistry:{get:()=>workspace},fs},{},{artifactPath})
  t.after(async()=>{await engine.close();await rm(dir,{recursive:true,force:true})})
  const current=await engine.read(a.id)
  assert.ok(current.citations[0].fresh)
  assert.equal(current.citations.at(-1).fresh,false)
  assert.equal(reads,2)
  await engine.read(a.id)
  assert.equal(reads,4)
})

test('building the index cannot replace a concept with a later page merely repeating its keyword', async t => {
  const dir=await mkdtemp(join(tmpdir(),'studio-map-parity-'))
  const store=new WorkspaceKnowledgeStore(join(dir,'index.lbug'))
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true})})
  const path='lesson.pdf', pages=Array.from({length:12},(_,i)=>'focus '.repeat(i%4===3 ? 12 : 1)+'text '+i)
  const parsed=parsePdfDocument({path,pages})
  await store.syncDocuments({id:'parity',title:'fixture',rootPath:dir},[{path,version:'v1',parsed}])
  const rows=await store.search('focus',{mindmap:true,pathPrefix:path,limit:4})
  const direct=parsed.sections.flatMap(s=>s.chunks.map(row=>({
    ...row,path,heading:s.title,evidenceId:'file_'+row.pageStart,score:1,
  })))
  const expected=selectMindmapEvidence(direct,4).map(r=>r.pageStart)
  assert.deepEqual(rows.map(row=>row.pageStart),expected)
  assert.ok(rows.every(row=>row.score===1))
  assert.equal((await store.search('focus',{limit:1}))[0].pageStart%4,0)
})
