import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountToolRuntime, pinTestRuntime, workspaceSession } from '../scripts/tool-fixture.mjs'

pinTestRuntime(test)
const load = name => import(name)
const [{ Context }, fs, sessions] = await Promise.all([
  load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-fs-local'), load('@deepseek-ai/dsh-session'),
])
const { apply: officeTools } = await import('../packages/artifact-services/lib/office-tools.js')
const { installMediaTools } = await import('../packages/artifact-services/lib/media-tools.js')
const { installTranscriptionTools } = await import('../packages/artifact-services/lib/transcription-tools.js')
const { installImageTools } = await import('../packages/artifact-services/lib/image-tools.js')
const { SpeechService } = await import('../packages/artifact-services/lib/speech.js')
const { TranscriptionService } = await import('../packages/artifact-services/lib/transcription.js')
const { ImageService } = await import('../packages/artifact-services/lib/images.js')
const { executeGovernedTool } = await import('../packages/artifact-services/lib/tool-execution.js')
const { exportWithOfficeTools, usesOfficeTools } = await import('../lib/office-tools.js')

async function harness(t, { mode = 'workspace-write', outcome = 'rejected', policy = true } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'artifact-permissions-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'workspace')
  await mkdir(root)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolRuntime(ctx, load)
  await ctx.plugin(fs.default, { cwd: directory })
  let approvals = 0
  const requests = []
  ctx.provide('permissionPresets', { current: () => policy ? 'custom' : mode })
  const state = { mode, workspaceRoot: root }
  if (policy) ctx.provide('sandboxPolicy', { resolve: ({ session }) => {
    assert.equal(session.header.cwd, root)
    return { ...state }
  } })
  ctx.provide('approval', { request: async request => { approvals++; requests.push(request); return outcome } })
  officeTools(ctx)
  const session = workspaceSession(sessions, 'permission-test', root)
  const agent = { session }
  let call = 0
  const execute = (name, args, extra = {}) => executeGovernedTool(ctx, {
    agent, signal: new AbortController().signal, callId: 'permissions-' + (++call),
    name, arguments: args, ...extra,
  })
  return { ctx, directory, root, state, agent, execute, requests, approvals: () => approvals }
}

const create = output_path => ({
  action: 'create', output_path, spec: { blocks: [{ type: 'paragraph', text: 'Permission regression' }] },
})

test('an Agent restriction must not fall back to ungoverned Studio export', async t => {
  const h = await harness(t)
  const { createScope } = await load('@deepseek-ai/dsh-scope')
  let scope
  const agent = { ...h.agent, id: 'studio-denied', get ctx() { return scope.ctx } }
  await h.ctx.plugin(Object.assign(inner => { scope = createScope(inner, agent) }, { inject: ['tools'] }))
  scope.ctx.tools.restrict({ deny: ['office_document'] })
  assert.ok(h.ctx.tools.get('office_document'))
  assert.equal(h.ctx.tools.get('office_document', agent), undefined)
  assert.equal(usesOfficeTools(h.ctx, 'docx', { agent }), true)
  assert.equal(usesOfficeTools({}, 'docx', { agent }), false)
  assert.equal(usesOfficeTools(h.ctx, 'docx'), false)
  const artifact = { id: 'denied', kind: 'report', title: 'No export', content: { sections: [] }, citations: [] }
  await assert.rejects(exportWithOfficeTools(h.ctx, artifact, join(h.directory, 'exports'), 'docx',
    { execution: { agent, signal: new AbortController().signal } }), /权限/)
  assert.deepEqual(await readdir(h.root), [])
  assert.equal(h.approvals(), 0)
})

test('Studio exports actual Office files through the governed nested-call path', async t => {
  const h = await harness(t)
  const execution = { agent: h.agent, callId: 'studio-root', token: Symbol('studio-call') }
  for (const [kind, format, content] of [
    ['report', 'docx', { sections: [{ heading: 'Synthetic', body: 'Office export regression' }] }],
    ['table', 'xlsx', { columns: ['Value'], rows: [{ cells: ['literal =1+1'] }] }],
    ['slides', 'pptx', { slides: [{ heading: 'Synthetic', bullets: ['Office export regression'] }] }],
  ]) {
    const artifact = { id: kind, kind, title: 'Compatibility fixture', content, citations: [] }
    const result = await exportWithOfficeTools(h.ctx, artifact, join(h.directory, 'exports'), format,
      { execution, signal: new AbortController().signal })
    assert.equal(result.provider, 'office-tools')
    assert.ok((await readFile(result.path)).length > 100)
  }
  assert.equal(h.approvals(), 0)
})

