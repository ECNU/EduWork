import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ArtifactEngine, ArtifactStore, normalizeParameters, validateFlashcards, validateQuiz } from '../lib/artifacts.js'

const evidence = [
  { evidenceId: 'e1', path: 'README.md', heading: '目标', content: '工作区资料从原文件读取。', locator: 'line', lineStart: 1, lineEnd: 3 },
  { evidenceId: 'e2', path: 'docs/design.md', heading: '交互', content: '测验保存作答状态。', locator: 'line', lineStart: 8, lineEnd: 10 },
]

test('saved artifacts never fall back to a different main directory on 0.4', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-saved-source-'))
  const artifactPath = join(root, 'artifacts.json')
  const owner = { id: 'project', title: 'Project', defaultEnvironmentId: 'env' }
  const [a, b] = ['A', 'B'].map(path => ({ kind: 'dir', path: join(root, path) }))
  let resources = [a, b]
  const registry = { get: () => owner, environments: {
    get: id => ({ id, resources }), mainDirectory: () => resources[0].path,
  } }
  const store = new ArtifactStore(artifactPath)
  const legacy = await store.create(owner, 'report', { pathPrefix: 'notes.md' })
  const saved = { status: 'completed', content: { title: 'A' },
    citations: [{ path: 'notes.md', excerpt: 'from A', fresh: true }] }
  await store.update(legacy.id, saved)
  const calls = []
  const engine = new ArtifactEngine({ workspaceRegistry: registry }, { artifactPath }, {
    read: async (_, workspace) => { calls.push(workspace.path); return [] },
    verify: async (_, workspace) => { calls.push(workspace.path); return true },
  })
  t.after(async () => { await engine.close(); await rm(root, { recursive: true, force: true }) })
  const pinned = await engine.start(owner, 'report', {}, 'session')
  await engine.wait(pinned.id)
  assert.deepEqual(calls.splice(0), [a.path])
  const original = await readFile(artifactPath)
  for (const dirs of [[b, a], [b]]) {
    resources = dirs
    const view = await engine.read(legacy.id)
    assert.deepEqual(view.content, saved.content)
    assert.deepEqual(view.citations, [{ ...saved.citations[0], fresh: false }])
    assert.equal(view.sourceRoot, undefined)
    assert.match(view.sourceWarning, /资料目录/)
    await assert.rejects(engine.manage(legacy.id, 'retry'), /资料目录/)
    const prompt = await engine.askPrompt(legacy.id)
    assert.match(prompt, /"title":"A"/)
    assert.match(prompt, /from A/)
    assert.doesNotMatch(prompt, /当前工作区|knowledge_studio_create_artifact/)
  }
  await assert.rejects(engine.manage(pinned.id, 'retry'), /资料目录/)
  assert.deepEqual(calls, [])
  assert.deepEqual(await readFile(artifactPath), original)
  assert.match((await engine.manage(legacy.id, 'rename', 'Renamed')).sourceWarning, /资料目录/)
  resources = [b, a]
  const retry = await engine.manage(pinned.id, 'retry')
  await engine.wait(retry.id)
  assert.deepEqual(calls, [a.path])
})

test('questions about unbound learning materials use only the selected item and its saved excerpts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-saved-question-'))
  const artifactPath = join(root, 'artifacts.json')
  const owner = { id: 'project', title: 'Project', defaultEnvironmentId: 'env' }
  const store = new ArtifactStore(artifactPath)
  const item = { id: 'selected', evidenceIds: ['e1'] }
  const ids = []
  for (const [kind, content] of [
    ['quiz', { questions: [{ ...item, question: 'test question', options: ['yes', 'no'], explanation: 'because' }] }],
    ['flashcards', { cards: [{ ...item, front: 'front', back: 'back' }] }],
    ['mindmap', { nodes: [{ ...item, label: 'topic', body: 'details', parentId: '' }] }],
  ]) {
    const { id } = await store.create(owner, kind, {})
    await store.update(id, { status: 'completed', content, citations: evidence, interaction: { answers: { selected: 1 } } })
    ids.push(id)
  }
  const engine = new ArtifactEngine({ workspaceRegistry: { get: () => owner } }, { artifactPath })
  t.after(async () => { await engine.close(); await rm(root, { recursive: true, force: true }) })
  for (const id of ids) {
    const prompt = await engine.askPrompt(id, 'selected')
    assert.match(prompt, /只根据.*已保存/)
    assert.ok(prompt.includes(evidence[0].content))
    assert.ok(!prompt.includes(evidence[1].content))
    assert.doesNotMatch(prompt, /当前工作区|可核验来源/)
    await assert.rejects(engine.askPrompt(id, 'invalid'), /Unknown artifact item|找不到所选导图节点/)
  }
  assert.match(await engine.askPrompt(ids[0], 'selected'), /我的选择：B/)
})

test('an empty explicit source scope explains how to repair the same artifact before model generation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'studio-empty-scope-'))
  let calls=0
  const engine=new ArtifactEngine({workspaceRegistry:{get:()=>null},llm:{stream:async function*(){calls++;throw new Error('must not generate')}}},{artifactPath:join(root,'artifacts.json')},{read:async()=>[]})
  try {
    const created=await engine.start({id:'source-scope',title:'Scope'},'report',{pathPrefix:'studio'},'scope-session')
    const result=await engine.wait(created.id)
    assert.equal(result.status,'failed')
    assert.match(result.message,/输入资料范围 "studio"/)
    assert.match(result.message,/不是 Studio 输出位置/)
    assert.match(result.message,/同一 artifactId/)
    assert.doesNotMatch(result.message,/索引/)
    assert.equal(calls,0)
  } finally {await engine.close();await rm(root,{recursive:true,force:true})}
})

