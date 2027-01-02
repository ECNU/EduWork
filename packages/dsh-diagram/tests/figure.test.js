// The check and export tools as DSH mounts the plugin, with the real renderer (check.test.js covers the browser).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/index.js'

const workspace = await realpath(await mkdtemp(join(tmpdir(), 'diagram-workspace-')))
const mounts = []
after(async () => {
  for (const mounted of mounts) await mounted.dispose()
  await rm(workspace, { recursive: true, force: true })
})

const box = (id, label, x, y) => `<mxCell id="${id}" value="${label}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="100" height="40" as="geometry"/></mxCell>`
const model = (...cells) => `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`
const packed = xml => deflateRawSync(Buffer.from(encodeURIComponent(xml))).toString('base64')
// Two pages, the second compressed as draw.io saves it by default.
const twoPages = `<mxfile><diagram id="p1" name="流程">${model(box('a', '提出问题', 0, 0), box('b', '设计实验', 0, 100))}</diagram><diagram id="p2" name="重叠">${packed(model(box('a', 'A', 0, 0), box('b', 'B', 50, 20)))}</diagram></mxfile>`
await mkdir(join(workspace, 'figures'))
await writeFile(join(workspace, 'figures/study.drawio'), twoPages)

// As DSH's local file system resolves a path: shown as given, absolute; found by the real path of its deepest
// existing ancestor with the rest appended.
async function realTarget(path) {
  const missing = []
  for (let at = path; ; at = dirname(at)) {
    try { return join(await realpath(at), ...missing.reverse()) } catch (error) { if (error.code !== 'ENOENT') throw error; missing.push(basename(at)) }
  }
}
const resolveTarget = async (path, { cwd }) => {
  const real = await realTarget(resolve(cwd, path))
  return { path: real, targetKey: real, displayPath: resolve(cwd, path) }
}
const study = join(workspace, 'figures', 'study.drawio')

// Use the same version fields as the DSH local filesystem. Rapid writes can share mtimeMs on Windows.
const fileVersion = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
const versionAt = async path => fileVersion(await stat(path, { bigint: true }))

async function mount({ imageModel = false, services = {}, resolved = () => {}, writing = () => {}, reading = () => {} } = {}) {
  const tools = new Map(), hooks = new Map(), disposers = [], saved = []
  const all = {
    llm: { resolveModelInfo: async () => ({ inputModalities: imageModel ? ['text', 'image'] : ['text'] }) },
    attachments: {
      imageLimits: { mediaTypes: ['image/png', 'image/jpeg'] },
      saveImage: async image => { saved.push(image); return { attachmentId: `image-${saved.length}`, mediaType: image.mediaType, bytes: image.data.length, width: 320, height: 200 } },
    },
    ...services,
  }
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    skills: { register() {} },
    webServer: { register() {} },
    fs: {
      resolve: async (path, options) => { const target = await resolveTarget(path, options); await resolved(path); return target },
      contains: (parent, child) => { const inside = relative(parent.path, child.path); return !inside.startsWith('..') && !isAbsolute(inside) },
      processPath: target => target.path,
      stat: async target => { const info = await stat(target.path, { bigint: true }).catch(() => undefined); return info && { type: info.isFile() ? 'file' : 'directory', version: fileVersion(info) } },
      readText: async target => { await reading(target); return readFile(target.path, 'utf8') },
      // The guards of DSH's local file system: a version to replace, or nothing there to create over.
      writeText: async (target, text, intent) => {
        await writing(target)
        const version = await versionAt(target.path).catch(() => undefined)
        if (intent?.kind === 'createIfAbsent' && version) throw Object.assign(new Error(`cannot overwrite existing "${target.displayPath}" without reading it first`), { code: 'FS_NOT_OBSERVED' })
        if (intent?.kind === 'replaceIfVersion' && intent.version !== version) throw Object.assign(new Error(`cannot write "${target.displayPath}": file changed since it was read`), { code: 'FS_STALE_VERSION' })
        await writeFile(target.path, text)
        return { operation: version ? 'update' : 'create', version: await versionAt(target.path) }
      },
    },
    get: name => all[name],
    on: (name, handler) => hooks.set(name, handler),
    emit() {},
    // A write-intent decider that lets every write through, as DSH's observation policy does after any fresh read.
    waterfall: async () => ({ kind: 'replace' }),
    effect: body => disposers.push(body()),
  }
  await apply(ctx)
  const session = { id: `session-${mounts.length}`, header: { cwd: workspace }, requestHeader: () => ({ config: { provider: 'synthetic', model: 'diagram-test' } }) }
  // Each call is a model step of its own unless the test gives one.
  const exec = name => ({ name, signal: AbortSignal.timeout(60_000), agent: { session, options: {} }, toolStep: {} })
  const call = async (name, args, overrides = {}) => {
    const tool = tools.get(name)
    const value = await tool.execute(args, { ...exec(name), ...overrides })
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [], 'the value matches the declared output')
    return { value, content: tool.output.render(args, value) }
  }
  const decide = (name, overrides = {}) => hooks.get('tools/pre-execute')({ ...exec(name), ...overrides }, async () => ({ kind: 'allow' }))
  const mounted = { tools, call, decide, saved, exec, hooks, dispose: () => Promise.all(disposers.map(dispose => typeof dispose === 'function' && dispose())) }
  mounts.push(mounted)
  return mounted
}
const plain = await mount()

