import { createReadStream } from 'node:fs'
import { stat, readFile } from 'node:fs/promises'
import { extname, join, normalize, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { applyFigure } from './figure.js'
import { diagramTarget } from './files.js'
import { isSvgMarkup, svgMarkupOf } from './svg.js'
import { editDrawioPage, inspectDrawio, normalizeDrawio } from './xml.js'

export const name = 'dsh-diagram'
export const inject = ['tools', 'fs', 'webServer', 'skills']

const runtimeRoot = fileURLToPath(new URL('../vendor/drawio/', import.meta.url))
const MAX_DIAGRAM_BYTES = 10 * 1024 * 1024
const MAX_REQUEST_BYTES = MAX_DIAGRAM_BYTES + 64 * 1024
const output = {
  schema: { type: 'object', additionalProperties: true, properties: {} },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}
// The canvas saves what the user changes there, and a model that finds a diagram unlike what it wrote took it for its
// own mistake and put it back.
const USER_EDITS = '这张图在本次对话上次读写之后被改过，多半是用户在画板里改的：和你上次读到或写入的不一样的位置、大小、折点和样式，都当作用户改的，用户没要求就不要改回去。'
const pathParameter = { type: 'string', required: true, description: 'Path to a .drawio file, relative to the current DSH workspace or absolute within the allowed workspace.' }

export async function apply(ctx) {
  try {
    const skillPath = new URL('../skills/diagram/SKILL.md', import.meta.url)
    const skillText = await readFile(skillPath, 'utf8')
    const content = skillText.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
    ctx.effect(() => ctx.skills?.register({
      name: 'diagram',
      description: 'Inspect, edit, create, check and export Draw.io diagrams with the local canvas and model tools.',
      whenToUse: 'Use for creating, reading, modifying, checking or exporting architecture diagrams, flowcharts, network topologies or Draw.io XML files.',
      source: 'bundled',
      content,
    }))
  } catch {}

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/dsh-diagram/runtime', handler: serveRuntime }))
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/dsh-diagram/api', handler: (req, res) => serveCanvasApi(ctx, req, res) }))
  const figure = applyFigure(ctx, readDiagram)
  // Each conversation's diagrams at the version its inspect, edit or write last returned: edit and write change only that
  // version, so the model reads what the user saved from the canvas since before it changes anything. Kept by session
  // id, so a conversation restored while the app runs keeps them.
  const seen = new Map()
  const versions = exec => {
    const id = exec.agent?.session.id
    if (!id) return new Map()
    if (!seen.has(id)) seen.set(id, new Map())
    return seen.get(id)
  }
  // The version edit and write may change. One an inspect found in this same model step does not count: a step's calls,
  // and the calls a step's scripts (PTC) make together, are written before the model sees what the inspect found.
  const known = (exec, key) => {
    const entry = versions(exec).get(key)
    return entry && !(exec.toolStep && entry.step?.deref() === exec.toolStep) ? entry.version : undefined
  }
  register(ctx, defineTool({
    name: 'diagram_inspect',
    description: 'Read a Draw.io file as structured pages: nodes with their geometry, edges with their bends (points) and how far their label is moved (labelOffset). Use it before changing an existing diagram and to confirm what a change did, rather than reading or searching the XML; set include_xml only for a detail the structure leaves out.',
    parameters: { path: pathParameter, include_xml: { type: 'boolean' } },
    output,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { text, target, version } = await readDiagram(ctx, args.path, exec)
      const pages = inspectDrawio(text, args.include_xml === true)
      // Told only when the file changed since this conversation last read or wrote it: an edit or write is made
      // only at that version, so what it returns has nothing new of the user's.
      const before = versions(exec).get(target.targetKey)?.version
      // The step is held weakly: a conversation's record outlives its steps and must not keep them.
      if (before !== version) versions(exec).set(target.targetKey, { version, step: exec.toolStep && new WeakRef(exec.toolStep) })
      return { path: target.displayPath, ...before !== undefined && before !== version && { note: USER_EDITS }, ...pages }
    },
  }))
  register(ctx, defineTool({
    name: 'diagram_edit',
    description: 'Change an existing .drawio file with a batch of operations: add_node, add_edge, update, delete, add_page, delete_page, rename_page. update sets a shape\'s label, style (stylePatch for single keys), x, y, width and height, or an edge\'s label, style, source, target, bends (points: its own, which turn automatic routing off; [] removes them and routes the edge around the shapes) and label position (labelOffset: px right and down from where draw.io puts the label). Cell ids must be stable and unique; inspect the file first. The user may have changed the diagram in the canvas since you wrote it: take what differs from what you wrote (positions, sizes, bends, styles) as theirs, and leave it unless asked. The file is changed only if it has not changed since this conversation last inspected, edited or wrote it. Orthogonal edges between shapes without bends of their own are routed around the other shapes when written; shapes never move. Make every change to a .drawio file with this tool or diagram_write, not by editing its XML with file or shell tools: those skip validation and routing.',
    parameters: {
      path: pathParameter,
      page: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      operations: {
        type: 'array', required: true,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            type: { type: 'string', enum: ['add_node', 'add_edge', 'update', 'delete', 'add_page', 'delete_page', 'rename_page'], required: true },
            id: { type: 'string' }, label: { type: 'string' }, name: { type: 'string' }, page: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            style: { type: 'string' }, stylePatch: { type: 'object', additionalProperties: true }, parent: { type: 'string' },
            source: { type: 'string' }, target: { type: 'string' },
            x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' },
            points: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { x: { type: 'number', required: true }, y: { type: 'number', required: true } } } },
            labelOffset: { type: 'object', additionalProperties: false, properties: { x: { type: 'number' }, y: { type: 'number' } } },
          },
        },
      },
    },
    output,
    async execute(args, exec) {
      const { text, target, version } = await readDiagram(ctx, args.path, exec)
      if (known(exec, target.targetKey) !== version) throw unseen(target)
      const edit = editDrawioPage(text, args.operations, args.page)
      const xml = await figure.route(edit.xml, exec.signal, edit.page === undefined ? [] : [edit.page])
      const policy = await resolvePolicy(ctx, 'diagram_edit', args, exec)
      const outcome = await writeDiagram(ctx, target, xml, args, exec, policy, { kind: 'replaceIfVersion', version })
      versions(exec).set(target.targetKey, { version: outcome.version })
      return { path: target.displayPath, operation: outcome.operation, operationsApplied: args.operations.length, ...inspectDrawio(xml, false) }
    },
  }))
  register(ctx, defineTool({
    name: 'diagram_write',
    description: 'Write a complete Draw.io mxfile or mxGraphModel XML document: a new diagram, or one drawn again from scratch. Change an existing diagram with diagram_edit. An existing file is replaced only if it has not changed since this conversation last inspected, edited or wrote it: the user may change it on the canvas. The document is validated and saved as uncompressed XML. Orthogonal edges between shapes without bends of their own are routed around the other shapes when written; shapes never move. Create .drawio files with this tool, not with a generic file writer, which skips validation and routing.',
    parameters: { path: pathParameter, xml: { type: 'string', required: true } },
    output,
    async execute(args, exec) {
      assertDrawioPath(args.path)
      const policy = await resolvePolicy(ctx, 'diagram_write', args, exec)
      const { target } = await diagramTarget(ctx, exec, args.path)
      const xml = await figure.route(normalizeDrawio(args.xml), exec.signal)
      // A file gone since, moved away or deleted, is written anew.
      const version = await ctx.fs.stat(target, exec.signal) && known(exec, target.targetKey)
      const outcome = await writeDiagram(ctx, target, xml, args, exec, policy, version ? { kind: 'replaceIfVersion', version } : { kind: 'createIfAbsent' })
      versions(exec).set(target.targetKey, { version: outcome.version })
      return { path: target.displayPath, operation: outcome.operation, ...inspectDrawio(xml, false) }
    },
  }))
}

