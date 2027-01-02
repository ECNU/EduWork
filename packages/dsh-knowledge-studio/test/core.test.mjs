import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, lstat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { parseDocument } from '../lib/parser.js'
import { installKnowledgeStudioSkill } from '../lib/skill.js'
import { tokenize } from '../lib/tokenizer.js'
import { parsePdfBytes } from '../lib/pdf.js'
import { basicEvidence, verifyBasicCitation } from '../lib/basic-evidence.js'
import { ArtifactEngine } from '../lib/artifacts.js'
import { installKnowledgeStudioTools } from '../lib/tools.js'
import { studioWorkspace } from '../lib/workspace.js'

test('tokenizer handles Chinese characters, bigrams, and code identifiers deterministically', () => {
  assert.deepEqual(tokenize('注意力 Transformer_V2'), ['注', '意', '力', '注意', '意力', 'transformer_v2', 'transformer', 'v2'])
})

test('bundled Skill registers through the official DSH skill seam', () => {
  let registered
  const dispose = () => {}
  const result = installKnowledgeStudioSkill({ skills: { register(skill) { registered = skill; return dispose } } })
  assert.equal(result, dispose)
  assert.equal(registered.name, 'knowledge-studio')
  assert.equal(registered.source, 'bundled')
  assert.equal(registered.invocation.modelInvocable, true)
  assert.match(registered.whenToUse, /Studio/)
  assert.doesNotMatch(registered.description+' '+registered.whenToUse, /workspace knowledge|Search the current|Wiki/)
  assert.match(registered.content, /knowledge_studio_create_artifact/)
  assert.doesNotMatch(registered.content, /knowledge_studio_search|Wiki|知识准备/)
  assert.doesNotMatch(registered.content, /^---/)
})

test('parser derives sections, chunks, line ranges, and local links', () => {
  const parsed = parseDocument({
    path: 'notes/research.md',
    text: '# 研究目标\n\n研究注意力机制。\n\n## 实验\n\n见 [代码](../src/experiment.py)。',
    maxChunkChars: 100,
  })
  assert.deepEqual(parsed.links, ['src/experiment.py'])
  assert.equal(parsed.sections.length, 2)
  assert.equal(parsed.sections[0].title, '研究目标')
  assert.equal(parsed.sections[1].chunks[0].lineStart, 6)
})

class TestFileSystem {
  textReads = 0
  async resolve(path, options = {}) {
    const absolute = isAbsolute(path) ? path : resolve(options.cwd ?? process.cwd(), path)
    const canonical = await realpath(absolute)
    return { targetKey: canonical, displayPath: canonical }
  }

  processPath(target) { return target.targetKey }

  contains(parent, child) {
    const value = relative(parent.targetKey, child.targetKey)
    return value === '' || (value !== '..' && !value.startsWith(`..${requireSeparator()}`) && !isAbsolute(value))
  }