test('diagram checkout follows the session, not the policy root or the creation directory', async () => {
  const child = join(workspace, '.agents', 'worktrees', 'audit')
  await mkdir(child, { recursive: true })
  let cwd = child, host
  const policy = { mode: 'workspace-write', workspaceRoot: workspace }
  const fixture = await mount({ services: {
    workingDirectory: { get: session => { assert.equal(session.header.cwd, workspace); return cwd }, host: () => host },
    sandboxPolicy: { resolve: () => policy },
  } })
  const args = { path: 'checkout.drawio', xml: model(box('a', 'A', 0, 0)) }
  assert.equal((await fixture.call('diagram_write', args)).value.path, join(child, args.path))
  assert.equal((await fixture.call('diagram_inspect', { path: args.path })).value.path, join(child, args.path))
  await assert.rejects(fixture.call('diagram_inspect', { path: study }), /不在工作区/)
  policy.workspaceRoot = join(workspace, 'elsewhere')
  assert.equal((await fixture.decide('diagram_export')).kind, 'deny')
  policy.mode = 'read-only'
  const pending = { ...fixture.exec('diagram_export'), arguments: { path: args.path, format: 'png' } }
  const ask = await fixture.hooks.get('tools/pre-execute')(pending)
  assert.ok(ask.displayReason.zh.includes(join(child, 'checkout.png')))
  cwd = workspace
  await assert.rejects(fixture.tools.get('diagram_export').execute(pending.arguments, pending), /工作目录已切换/)
  policy.mode = 'workspace-write'
  policy.workspaceRoot = workspace
  assert.equal((await fixture.call('diagram_write', args)).value.path, join(workspace, args.path))
  cwd = dirname(workspace)
  await assert.rejects(fixture.call('diagram_write', args), /不在工作区/)
  cwd = child
  host = { id: 'remote', cwd }
  assert.equal((await fixture.decide('diagram_export')).kind, 'deny')
})

test('check and export join the tools the editor came with, and the Skill explains each', async () => {
  assert.deepEqual([...plain.tools.keys()].sort(), ['diagram_check', 'diagram_edit', 'diagram_export', 'diagram_inspect', 'diagram_write'])
  const skill = await readFile(new URL('../skills/diagram/SKILL.md', import.meta.url), 'utf8')
  for (const tool of plain.tools.keys()) assert.ok(skill.includes(`\`${tool}\``), `the Skill explains ${tool}`)
  for (const purpose of ['slide', 'document', 'paper-single', 'paper-double', 'free']) assert.ok(skill.includes(`\`${purpose}\``), `the Skill sizes ${purpose}`)
})