async function serveCanvasApi(ctx, req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.end()
    return
  }
  if (req.method !== 'POST') return respondJson(res, 405, { ok: false, error: { message: 'Method Not Allowed' } })
  try {
    const pathname = new URL(req.url || '/', 'http://dsh.internal').pathname
    const method = pathname.slice('/dsh-diagram/api/'.length)
    if (!['stat', 'read', 'write', 'save-image'].includes(method)) return respondJson(res, 404, { ok: false, error: { message: 'Unknown Draw.io operation.' } })
    const payload = await readJsonBody(req)

    if (method === 'save-image') {
      // The workspace target is SVG-only: DSH's filesystem service writes text,
      // with no binary seam, so a raster export has no faithful landing place.
      // PNG and XML-PNG are exported through the browser instead.
      const markup = svgMarkupOf(payload.data)
      if (markup === null || !isSvgMarkup(markup)) throw new Error('Only an SVG export can be saved to the workspace.')
      const svg = markup.trim()
      const bytes = Buffer.byteLength(svg)
      if (bytes > MAX_DIAGRAM_BYTES) throw new Error('SVG data is too large to save safely.')
      const target = await resolveCanvasTarget(ctx, payload.cwd, payload.path, true)
      const sandboxPolicy = { mode: 'workspace-write', workspaceRoot: payload.cwd }
      const outcome = await ctx.fs.writeText(target, svg, { kind: 'replace' }, undefined, sandboxPolicy)
      ctx.emit?.('fs/observed', target, { kind: 'present', version: outcome?.version }, undefined)
      return respondJson(res, 200, { ok: true, value: { path: target.displayPath ?? payload.path, bytes } })
    }

    const target = await resolveCanvasTarget(ctx, payload.cwd, payload.path)
    const info = await ctx.fs.stat(target)
    if (!info || info.type !== 'file') throw new Error('Draw.io file was not found.')
    if (Number(info.size) > MAX_DIAGRAM_BYTES) throw new Error('Draw.io file is too large to open safely.')
    if (method === 'stat') return respondJson(res, 200, { ok: true, value: { version: info.version, size: Number(info.size), mtime: info.mtime } })
    if (method === 'read') {
      // The canvas gets the file as the tools parse it: one they cannot parse (half written, say) is not loaded, and
      // one they can is passed on in a form draw.io opens too. Otherwise the canvas would keep the old drawing and
      // write it over the file at the next edit.
      const { text, version } = await readSteadily(ctx, target)
      // The file may have grown past the limit after the size was checked above.
      if (Buffer.byteLength(text) > MAX_DIAGRAM_BYTES) throw new Error('Draw.io file is too large to open safely.')
      return respondJson(res, 200, { ok: true, value: { content: normalizeDrawio(text), version } })
    }
    if (typeof payload.content !== 'string' || Buffer.byteLength(payload.content) > MAX_DIAGRAM_BYTES) throw new Error('Draw.io content is too large to save safely.')
    // A version the file no longer has, here or when the file service writes: the canvas asks the user which to keep.
    const conflict = version => respondJson(res, 409, { ok: false, version, error: { message: 'File has been modified by an external process or agent.' } })
    if (payload.version !== undefined && info.version !== undefined && String(payload.version) !== String(info.version)) return conflict(info.version)
    const xml = normalizeDrawio(payload.content)
    const sandboxPolicy = { mode: 'workspace-write', workspaceRoot: payload.cwd }
    try {
      const outcome = await ctx.fs.writeText(target, xml, { kind: 'replaceIfVersion', version: payload.version ?? info.version }, undefined, sandboxPolicy)
      return respondJson(res, 200, { ok: true, value: { ok: true, version: outcome?.version ?? info.version } })
    } catch (error) {
      const now = error?.code === 'FS_STALE_VERSION' && await ctx.fs.stat(target)
      if (now?.type === 'file') return conflict(now.version)
      throw error
    }
  } catch (error) {
    return respondJson(res, 400, { ok: false, error: { message: String(error?.message || error).slice(0, 500) } })
  }
}