  async stat(target) {
    try {
      const info = await stat(target.targetKey, { bigint: true })
      return {
        type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
        size: info.isFile() ? Number(info.size) : undefined,
        version: `${info.size}:${info.mtimeNs}`,
      }
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  async lstat(path, options = {}) {
    try {
      const info = await lstat(resolve(options.cwd ?? process.cwd(), path), { bigint: true })
      return {
        type: info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
        size: info.isFile() ? Number(info.size) : undefined,
        version: `${info.size}:${info.mtimeNs}`,
      }
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  async readText(target) { this.textReads += 1; return readFile(target.targetKey, 'utf8') }

  async readBytes(target, _signal, maxBytes) {
    const bytes = await readFile(target.targetKey)
    if (bytes.byteLength > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`)
    return bytes // DSH's local and sandboxed file systems return a Node Buffer.
  }

  async listDir(target) {
    const entries = await readdir(target.targetKey, { withFileTypes: true })
    return Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
      const child = await this.resolve(join(target.targetKey, entry.name))
      const info = await this.stat(child)
      return { name: entry.name, type: info.type, target: child, version: info.version, size: info.size }
    }))
  }
}

function requireSeparator() {
  return process.platform === 'win32' ? '\\' : '/'
}

test('unprepared workspace generates a quiz from attachments while ignoring runtimes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-basic-'))
  const workspaceRoot = join(root, 'workspace')
  for (const directory of ['.chatecnu/attachments', '.chatecnu/environments/python/runtime/Lib', '.cache', 'notes', '.artifacts/media', '.ecnu-agent/video-projects']) {
    await mkdir(join(workspaceRoot, directory), { recursive: true })
  }
  await writeFile(join(workspaceRoot, '.chatecnu/environments/python/runtime/Lib/ignore.py'), 'unrelated runtime')
  await writeFile(join(workspaceRoot, '.artifacts/media/generated.md'), '数据治理：生成结果不能成为自己的来源。')
  await writeFile(join(workspaceRoot, '.ecnu-agent/video-projects/generated.md'), '数据治理：渲染工程不是资料依据。')
  await writeFile(join(workspaceRoot, '.chatecnu/attachments/policy.md'), '# 数据治理\n\n数据分类要求统一口径。数据责任人负责质量。数据使用应遵守权限。')
  const workspace = { id: 'basic', title: 'Basic', path: workspaceRoot }
  const fs = new TestFileSystem()
  const evidence = await basicEvidence(fs, workspace, '数据治理')
  assert.equal(evidence.length, 1)
  assert.equal(evidence[0].path, '.chatecnu/attachments/policy.md')
  const ctx = { fs, workspaceRegistry: { get: () => workspace }, agents: { get: () => null },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    llm: { stream: async function* () {
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ title: '数据治理', questions: Array.from({ length: 5 }, (_, i) => ({
        question: `问题 ${i}`, options: ['统一口径', '任意口径'], correctIndex: 0,
        explanation: '资料要求统一口径', evidenceIds: ['S1'],
      })) }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
  }
  const engine = new ArtifactEngine(ctx, { artifactPath: join(root, 'artifacts.json') })
  try {
    const started = await engine.start(workspace, 'quiz', { count: 5 }, 'session-basic')
    const result = await engine.wait(started.id)
    assert.equal(result.status, 'completed', result.message)
    assert.equal(result.sessionId, 'session-basic')
    assert.equal(result.sourceMode, 'files')
    assert.equal(result.citations.length, 1)
    assert.equal(result.citations[0].fresh, true)
    assert.equal(existsSync(join(root, 'data', workspace.id, 'index.lbug')), false)
    assert.equal(existsSync(join(root, 'data', workspace.id, 'consent.json')), false)
    await engine.interaction(result.id, 'answer', 'q1', 1)
    assert.match(await engine.askPrompt(result.id, 'q1'), /我的选择：B/)
    await writeFile(join(workspaceRoot, '.chatecnu/attachments/policy.md'), 'source changed')
    assert.equal((await engine.read(result.id)).citations[0].fresh, false)
  } finally { await engine.close() }
})

test('file selection respects exact path boundaries and lower workspace limits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-课程-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = { id: 'course', path: await realpath(root) }
  const fs = new TestFileSystem()
  for (const folder of ['课程', '课程-其他']) await mkdir(join(root, folder))
  for (const path of ['课程/a.md', '课程/b.md', '课程-其他/c.md']) {
    await writeFile(join(root, path), '# 课程\n\nFocus ' + path)
  }
  const select = async (pathPrefix, settings) => (await basicEvidence(fs, workspace, 'Focus', { pathPrefix, mindmap: true, settings }))
    .map(row => row.path).sort()
  assert.deepEqual(await select('课程'), ['课程/a.md', '课程/b.md'])
  assert.deepEqual(await select('课程/b.md'), ['课程/b.md'])
  assert.deepEqual(await select('不存在'), [])
  await assert.rejects(select('课程', { maxFiles: 1 }), /more than 1 supported files/)
  assert.deepEqual(await select('课程/a.md', { maxFiles: 1 }), ['课程/a.md'])
})

test('Studio follows a checkout without changing workspace ownership or old citations', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'studio-checkout-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const project = join(base, 'project'), other = join(base, 'other')
  const child = join(project, '.agents', 'worktrees', 'audit')
  for (const folder of [project, child, join(child, 'docs'), join(project, '.agents', 'worktrees', 'other'), other]) {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'sample.md'), '# Sample\n' + folder)
  }
  const owner = { id: 'A', defaultEnvironmentId: 'env' }
  const registry = {
    resolveBySession: id => id === 's' ? owner : undefined,
    resolveByPath: () => assert.fail('ambiguous shared project path'),
    environments: {
      get: id => ({ id, resources: [project, other].map(path => ({ kind: 'dir', path })) }),
      mainDirectory: () => project,
    },
  }
  let cwd = child, host, tool, result
  const fs = new TestFileSystem()
  const ctx = { fs, workspaceRegistry: registry, tools: { register: entry => { tool = entry } },
    get: name => name === 'workingDirectory' ? { get: () => cwd, host: () => host } : undefined }
  installKnowledgeStudioTools(ctx, {
    async start(workspace, kind, parameters, sessionId) {
      assert.equal(workspace.id, 'A')
      assert.equal(sessionId, 's')
      const source = studioWorkspace(registry, owner, parameters.sourceDirectory)
      result = { source, evidence: await basicEvidence(fs, source, 'Sample', parameters) }
      return { id: 'artifact' }
    },
    wait: () => ({ id: 'artifact', status: 'completed' }),
  })
  const run = async (args = {}) => {
    await tool.execute({ kind: 'report', ...args }, { agent: { session: { id: 's', header: { cwd: project } } } })
    return result.evidence.map(row => row.path).sort()
  }
  const prefix = '.agents/worktrees/audit/'
  assert.deepEqual(await run(), [prefix + 'docs/sample.md', prefix + 'sample.md'])
  assert.deepEqual(await run({ pathPrefix: 'docs' }), [prefix + 'docs/sample.md'])
  const previous = result
  for (const pathPrefix of ['../sample.md', join(project, 'sample.md')]) await assert.rejects(run({ pathPrefix }), /相对路径/)
  await assert.rejects(run({ sourceDirectory: other }), /attached to a workspace/)
  const secondary = previous.source.directories[1].id
  assert.deepEqual(await run({ sourceDirectory: secondary }), ['sample.md'])
  assert.equal(result.source.path, other)
  cwd = project
  assert.deepEqual(await run(), ['sample.md'])
  assert.equal(await verifyBasicCitation(fs, previous.source, previous.evidence[0]), true)
  cwd = base
  await assert.rejects(run(), /不属于/)
  cwd = child
  host = { id: 'remote', cwd }
  await assert.rejects(run(), /本地工作区/)
  host = undefined
  ctx.workspaceRegistry = { resolveByPath: path => path === project ? { id: 'A', path } : undefined }
  assert.deepEqual(await run({ pathPrefix: 'docs' }), [prefix + 'docs/sample.md'])
})

function simplePdf(text) {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
  const content = `BT /F1 16 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets = [0]
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(body))
    body += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`
  }
  const xref = Buffer.byteLength(body)
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'ascii')
}

test('PDF parsing respects the byte view and leaves caller-owned bytes reusable', async () => {
  const pdf = simplePdf('Evidence from a sliced buffer')
  const padded = Buffer.alloc(pdf.length + 8192, 0x7f)
  pdf.copy(padded, 4096)
  for (const bytes of [padded.subarray(4096, -4096), new Uint8Array(pdf)]) {
    for (let i = 0; i < 2; i++) {
      const parsed = await parsePdfBytes({ path: '教材.pdf', bytes })
      assert.match(parsed.sections[0].chunks[0].content, /sliced buffer/i)
      assert.deepEqual(Buffer.from(bytes), pdf)
    }
  }
})

test('PDF evidence from a file system Buffer can be read and verified', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-中文-pdf-'))
  const workspaceRoot = join(root, 'workspace')
  await mkdir(workspaceRoot, { recursive: true })
  await writeFile(join(workspaceRoot, '教材.pdf'), simplePdf('Deterministic graph indexing for research papers'))

  const workspace = { id: 'ws-pdf', title: 'PDF 测试', path: await realpath(workspaceRoot) }
  const fs = new TestFileSystem()
  try {
    const [direct] = await basicEvidence(fs, workspace, 'deterministic graph', { mindmap: true })
    assert.ok(direct, 'PDF should yield evidence directly')
    assert.equal(direct.pageStart, 1)
    assert.equal(await verifyBasicCitation(fs, workspace, direct), true)

    assert.equal(direct.path, '教材.pdf')
    assert.equal(direct.locator, 'page')
    assert.equal(direct.pageEnd, 1)
    assert.match(direct.content, /research papers/i)
    await writeFile(join(workspaceRoot, direct.path), simplePdf('Revised text'))
    assert.equal(await verifyBasicCitation(fs, workspace, direct), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Typert-facing methods use plain identifier parameters', async () => {
  const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /async readEvidence\(/)
  assert.match(source, /async exportArtifact\(artifactId, format\)/)
  assert.doesNotMatch(source, /async exportArtifact\([^)]*=/)
})