test('a page is checked for what the figure is for, and problems go back to the model to fix', async () => {
  const first = await plain.call('diagram_check', { path: 'figures/study.drawio', purpose: 'paper-single' })
  assert.deepEqual(first.value, { path: study, page: '流程', purpose: 'paper-single', width: 102, height: 142, smallestPt: 9, issues: [] })
  assert.deepEqual(first.content, [{ type: 'text', text: `${study}（流程）图宽 102 px、高 142 px，按论文单栏（宽 85 mm）排版时最小字号 9 pt。\n检查没有发现问题。` }])
  for (const page of ['重叠', 'p2', 1]) {
    const { value, content } = await plain.call('diagram_check', { path: 'figures/study.drawio', purpose: 'free', page })
    assert.equal(value.page, '重叠')
    assert.equal(value.smallestPt, undefined)
    assert.ok(content[0].text.startsWith(study))
    assert.match(content[0].text.slice(study.length), /^（重叠）图宽 152 px、高 62 px。\n检查发现 1 处问题，请用 diagram_edit 改好后再检查：\n- 「A」\(a\).* 重叠$/)
  }
  await assert.rejects(plain.call('diagram_check', { path: 'figures/study.drawio', purpose: 'free', page: 2 }), /Page index 2 does not exist/)
  await assert.rejects(plain.call('diagram_check', { path: 'figures/missing.drawio', purpose: 'free' }), /not found/)
  await assert.rejects(plain.call('diagram_check', { path: 'figures/study.svg', purpose: 'free' }), /must end with \.drawio/)
})

test('a crowded page lists its first 30 problems and counts the rest', async () => {
  await writeFile(join(workspace, 'crowded.drawio'), model(...Array.from({ length: 9 }, (_, i) => box(`n${i}`, `N${i}`, i * 5, 0))))
  const { value, content } = await plain.call('diagram_check', { path: 'crowded.drawio', purpose: 'free' })
  assert.equal(value.issues.length, 30)
  assert.equal(value.unlisted, 6)
  assert.match(content[0].text, /检查发现 36 处问题，请用 diagram_edit 改好后再检查：\n(- [^\n]+\n){30}- 另有 6 处没列出，改完再检查$/)
})

test('the diagram tools write a file with each page\'s edges routed around its shapes', async () => {
  const flow = (...cells) => `<mxfile><diagram id="p1" name="一">${model(...cells)}</diagram><diagram id="p2" name="二">${model(box('x', 'X', 0, 0))}</diagram></mxfile>`
  const edge = (id, source, target) => `<mxCell id="${id}" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="${source}" target="${target}"><mxGeometry relative="1" as="geometry"/></mxCell>`
  await plain.call('diagram_write', { path: 'routed.drawio', xml: flow(box('a', 'A', 0, 0), box('m', 'M', 0, 100), box('b', 'B', 0, 200), edge('e', 'a', 'b')) })
  const routedEdge = async () => (await readFile(join(workspace, 'routed.drawio'), 'utf8')).match(/<mxCell id="e"[^>]*>[\s\S]*?<\/mxCell>/)[0]
  const written = await routedEdge()
  assert.match(written, /libavoidRouting=1/)
  assert.match(written, /<mxPoint /)
  assert.deepEqual((await plain.call('diagram_check', { path: 'routed.drawio', purpose: 'free' })).value.issues, [])
  assert.match(await readFile(join(workspace, 'routed.drawio'), 'utf8'), /<diagram id="p2" name="二"><mxGraphModel>/, 'the other page stays')
  // The box in the way moves aside: the edge is routed anew, straight down.
  await plain.call('diagram_edit', { path: 'routed.drawio', operations: [{ type: 'update', id: 'm', x: 200 }] })
  assert.doesNotMatch(await routedEdge(), /<mxPoint /)
})