test('Office creates, edits and reads actual workspace files without repeated approval', async t => {
  const h = await harness(t)
  for (const [name, args] of [
    ['office_document', create('one.docx')],
    ['office_document', { action: 'edit', input_path: 'one.docx', output_path: 'two.docx',
      spec: { operations: [{ op: 'replace_text', find: 'regression', replace: 'verified' }] } }],
    ['office_document', { action: 'inspect', input_path: 'two.docx' }],
    ['office_spreadsheet', { action: 'create', output_path: 'sheet.xlsx',
      spec: { sheets: [{ name: 'Data', rows: [['Value'], [1]] }] } }],
    ['office_presentation', { action: 'create', output_path: 'deck.pptx',
      spec: { slides: [{ layout: 'summary', title: 'Test', bullets: ['Permission'] }] } }],
    ['office_pdf', { action: 'create', output_path: 'page.pdf',
      spec: { blocks: [{ type: 'paragraph', text: 'Test' }] } }],
    ['office_pdf', { action: 'extract', input_path: 'page.pdf', output_path: 'extract.pdf', pages: '1' }],
    ['office_pdf', { action: 'merge', input_paths_json: '["page.pdf","extract.pdf"]', output_path: 'merged.pdf' }],
  ]) {
    const result = await h.execute(name, args)
    assert.equal(result.isError, false, JSON.stringify(result))
  }
  assert.equal(h.approvals(), 0)
  assert.equal((await h.execute('office_document', create('one.docx'))).isError, true, 'never overwrite')
})

test('read-only approval is one call, rejection is final, and later hooks still apply', async t => {
  const rejected = await harness(t, { mode: 'read-only' })
  assert.equal((await rejected.execute('office_document', create('denied.docx'))).isError, true)
  assert.equal(rejected.approvals(), 1)
  assert.equal(rejected.requests[0].reason, 'Create or modify a document artifact in the current workspace')
  assert.deepEqual(rejected.requests[0].displayReason, {
    en: rejected.requests[0].reason,
    zh: '允许在当前工作区创建或修改 Word 文档',
  }, 'the official tool runtime forwards localized copy to the approval service')
  assert.deepEqual(await readdir(rejected.root), [])
  const once = await harness(t, { mode: 'read-only', outcome: 'allowed-once' })
  for (const path of ['one.docx', 'two.docx'])
    assert.equal((await once.execute('office_document', create(path))).isError, false)
  assert.equal(once.approvals(), 2)
  assert.equal(once.state.mode, 'read-only')
  assert.equal((await once.execute('office_document', { action: 'inspect', input_path: 'one.docx' })).isError, false)
  assert.equal(once.approvals(), 2, 'reads do not prompt')
  const governed = await harness(t)
  governed.ctx.on('tools/pre-execute', () => ({ kind: 'deny', reason: 'another host guard' }))
  assert.equal((await governed.execute('office_document', create('guarded.docx'))).isError, true)
  assert.deepEqual(await readdir(governed.root), [])
})