async function resolveCanvasTarget(ctx, cwd, path, allowSvgExport = false) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('A workspace is required.')
  if (allowSvgExport) {
    assertSvgExportPath(path)
  } else {
    assertDrawioPath(path)
  }
  const [root, target] = await Promise.all([ctx.fs.resolve(cwd), ctx.fs.resolve(path, { cwd })])
  if (!ctx.fs.contains(root, target)) throw new Error('File must stay inside the current workspace.')
  return target
}

function assertSvgExportPath(value) {
  if (typeof value !== 'string' || !/\.svg$/i.test(value)) throw new Error('path must end with .svg')
}

async function readJsonBody(req) {
  const declared = Number(req.headers?.['content-length'])
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw new Error('Request body is too large.')
  const chunks = []; let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_REQUEST_BYTES) throw new Error('Request body is too large.')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  const value = text ? JSON.parse(text) : {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Request body must be a JSON object.')
  return value
}

function respondJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

function register(ctx, tool) {
  ctx.effect(() => ctx.tools.register(tool))
}

async function readDiagram(ctx, requestedPath, exec) {
  assertDrawioPath(requestedPath)
  const { target } = await diagramTarget(ctx, exec, requestedPath)
  const { text, version } = await readSteadily(ctx, target, exec.signal)
  ctx.emit('fs/observed', target, { kind: 'present', version }, exec)
  return { target, text, version }
}