test('an edit routes the edges of the pages it changes and leaves the other pages as they are', async () => {
  const edge = '<mxCell id="e" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell>'
  const blocked = model(box('a', 'A', 0, 0), box('m', 'M', 0, 100), box('b', 'B', 0, 200), edge)
  await writeFile(join(workspace, 'pages.drawio'), `<mxfile><diagram id="p1" name="一">${blocked}</diagram><diagram id="p2" name="二">${blocked}</diagram></mxfile>`)
  await plain.call('diagram_inspect', { path: 'pages.drawio' })
  await plain.call('diagram_edit', { path: 'pages.drawio', page: '一', operations: [{ type: 'update', id: 'a', label: 'A2' }] })
  const [first, second] = (await readFile(join(workspace, 'pages.drawio'), 'utf8')).split('<diagram id="p2"')
  assert.match(first, /<mxCell id="e"[^>]*libavoidRouting=1/)
  assert.doesNotMatch(second, /libavoidRouting|<mxPoint /)
  // Only the page the edit changed, whatever IDs the file has; adding pages changes no lines.
  await writeFile(join(workspace, 'unnamed.drawio'), `<mxfile><diagram name="一">${blocked}</diagram><diagram name="二">${blocked}</diagram></mxfile>`)
  await plain.call('diagram_inspect', { path: 'unnamed.drawio' })
  await plain.call('diagram_edit', { path: 'unnamed.drawio', operations: [{ type: 'add_page', name: '三' }, { type: 'add_page', name: '四' }] })
  assert.doesNotMatch(await readFile(join(workspace, 'unnamed.drawio'), 'utf8'), /libavoidRouting|<mxPoint /)
  await plain.call('diagram_edit', { path: 'unnamed.drawio', page: '二', operations: [{ type: 'update', id: 'a', label: 'A2' }] })
  const pages = (await readFile(join(workspace, 'unnamed.drawio'), 'utf8')).split('<diagram ')
  assert.deepEqual(pages.slice(1).map(page => /libavoidRouting=1/.test(page)), [false, true, false, false])
  // A page edited into the same drawing as another is still the one that changed.
  const open = model(box('a', 'A', 0, 0), box('m', 'M', 200, 100), box('b', 'B', 0, 200), edge)
  await writeFile(join(workspace, 'alike.drawio'), `<mxfile><diagram id="p1" name="一">${blocked}</diagram><diagram id="p2" name="二">${open}</diagram></mxfile>`)
  await plain.call('diagram_inspect', { path: 'alike.drawio' })
  await plain.call('diagram_edit', { path: 'alike.drawio', page: '二', operations: [{ type: 'update', id: 'm', x: 0 }] })
  const [one, two] = (await readFile(join(workspace, 'alike.drawio'), 'utf8')).split('<diagram id="p2"')
  assert.deepEqual([/libavoidRouting=1/.test(one), /libavoidRouting=1/.test(two)], [false, true])
})

test('routing keeps a label where it was moved, and bends set by hand', async () => {
  const edge = '<mxCell id="e" value="一段说明" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell>'
  await plain.call('diagram_write', { path: 'moved.drawio', xml: model(box('a', 'A', 0, 0), box('m', 'M', 0, 100), box('b', 'B', 0, 200), edge) })
  const inspected = async () => (await plain.call('diagram_inspect', { path: 'moved.drawio' })).value.pages[0].edges[0]
  await plain.call('diagram_edit', { path: 'moved.drawio', operations: [{ type: 'update', id: 'e', labelOffset: { x: 30, y: -10 } }] })
  await plain.call('diagram_edit', { path: 'moved.drawio', operations: [{ type: 'update', id: 'm', x: 200 }] })
  assert.deepEqual((await inspected()).labelOffset, { x: 30, y: -10 }, 'routed again, the label stays moved')
  const bends = [{ x: 150, y: 20 }, { x: 150, y: 220 }]
  const edited = await plain.call('diagram_edit', { path: 'moved.drawio', operations: [{ type: 'update', id: 'e', points: bends }] })
  assert.deepEqual((await inspected()).points, bends)
  // The model is told the diagram was changed only when it was, since this conversation last read or wrote it.
  assert.equal(edited.value.note, undefined)
  assert.equal((await plain.call('diagram_inspect', { path: 'moved.drawio' })).value.note, undefined)
  await appendFile(join(workspace, 'moved.drawio'), '\n')
  assert.match((await plain.call('diagram_inspect', { path: 'moved.drawio' })).value.note, /^这张图在本次对话上次读写之后被改过/)
  const other = await mount()
  assert.equal((await other.call('diagram_inspect', { path: 'moved.drawio' })).value.note, undefined, 'a conversation that has not read it has nothing to compare')
})

