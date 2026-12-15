import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeStudioService } from '../lib/index.js'
import { ArtifactEngine, ArtifactStore } from '../lib/artifacts.js'
import * as studio from '../lib/index.js'
import { installKnowledgeStudioTools } from '../lib/tools.js'
import { DEFAULT_SETTINGS, mergeDefaultSettings, validateSettings } from '../lib/settings.js'
import { TYPERT } from '../lib/typert.host.js'

test('only creation is registered and the release has no workspace database API or native dependency', async () => {
  const registered = []
  installKnowledgeStudioTools({ tools: { register: tool => registered.push(tool) } }, {})
  assert.deepEqual(registered.map(tool => tool.name), ['knowledge_studio_create_artifact'])
  for (const method of ['prepare', 'wiki', 'readWikiPage', 'clear', 'readEvidence', 'startIndex', 'cancelIndex']) {
    assert.equal(TYPERT.invocations.some(item => item.method === method), false)
    assert.equal(typeof KnowledgeStudioService.prototype[method], 'undefined')
  }
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(Object.hasOwn(manifest.exports, './store'), false)
  assert.doesNotMatch(JSON.stringify(manifest), /@ladybugdb\//)
  for (const name of ['KnowledgeIndexManager', 'WorkspaceKnowledgeStore']) assert.equal(Object.hasOwn(studio, name), false)
})

test('legacy workflow configuration is inert while supported settings remain valid', () => {
  const settings = mergeDefaultSettings({ wikiConcurrency: 3, wiki: true, profile: 'code', indexedRetrievalTools: true, dataRoot: 'old' })
  assert.deepEqual(settings, DEFAULT_SETTINGS)
  validateSettings(settings)
  // Loading old values must not rewrite the user's settings file or restore code.
  validateSettings({ ...settings, wikiConcurrency: 0, indexedRetrievalTools: true, dataRoot: 'old' })
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'wikiConcurrency'), false)
})

test('reopening an older artifact preserves its snapshot and leaves retired user data alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-历史-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = { id: 'ws', title: '历史课程', path: join(root, 'workspace') }
  const directory = join(root, 'workspaces', workspace.id)
  await mkdir(directory, { recursive: true })
  const sentinels = ['task.json', 'consent.json', 'index.lbug']
  for (const file of sentinels) await writeFile(join(directory, file), 'preserve ' + file)
  const artifactPath = join(root, 'artifacts.json')
  const store = new ArtifactStore(artifactPath)
  const original = await store.create(workspace, 'mindmap', {})
  const citation = { evidenceId: 'old_evidence', path: '教材.pdf', excerpt: '历史摘录', pageStart: 3, fresh: true }
  await store.update(original.id, { status: 'completed', title: '旧导图', content: { title: '旧导图' },
    sourceMode: 'index', citations: [citation] })
  const before = await readFile(artifactPath)
  for (const current of [workspace, undefined]) {
    const engine = new ArtifactEngine({ workspaceRegistry: { get: () => current } }, { artifactPath },
      { verify: () => assert.fail('must not reopen indexed evidence') })
    try {
      const reopened = await engine.read(original.id)
      assert.equal(reopened.content.title, '旧导图')
      assert.deepEqual(reopened.citations, [{ ...citation, fresh: false }])
    } finally { await engine.close() }
  }
  assert.deepEqual(await readFile(artifactPath), before)
  const quiz = await store.create(workspace, 'quiz', {})
  await store.update(quiz.id, { status: 'completed', sourceMode: 'index', citations: [citation],
    content: { questions: [{ id: 'q1' }] }, interaction: { answers: {}, revealed: {} } })
  const engine = new ArtifactEngine({ workspaceRegistry: { get: () => workspace } }, { artifactPath })
  try {
    const answered = await engine.interaction(quiz.id, 'answer', 'q1', 0)
    const revealed = await engine.interaction(quiz.id, 'reveal', 'q1', true)
    const renamed = await engine.manage(quiz.id, 'rename', '新标题')
    for (const view of [answered, revealed, renamed]) {
      assert.deepEqual(view.citations, [{ ...citation, fresh: false }])
    }
    assert.equal(renamed.title, '新标题')
    assert.equal(renamed.interaction.revealed.q1, true)
  } finally { await engine.close() }
  for (const file of sentinels) assert.equal(await readFile(join(directory, file), 'utf8'), 'preserve ' + file)
})

test('edits cannot restore a stale file check or parse the PDF again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-edit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = { id: 'ws', title: '课程', path: root }
  const artifactPath = join(root, 'artifacts.json')
  const store = new ArtifactStore(artifactPath)
  const cards = await store.create(workspace, 'flashcards', {})
  await store.update(cards.id, { status: 'completed', sourceMode: 'files', content: { cards: [{ id: 'card' }] },
    citations: [{ evidenceId: 'file_old', path: '教材.pdf', excerpt: '摘录', fresh: true }] })
  let checks = 0
  const engine = new ArtifactEngine({ workspaceRegistry: { get: () => workspace } }, { artifactPath },
    { verify: async () => { checks++; return false } })
  try {
    assert.equal((await engine.read(cards.id)).citations[0].fresh, false)
    const flipped = await engine.interaction(cards.id, 'flip', 'card', true)
    const renamed = await engine.manage(cards.id, 'rename', '新标题')
    for (const view of [flipped, renamed]) assert.equal(Object.hasOwn(view.citations[0], 'fresh'), false)
    assert.equal(checks, 1)
  } finally { await engine.close() }
})