test('concurrent first reads do not overwrite newly created artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-artifact-load-'))
  const path = join(root, 'artifacts.json')
  const store = new ArtifactStore(path)
  const workspace = { id: 'race', title: 'Race' }
  const created = store.create(workspace, 'quiz', { count: 5 })
  await Promise.all([created, ...Array.from({ length: 20 }, () => store.list(workspace.id))])
  const result = await created
  assert.equal((await store.list(workspace.id)).length, 1)
  assert.equal((await new ArtifactStore(path).read(result.id)).id, result.id)
})

test('interactive artifact validators reject invented citations', () => {
  const quiz = validateQuiz(JSON.stringify({ title: '测试', questions: [
    { question: '索引在哪里完成？', options: ['本机', '远端'], correctIndex: 0, explanation: '资料明确说明。', evidenceIds: ['e1'] },
    { question: '什么状态会保存？', options: ['作答', '窗口'], correctIndex: 0, explanation: '保存作答。', evidenceIds: ['e2'] },
    { question: '哪项正确？', options: ['本地索引', '远程向量'], correctIndex: 0, explanation: '本地索引。', evidenceIds: ['e1', 'invented'] },
  ] }), evidence, 3)
  assert.equal(quiz.questions.length, 3)
  assert.deepEqual(quiz.questions[2].evidenceIds, ['e1'])

  const cards = validateFlashcards(JSON.stringify({ cards: [
    { front: '索引位置？', back: '本机。', evidenceIds: ['e1'] },
    { front: '保存什么？', back: '作答状态。', evidenceIds: ['e2'] },
    { front: '证据？', back: '真实引用。', evidenceIds: ['e1'] },
    { front: '边界？', back: '工作区。', evidenceIds: ['e2'] },
  ] }), evidence, 4)
  assert.equal(cards.cards.length, 4)
})

test('artifact store persists quiz progress and restores it after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-studio-artifact-'))
  const path = join(root, 'artifacts.json')
  try {
    const store = new ArtifactStore(path)
    const created = await store.create({ id: 'workspace-1', title: '演示' }, 'quiz', normalizeParameters('quiz', { count: 5, difficulty: 'hard' }))
    await store.update(created.id, {
      status: 'completed', phase: 'done', content: { title: '测验', questions: [{ id: 'q1', question: '问题', options: ['A', 'B'], correctIndex: 1, explanation: '解释', evidenceIds: ['e1'] }] },
      citations: evidence.slice(0, 1), interaction: { current: 0, answers: {}, revealed: {} },
    })
    await store.interaction(created.id, 'answer', 'q1', 1)
    await store.interaction(created.id, 'reveal', 'q1', true)
    const reopened = new ArtifactStore(path)
    const artifact = await reopened.read(created.id)
    assert.equal(artifact.interaction.answers.q1, 1)
    assert.equal(artifact.interaction.revealed.q1, true)
    assert.equal((await reopened.list('workspace-1'))[0].content, undefined)
    assert.doesNotReject(() => readFile(path, 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('artifact engine generates a grounded quiz through the current DSH model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-knowledge-studio-engine-'))
  const workspace = { id: 'workspace-engine', title: '演示项目' }
  const generated = JSON.stringify({ title: '本地知识测验', questions: [
    { question: '问题一？', options: ['本机', '远端'], correctIndex: 0, explanation: '解释一', evidenceIds: ['S1'] },
    { question: '问题二？', options: ['保存', '丢弃'], correctIndex: 0, explanation: '解释二', evidenceIds: ['S2'] },
    { question: '问题三？', options: ['工作区', '笔记本'], correctIndex: 0, explanation: '解释三', evidenceIds: ['S1'] },
    { question: '问题四？', options: ['作答状态', '窗口'], correctIndex: 0, explanation: '解释四', evidenceIds: ['S2'] },
    { question: '问题五？', options: ['真实引用', '编造引用'], correctIndex: 0, explanation: '解释五', evidenceIds: ['S1'] },
  ] })
  const byId = new Map(evidence.map(item => [item.evidenceId, { ...item, chunkId: `chunk-${item.evidenceId}`, excerptHash: `excerpt-${item.evidenceId}`, revisionHash: `revision-${item.evidenceId}` }]))
  const sources = {
    read: async () => [...byId.values()],
    verify: async (_fs, _workspace, citation) => byId.get(citation.evidenceId)?.revisionHash === citation.revisionHash,
  }
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    agents: { get: () => null },
    workspaceRegistry: { get: id => id === workspace.id ? workspace : null },
    llm: { stream: async function* () { yield { type: 'text-delta', index: 0, text: generated }; yield { type: 'finish', reason: { kind: 'stop' } } } },
  }
  try {
    const engine = new ArtifactEngine(ctx, { artifactPath: join(root, 'artifacts.json') }, sources)
    const started = await engine.start(workspace, 'quiz', { count: 5 }, 'session-1')
    const artifact = await engine.wait(started.id)
    assert.equal(artifact.status, 'completed')
    assert.equal(artifact.content.questions.length, 5)
    assert.equal(artifact.citations.every(item => item.fresh), true)
    await engine.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