test('a diagram is changed only at the version the conversation last saw', async () => {
  const path = join(workspace, 'kept.drawio'), mine = model(box('a', 'A', 0, 0)), users = model(box('a', 'A', 80, 0))
  await plain.call('diagram_write', { path: 'kept.drawio', xml: mine })
  await writeFile(path, users)
  const unseen = /kept\.drawio has changed since this conversation last inspected, edited or wrote it, or was not read here/
  await assert.rejects(plain.call('diagram_write', { path: 'kept.drawio', xml: mine }), unseen)
  await assert.rejects((await mount()).call('diagram_write', { path: 'kept.drawio', xml: mine }), unseen, 'another conversation has not read it')
  assert.equal(await readFile(path, 'utf8'), users)
  await writeFile(path, '<mxfile>')
  await assert.rejects(plain.call('diagram_inspect', { path: 'kept.drawio' }))
  await assert.rejects(plain.call('diagram_write', { path: 'kept.drawio', xml: mine }), unseen, 'an inspect that failed read nothing')
  await writeFile(path, users)
  await plain.call('diagram_inspect', { path: 'kept.drawio' })
  await plain.call('diagram_write', { path: 'kept.drawio', xml: mine })
  const relabel = { path: 'kept.drawio', operations: [{ type: 'update', id: 'a', label: 'B' }] }
  await writeFile(path, users)
  await assert.rejects(plain.call('diagram_edit', relabel), unseen, 'an edit too reads the user\'s changes first')
  await assert.rejects(plain.call('diagram_write', { path: 'kept.drawio', xml: mine }), unseen, 'the refused edit read nothing for the model')
  assert.equal(await readFile(path, 'utf8'), users)
  await plain.call('diagram_inspect', { path: 'kept.drawio' })
  await plain.call('diagram_edit', relabel)
  await plain.call('diagram_edit', relabel)
  // Saved from the canvas while an edit routes its edges.
  let saving = true
  const racing = await mount({ writing: async target => { if (target.path.endsWith('kept.drawio') && saving) { saving = false; await writeFile(path, users) } } })
  await racing.call('diagram_inspect', { path: 'kept.drawio' })
  await assert.rejects(racing.call('diagram_edit', relabel), unseen)
  assert.equal(await readFile(path, 'utf8'), users)
})