test('standing grants retain workspace fences, agent requirement and cancellation', async t => {
  const h = await harness(t)
  const outside = join(h.directory, 'outside')
  await mkdir(outside)
  await symlink(outside, join(h.root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of ['../outside/escape.docx', join(outside, 'absolute.docx'), 'link/escape.docx'])
    assert.equal((await h.execute('office_document', create(path))).isError, true, path)
  assert.deepEqual(await readdir(outside), [])
  assert.equal((await h.execute('office_document', create('agentless.docx'), { agent: undefined })).isError, true)
  const controller = new AbortController()
  controller.abort()
  assert.equal((await h.execute('office_document', create('cancelled.docx'), { signal: controller.signal })).isError, true)
  h.state.workspaceRoot = outside
  assert.equal((await h.execute('office_document', create('wrong-root.docx'))).isError, true)
  assert.equal(h.approvals(), 0)
})

test('old hosts retain canonical workspace grants; unknown presets ask', async t => {
  const h = await harness(t, { policy: false })
  assert.equal((await h.execute('office_document', create('legacy.docx'))).isError, false)
  assert.equal(h.approvals(), 0)
  const unknown = await harness(t, { policy: false, mode: 'custom' })
  assert.equal((await unknown.execute('office_document', create('unknown.docx'))).isError, true)
  assert.equal(unknown.approvals(), 1)
})

test('image approval and dispatch stay in the same local checkout', async t => {
  const h = await harness(t, { outcome: 'allowed-once' })
  const child = join(h.root, '.agents', 'worktrees', 'audit')
  await mkdir(child, { recursive: true })
  let cwd = child, host
  const writes = []
  h.ctx.provide('workingDirectory', { get: session => { assert.equal(session, h.agent.session); return cwd }, host: () => host })
  installImageTools(h.ctx, { images: { generate: async ({ projectPath }) => {
    writes.push(projectPath)
    await writeFile(join(projectPath, 'approved.png'), 'fixture')
    return { relativePath: 'approved.png', mime: 'image/png' }
  } } })
  const call = () => h.execute('image_generate', { prompt: 'fixture' })
  h.state.workspaceRoot = child
  const generated = await call()
  assert.equal(generated.isError, false)
  assert.equal(generated.value.relativePath, 'approved.png')
  assert.equal(h.ctx.tools.get('image_generate').output.presentationMeta({}, generated.value).relativePath,
    '.agents/worktrees/audit/approved.png')
  assert.deepEqual(writes, [child])
  assert.deepEqual(await readdir(h.root), ['.agents'])
  cwd = h.root
  assert.equal((await call()).isError, true)
  h.state.mode = 'read-only'
  cwd = child
  assert.equal((await call()).isError, false)
  assert.ok(h.requests[0].displayReason.zh.includes(child))
  h.state.mode = 'workspace-write'
  h.state.workspaceRoot = h.root
  const dispose = h.ctx.on('tools/pre-execute', (exec, next) => { cwd = h.root; return next() })
  assert.equal((await call()).isError, true)
  dispose()
  assert.equal((await call()).isError, false)
  host = { id: 'remote', cwd }
  assert.equal((await call()).isError, true)
  assert.deepEqual(writes, [child, child, h.root])
})

test('configured media reuse the write grant without querying providers; editable code still asks', async t => {
  const h = await harness(t), speech = new SpeechService(), transcription = new TranscriptionService()
  const noProviderCall = () => { throw new Error('permission checks must not call providers') }
  for (const [id, local] of [['local', true], ['remote', false]]) {
    speech.register({ id, local, voices: noProviderCall, synthesize: noProviderCall })
    transcription.register({ id, local, available: noProviderCall, transcribe: noProviderCall })
  }
  const hooks = []
  const ctx = { on: (_, fn) => hooks.push(fn), tools: { register() {} },
    get: name => h.ctx.get(name), permissionPresets: h.ctx.permissionPresets, fs: h.ctx.fs }
  installMediaTools(ctx, { speech })
  installTranscriptionTools(ctx, { transcription })
  installImageTools(ctx, { images: {} })
  const decision = async (name, args) => {
    const exec = { name, arguments: args, agent: h.agent }
    const run = i => i === hooks.length ? { kind: 'allow' } : hooks[i](exec, () => run(i + 1))
    const result = await run(0)
    if (result.kind === 'ask') {
      assert.match(result.displayReason.zh, /^允许/)
      assert.match(result.displayReason.en, /current workspace|workspace audio/)
      if (name === 'image_edit') {
        assert.match(result.displayReason.en, /^Edit an image/)
        assert.match(result.displayReason.zh, /编辑图片/)
      } else assert.equal(result.displayReason.en, result.reason)
    }
    return result.kind
  }
  for (const name of ['speech_synthesize', 'speech_transcribe', 'image_generate', 'image_edit']) {
    assert.equal(await decision(name, { provider: 'local' }), 'allow')
    assert.equal(await decision(name, { provider: 'remote' }), 'allow')
  }
  assert.equal(await decision('media_render', { spec: { kind: 'audio', options: { provider: 'local' } } }), 'allow')
  assert.equal(await decision('media_render', { spec: { kind: 'audio', options: { provider: 'remote' } } }), 'allow')
  assert.equal(await decision('media_render', { spec: { kind: 'video', options: { narration: false } } }), 'allow')
  assert.equal(await decision('video_project', { action: 'init' }), 'allow')
  assert.equal(await decision('video_project', { action: 'render' }), 'ask')
  h.state.mode = 'read-only'
  for (const name of ['speech_synthesize', 'speech_transcribe', 'image_generate', 'image_edit', 'media_render'])
    assert.equal(await decision(name, { provider: 'remote' }), 'ask')
  h.state.mode = 'danger-full-access'
  assert.equal(await decision('speech_synthesize', { provider: 'remote' }), 'allow')
})

function silentWav() {
  const wav = Buffer.alloc(44 + 1600)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(1600, 40)
  return wav
}

test('narration subcalls stay in the checkout approved for the entire render', async t => {
  const h = await harness(t)
  const first = join(h.root, 'first'), second = join(h.root, 'second')
  await Promise.all([mkdir(first), mkdir(second)])
  let cwd = first
  h.ctx.provide('workingDirectory', { get: () => cwd })
  const writes = []
  const speech = { async synthesize({ directory, projectPath }) {
    writes.push(projectPath)
    const path = join(directory, 'speech.wav')
    await writeFile(path, silentWav())
    return { path }
  } }
  // An extension can request a governed speech tool call per segment.
  const media = { speech: provider => ({ async synthesize({ text, execution }) {
    const result = await h.execute('speech_synthesize', { text, provider }, { parent: execution.token })
    if (result.isError) throw new Error(result.error.message)
    if (cwd === second) throw new Error('unexpected synthesis in the second directory')
    cwd = second
    return JSON.parse(result.value.reportJSON)
  } }) }
  installMediaTools(h.ctx, { speech, media, mediaReadiness: async () => ({ available: true }) })
  const spec = { kind: 'audio', segments: [{ text: 'first' }, { text: 'second' }] }
  const result = await h.execute('media_render', { spec })
  assert.deepEqual(writes, [first])
  assert.deepEqual(await readdir(second), [])
  assert.equal(result.isError, true)
  assert.match(result.error.message, /Workspace changed/)
})

test('local and remote image/speech tools execute under workspace access while refusals stop providers', async t => {
  const h = await harness(t)
  const speech = new SpeechService(), transcription = new TranscriptionService(), images = new ImageService()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==', 'base64')
  const wav = silentWav()
  await writeFile(join(h.root, 'input.wav'), wav)
  await writeFile(join(h.root, 'input.png'), png)
  const calls = []
  let available = true
  for (const [id, local] of [['local', true], ['remote', false]]) {
    const record = (kind, request) => {
      assert.equal(request.execution.agent, h.agent)
      assert.equal(request.sessionId, h.agent.session.id)
      calls.push(kind + ':' + id)
    }
    // Synthetic adapters write real files without using paid or private services.
    images.register({ id, local, available: () => available, async generate(request) {
      record('image', request)
      const path = join(request.projectPath, id + '.png')
      await writeFile(path, png)
      return { path }
    }, async edit(request) {
      record('edit',request)
      const path=join(request.projectPath,id+'-edited.png')
      await writeFile(path,png)
      return {path}
    } })
    speech.register({ id, local, voices: async () => available ? [{ id: 'voice', title: 'Test' }] : [],
      async synthesize(request) {
        record('speech', request)
        const path = join(request.directory, request.name + '.wav')
        await writeFile(path, wav)
        return { path }
      } })
    transcription.register({ id, local, available: () => available, async transcribe(request) {
      record('transcription', request)
      return { text: 'Synthetic transcript' }
    } })
  }
  installImageTools(h.ctx, { images })
  installMediaTools(h.ctx, { speech })
  installTranscriptionTools(h.ctx, { transcription })
  const requests = provider => [
    ['image_generate', { provider, prompt: 'Synthetic image' }],
    ['image_edit', {provider,prompt:'Edit synthetic image',images:['input.png']}],
    ['speech_synthesize', { provider, text: 'Synthetic speech' }],
    ['speech_transcribe', { provider, input_path: 'input.wav' }],
  ]
  for (const provider of ['local', 'remote'])
    for (const [name, args] of requests(provider)) {
      const result = await h.execute(name, args)
      assert.equal(result.isError, false, JSON.stringify(result))
    }
  assert.equal(h.approvals(), 0)
  assert.equal(calls.length, 8)

  h.state.mode = 'read-only'
  for (const [name, args] of requests('remote'))
    assert.equal((await h.execute(name, args)).isError, true)
  assert.equal(h.approvals(), 4)
  assert.equal(calls.length, 8, 'rejected approval must not reach providers')

  h.state.mode = 'workspace-write'
  for (const [name, args] of requests('remote'))
    assert.equal((await h.execute(name, args, { signal: AbortSignal.abort() })).isError, true)
  h.state.workspaceRoot = join(h.directory, 'different-workspace')
  await mkdir(h.state.workspaceRoot)
  for (const [name, args] of requests('remote'))
    assert.equal((await h.execute(name, args)).isError, true)
  h.state.workspaceRoot = h.root
  available = false
  for (const provider of ['remote', 'unconfigured'])
    for (const [name, args] of requests(provider))
      assert.equal((await h.execute(name, args)).isError, true)
  assert.equal(calls.length, 8, 'cancelled, out-of-scope or unavailable calls must not generate')
  assert.equal(h.approvals(), 4)
})