// The file may be saved while it is read: the text goes with its version only when that is the same after.
async function readSteadily(ctx, target, signal) {
  for (let tries = 1; ; tries++) {
    const info = await ctx.fs.stat(target, signal)
    if (!info) throw new Error(`Draw.io file not found: ${target.displayPath}`)
    if (info.type !== 'file') throw new Error(`Not a regular file: ${target.displayPath}`)
    const text = await ctx.fs.readText(target, signal)
    if ((await ctx.fs.stat(target, signal))?.version === info.version) return { text, version: info.version }
    if (tries === 3) throw new Error(`${target.displayPath} kept changing while it was read; read it again.`)
  }
}

async function resolvePolicy(ctx, toolName, args, exec) {
  const sandbox = ctx.get?.('sandbox')
  if (sandbox?.resolvePolicy) {
    try {
      return await sandbox.resolvePolicy(toolName, args, exec)
    } catch {}
  }
  const policyService = ctx.get?.('sandboxPolicy')
  if (policyService?.resolve) {
    try {
      return policyService.resolve({ ...(exec?.agent ? { session: exec.agent.session } : {}) })
    } catch {}
  }
  return undefined
}

async function writeDiagram(ctx, target, xml, args, exec, resolvedPolicy, guard) {
  const policy = resolvedPolicy ?? await resolvePolicy(ctx, 'write', args, exec)
  const current = await diagramTarget(ctx, exec, args.path)
  if (current.target.targetKey !== target.targetKey) throw new Error('画图路径已改变，请重试')
  if (policy?.mode === 'workspace-write' && policy.workspaceRoot !== undefined) {
    const allowed = await ctx.fs.resolve(policy.workspaceRoot, { cwd: ctx.fs.processPath(current.root), signal: exec.signal })
    if (!ctx.fs.contains(allowed, target)) throw new Error('画图路径超出允许写入的目录')
  }
  const outcome = await ctx.fs.writeText(target, xml, guard, exec.signal, policy).catch(error => {
    throw error?.code === 'FS_NOT_OBSERVED' || error?.code === 'FS_STALE_VERSION' ? unseen(target, error) : error
  })
  ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
  return outcome
}

function unseen(target, cause) {
  return new Error(`${target.displayPath} has changed since this conversation last inspected, edited or wrote it, or was not read here: the user may have changed it on the canvas. Read it with diagram_inspect, keep what the user changed, then change it.`, { cause })
}

function assertDrawioPath(value) {
  if (typeof value !== 'string' || !/\.drawio$/i.test(value)) throw new Error('path must end with .drawio')
}

async function serveRuntime(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    const prefix = '/dsh-diagram/runtime'
    const requested = decodeURIComponent(url.pathname.slice(prefix.length)).replace(/^[/\\]+/, '') || 'index.html'
    const candidate = normalize(join(runtimeRoot, requested))
    const rel = relative(runtimeRoot, candidate)
    if (rel.startsWith('..') || rel.includes(`..${sep}`)) return respond(res, 403, 'Forbidden')
    const info = await stat(candidate)
    if (!info.isFile()) return respond(res, 404, 'Not found')
    res.statusCode = 200
    res.setHeader('Content-Type', mimeType(candidate))
    res.setHeader('Content-Length', info.size)
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    res.setHeader('Content-Security-Policy', "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'")
    if (req.method === 'HEAD') return res.end()
    createReadStream(candidate).on('error', () => respond(res, 500, 'Read failed')).pipe(res)
  } catch {
    respond(res, 404, 'Not found')
  }
}

function respond(res, status, message) {
  if (res.headersSent) return res.end()
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(message)
}

function mimeType(path) {
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2' })[extname(path).toLowerCase()] || 'application/octet-stream'
}