test('an inspect in the same model step does not let that step write, and other reads stay true', async () => {
  const path = join(workspace, 'step.drawio'), mine = model(box('a', 'A', 0, 0)), users = model(box('a', 'A', 80, 0))
  const unseen = /step\.drawio has changed since this conversation last inspected/
  const relabel = { path: 'step.drawio', operations: [{ type: 'update', id: 'a', label: 'B' }] }
  await plain.call('diagram_write', { path: 'step.drawio', xml: mine })
  // Unchanged, inspecting and editing in one step goes through.
  const quiet = { toolStep: {} }
  await plain.call('diagram_inspect', { path: 'step.drawio' }, quiet)
  await plain.call('diagram_edit', relabel, quiet)
  // Changed on the canvas: the edit of the step that found it was written before the model saw it.
  await writeFile(path, users)
  const step = { toolStep: {} }
  assert.match((await plain.call('diagram_inspect', { path: 'step.drawio' }, step)).value.note, /^这张图在本次对话上次读写之后被改过/)
  await assert.rejects(plain.call('diagram_edit', relabel, step), unseen)
  await assert.rejects(plain.call('diagram_write', { path: 'step.drawio', xml: mine }, step), unseen)
  await assert.rejects(plain.call('diagram_edit', relabel, { ...step, parent: {} }), unseen, 'nor may a script of that step')
  assert.equal(await readFile(path, 'utf8'), users)
  await plain.call('diagram_edit', relabel)
  // The same conversation restored as a new session object keeps what it saw.
  await writeFile(path, users)
  const restored = { agent: { session: { id: 'session-0', header: { cwd: workspace } }, options: {} } }
  assert.match((await plain.call('diagram_inspect', { path: 'step.drawio' }, restored)).value.note, /^这张图在本次对话上次读写之后被改过/)
  // Moved away, the file is written anew at its path.
  await rm(path)
  await plain.call('diagram_write', { path: 'step.drawio', xml: mine })
  assert.match(await readFile(path, 'utf8'), /<mxCell id="a"/)
  // Saved from the canvas while an inspect reads: it reads again and returns the version it read.
  let saving = true
  const racing = await mount({ reading: async target => { if (target.path.endsWith('step.drawio') && saving) { saving = false; await writeFile(path, users) } } })
  await racing.call('diagram_inspect', { path: 'step.drawio' })
  await racing.call('diagram_edit', relabel)
  assert.match(await readFile(path, 'utf8'), /x="80"/, 'the user\'s move is kept')
})

test('DSH runs the calls of a step under the step the version check goes by', async () => {
  const load = async name => { const module = await import(`@deepseek-ai/${name}`); return module.default ?? module }
  const { Context } = await load('cordis'), { ToolStep } = await load('dsh-tools/pipeline')
  const path = join(workspace, 'real.drawio'), mine = model(box('a', 'A', 0, 0)), users = model(box('a', 'A', 80, 0))
  const args = { path: 'real.drawio' }, operations = [{ type: 'update', id: 'a', label: 'B' }]
  const ctx = new Context(), agent = { session: { id: 'real', header: { cwd: workspace } }, options: {} }
  let cwd = workspace
  const approved = []
  ctx.provide('workingDirectory', { get: () => cwd })
  ctx.provide('approval', { request: async ({ toolName }) => {
    approved.push(toolName)
    cwd = workspace
    return 'allowed-once'
  } })
  // The system prompt records its sections there; no step here reads them.
  for (const [name, service] of Object.entries({ sessionProjections: { register: async () => ({}) }, webServer: { register: () => () => {} } })) {
    ctx.provide(name)
    ctx.set(name, service)
  }
  const fibers = []
  try {
    for (const name of ['dsh-system-prompt', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-fs-local', 'dsh-skill']) fibers.push(await ctx.plugin(await load(name)))
    fibers.push(await ctx.plugin(await import('../src/index.js')))
    // One model step making these calls: what each returned, or its error.
    const step = async (...calls) => {
      const { results } = await ctx.tools.execute({
        calls: calls.map(([name, args], n) => ({ id: `call${n}`, name, arguments: JSON.stringify(args) })),
        signal: AbortSignal.timeout(60_000), agent, toolStep: ToolStep.capture(ctx.tools, agent),
      })
      return results.map(({ result }) => result.isError ? result.error.message : result.value.operation ?? result.value.note)
    }
    assert.deepEqual(await step(['diagram_write', { ...args, xml: mine }]), ['create'])
    for (const change of [['diagram_edit', { ...args, operations }], ['diagram_write', { ...args, xml: mine }]]) {
      await writeFile(path, users)
      const [note, refused] = await step(['diagram_inspect', args], change)
      assert.match(note, /^这张图在本次对话上次读写之后被改过/)
      assert.match(refused, /has changed since this conversation last inspected/)
      assert.equal(await readFile(path, 'utf8'), users)
      assert.deepEqual(await step(change), ['update'], 'the next step has seen what the inspect found')
    }
    // The project file has already been observed. Version checks alone cannot
    // stop a relative path from being redirected while a prompt is pending.
    const before = await readFile(path, 'utf8')
    ctx.on('tools/pre-execute', () => ({ kind: 'ask' }))
    for (const change of [['diagram_edit', { ...args, operations }], ['diagram_write', { ...args, xml: mine }]]) {
      cwd = join(workspace, 'figures')
      const [refused] = await step(change)
      assert.match(refused, /工作目录已切换/)
      assert.equal(await readFile(path, 'utf8'), before)
    }
    assert.deepEqual(approved, ['diagram_edit', 'diagram_write'])
  } finally { for (const fiber of fibers.reverse()) await fiber.dispose() }
})

test('a model that sees images also gets a preview of the page; others only the text', async () => {
  const seeing = await mount({ imageModel: true })
  const { value, content } = await seeing.call('diagram_check', { path: 'figures/study.drawio', purpose: 'document' })
  assert.deepEqual(value.preview, { attachmentId: 'image-1', mediaType: 'image/png', bytes: seeing.saved[0].data.length, width: 320, height: 200 })
  assert.equal(seeing.saved[0].data.subarray(1, 4).toString(), 'PNG')
  assert.deepEqual(content[1], { type: 'image', attachment: value.preview })
  assert.equal(plain.saved.length, 0)
})

test('exports land next to the figure unless placed elsewhere, in the format asked', async () => {
  const png = await plain.call('diagram_export', { path: 'figures/study.drawio', format: 'png' })
  const bytes = await readFile(join(workspace, 'figures/study.png'))
  assert.deepEqual(png.value, { path: 'figures/study.png', bytes: bytes.length, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) })
  assert.equal(png.content[0].text, `已导出 figures/study.png（${png.value.width}×${png.value.height} 像素，${bytes.length} 字节）`)
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG')
  assert.ok(bytes.readUInt32BE(16) >= 2 * 100, 'twice the size by default')
  const svg = await plain.call('diagram_export', { path: 'figures/study.drawio', format: 'svg', output: 'out/overlap.svg', page: '重叠' })
  assert.equal(svg.value.path, 'out/overlap.svg')
  const drawn = await readFile(join(workspace, 'out/overlap.svg'), 'utf8')
  assert.match(drawn, /^<svg[^>]* content="[^"]*重叠/)
  assert.equal(svg.value.width, Math.round(parseFloat(drawn.match(/^<svg[^>]* width="([\d.]+)/)[1])))
  const pdf = await plain.call('diagram_export', { path: 'figures/study.drawio', format: 'pdf' })
  assert.equal(pdf.value.width, undefined, 'a PDF page has no size in pixels')
  assert.equal((await readFile(join(workspace, pdf.value.path))).subarray(0, 5).toString(), '%PDF-')
  assert.deepEqual((await readdir(join(workspace, 'figures'))).sort(), ['study.drawio', 'study.pdf', 'study.png'], 'no temporary file is left')
})

test('exports that cannot land in the workspace are refused before anything is written', async () => {
  await assert.rejects(plain.call('diagram_export', { path: 'figures/study.drawio', format: 'png', output: '../outside.png' }), /不在工作区里/)
  await assert.rejects(plain.call('diagram_export', { path: 'figures/study.drawio', format: 'png', output: 'figure.jpg' }), /扩展名要是 \.png/)
  await assert.rejects(plain.call('diagram_export', { path: 'figures/study.drawio', format: 'png', output: 'big.png', scale: 8 }), /scale 要在 0\.5 到 4 之间/)
  await assert.rejects(plain.call('diagram_export', { path: 'figures/missing.drawio', format: 'png' }), /not found/)
  await assert.rejects(readFile(join(workspace, 'big.png')), { code: 'ENOENT' })
})

test('a directory swapped for a link to outside while the page renders does not take the export there', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'diagram-outside-')))
  after(() => rm(outside, { recursive: true, force: true }))
  await mkdir(join(workspace, 'swap'))
  let swapped = false
  const swapping = await mount({
    resolved: async path => {
      if (path !== 'swap/figure.png' || swapped) return
      swapped = true
      await rm(join(workspace, 'swap'), { recursive: true })
      await symlink(outside, join(workspace, 'swap'))
    },
  })
  await assert.rejects(swapping.call('diagram_export', { path: 'figures/study.drawio', format: 'png', output: 'swap/figure.png' }), /swap\/figure\.png 不在工作区里/)
  assert.ok(swapped)
  assert.deepEqual(await readdir(outside), [])
})

test('exports follow the session permission mode; checking needs none', async () => {
  const policy = async sandbox => mount({ services: { sandboxPolicy: { resolve: () => sandbox } } })
  assert.deepEqual(await (await policy({ mode: 'danger-full-access' })).decide('diagram_export'), { kind: 'allow' })
  assert.deepEqual(await (await policy({ mode: 'workspace-write', workspaceRoot: workspace })).decide('diagram_export'), { kind: 'allow' })
  assert.equal((await (await policy({ mode: 'workspace-write', workspaceRoot: join(workspace, 'elsewhere') })).decide('diagram_export')).kind, 'deny')
  const readOnly = await policy({ mode: 'read-only' })
  const asked = await readOnly.decide('diagram_export')
  assert.equal(asked.kind, 'ask')
  assert.equal(asked.displayReason.zh, '允许把这张图导出到当前工作区')
  // With its arguments, the card names the file and whether one there is replaced.
  const exporting = { arguments: { path: 'figures/study.drawio', format: 'png', output: 'out/asked.png' } }
  assert.equal((await readOnly.decide('diagram_export', exporting)).displayReason.zh, '允许把这张图导出为 out/asked.png')
  await mkdir(join(workspace, 'out'), { recursive: true })
  await writeFile(join(workspace, 'out/asked.png'), 'old')
  assert.deepEqual((await readOnly.decide('diagram_export', exporting)).displayReason, { en: 'Export this diagram as out/asked.png, replacing the file there', zh: '允许把这张图导出为 out/asked.png，替换已有的同名文件' })
  for (const tool of ['diagram_check', 'diagram_inspect', 'bash']) assert.deepEqual(await readOnly.decide(tool), { kind: 'allow' })
  assert.equal((await (await mount({ services: { permissionPresets: { current: () => 'read-only' } } })).decide('diagram_export')).kind, 'ask')
  assert.deepEqual(await plain.decide('diagram_export'), { kind: 'allow' })
  assert.equal((await plain.decide('diagram_export', { agent: undefined })).kind, 'deny')
})

test('Cordis activation and disposal own the tools, the hook and the actual DSH Skill', async () => {
  const { Context, Service } = await import('@deepseek-ai/cordis')
  const { default: Skills } = await import('@deepseek-ai/dsh-skill')
  const plugin = await import('../src/index.js')
  const root = new Context(), tools = new Map(), fibers = []
  class Tools extends Service {
    constructor(ctx) { super(ctx, 'tools') }
    register(tool) { return this.ctx.effect(() => { tools.set(tool.name, tool); return () => tools.delete(tool.name) }) }
  }
  class Fs extends Service { constructor(ctx) { super(ctx, 'fs') } }
  class WebServer extends Service {
    constructor(ctx) { super(ctx, 'webServer') }
    register() { return () => {} }
  }
  try {
    for (const service of [Tools, Fs, WebServer, Skills]) fibers.push(await root.plugin(service))
    const fiber = await root.plugin(plugin); fibers.push(fiber)
    assert.equal(tools.size, 5)
    assert.ok(await root.skills.get('diagram', { cwd: workspace }))
    const hooked = await root.waterfall('tools/pre-execute', { name: 'diagram_export' }, async () => ({ kind: 'allow' }))
    assert.equal(hooked.kind, 'deny', 'an export without a session workspace is refused')
    await fiber.dispose(); fibers.pop()
    assert.equal(tools.size, 0)
    assert.equal(await root.skills.get('diagram', { cwd: workspace }), undefined)
    assert.deepEqual(await root.waterfall('tools/pre-execute', { name: 'diagram_export' }, async () => ({ kind: 'allow' })), { kind: 'allow' })
  } finally { for (const fiber of fibers.reverse()) await fiber.dispose() }
})
