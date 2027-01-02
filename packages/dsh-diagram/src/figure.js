// What a model needs to see a figure it drew and hand it over: a check of the
// page as draw.io draws it, sized for what the figure is for, with a preview for
// a model that takes images; exports into the workspace; and edges routed around
// shapes before the diagram tools write a file. All run the package's draw.io in
// a background browser.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { diagramRoot, workspaceFile, writeWhole } from './files.js'
import { PURPOSES } from './purposes.js'
import { createRenderer } from './renderer.js'
import { pageCount, pageDrawio, withPage } from './xml.js'

const EXPORTS = { png: 'xmlpng', svg: 'xmlsvg', pdf: 'svg' }
const pathParameter = { type: 'string', required: true, description: '工作区里的 .drawio 文件路径' }
const pageParameter = { oneOf: [{ type: 'string' }, { type: 'number' }], description: '页名、页 id 或从 0 开始的序号；默认第一页' }
const IMAGE = {
  type: 'object', additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true }, bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true }, height: { type: 'integer', required: true },
  },
}
const SHOWN_ISSUES = 30

function checkText({ path, page, purpose, width, height, smallestPt, issues, unlisted = 0 }) {
  const target = PURPOSES[purpose]
  const size = `${path}（${page}）图宽 ${width} px、高 ${height} px` + (smallestPt === undefined ? '' : `，按${target.label}（宽 ${target.mm} mm）排版时最小字号 ${smallestPt} pt`)
  if (!issues.length) return `${size}。\n检查没有发现问题。`
  const more = unlisted ? `\n- 另有 ${unlisted} 处没列出，改完再检查` : ''
  return `${size}。\n检查发现 ${issues.length + unlisted} 处问题，请用 diagram_edit 改好后再检查：\n${issues.map(issue => `- ${issue.message}`).join('\n')}${more}`
}

// Exports follow the session's permission mode as other workspace writes do:
// free in full access, inside the allowed root in workspace-write, else asked.
async function decideWrite(ctx, exec, next) {
  const checkout = await diagramRoot(ctx, exec, true).catch(() => undefined)
  if (!checkout) return { kind: 'deny', reason: 'Diagram exports need a local session workspace' }
  const session = exec.agent.session
  const resolver = ctx.get('sandboxPolicy'), presets = ctx.get('permissionPresets')
  if (!resolver && !presets) return next()
  const policy = resolver ? resolver.resolve({ session }) : { mode: presets.current(session) }
  if (policy?.mode === 'danger-full-access') return next()
  if (policy?.mode === 'workspace-write') {
    if (policy.workspaceRoot !== undefined) {
      const { root, options } = checkout
      const allowed = await ctx.fs.resolve(policy.workspaceRoot, options)
      if (!ctx.fs.contains(allowed, root)) return { kind: 'deny', reason: 'The workspace is outside the allowed write root' }
    }
    return next()
  }
  // The card names the file and whether one there is replaced. Arguments the tool will refuse, with its own error,
  // leave the general card.
  const args = exec.arguments ?? {}
  const file = typeof args.path === 'string' && typeof args.format === 'string'
    ? await workspaceFile(ctx, exec, exportPath(args), `.${args.format}`).catch(() => undefined) : undefined
  if (!file) {
    const reason = 'Export this diagram into the current workspace'
    return { kind: 'ask', reason, displayReason: { en: reason, zh: '允许把这张图导出到当前工作区' } }
  }
  const replaces = await lstat(file.absolute).then(() => true, error => error.code !== 'ENOENT')
  const path = checkout.options.cwd === session.header.cwd ? file.relative : file.absolute
  const reason = `Export this diagram as ${path}${replaces ? ', replacing the file there' : ''}`
  return { kind: 'ask', reason, displayReason: { en: reason, zh: `允许把这张图导出为 ${path}${replaces ? '，替换已有的同名文件' : ''}` } }
}

const exportPath = args => args.output ?? args.path.replace(/\.drawio$/i, `.${args.format}`)

// Whether the calling model takes images, so a preview of the figure can go back to it.
async function seesImages(ctx, exec) {
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider, model = routed?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || !llm || !ctx.get('attachments')?.imageLimits.mediaTypes.includes('image/png')) return false
  return (await llm.resolveModelInfo(provider, model, exec.signal)).inputModalities?.includes('image') ?? false
}

/**
 * @param readDiagram - reads a .drawio file of the calling session, as the other diagram tools do.
 * @returns route, which gives a file with the edges of each page routed (host/route.js): only of the pages whose
 *   zero-based indexes it is given, when it is given them; none for an empty list.
 */
export function applyFigure(ctx, readDiagram) {
  const renderer = createRenderer({
    drawio: fileURLToPath(new URL('../vendor/drawio/', import.meta.url)),
    host: fileURLToPath(new URL('./host/', import.meta.url)),
    executablePath: process.env.DSH_MEDIA_BROWSER || undefined,
  })
  ctx.effect(() => () => renderer.close())
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'diagram_export') return decideWrite(ctx, exec, next)
    if (exec.name === 'diagram_write' || exec.name === 'diagram_edit') {
      // Bind relative paths before a downstream policy can suspend for approval.
      const checkout = await diagramRoot(ctx, exec, true).catch(() => undefined)
      if (!checkout) return { kind: 'deny', reason: 'Diagram writes need a local session workspace' }
    }
    return next()
  })
  const present = (action, kind) => args => ({ card: 'generic', title: `${action} ${args.path}`, kind, locations: [{ path: args.path }] })
  const page = async (args, exec) => {
    const { text, target } = await readDiagram(ctx, args.path, exec)
    return { target, ...pageDrawio(text, args.page) }
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'diagram_check',
    description: '按 draw.io 实际画出来的样子检查 .drawio 图的一页：图形重叠、文字超出图形或压住别的东西、连线穿过图形或文字、连线重合、超出容器，以及按用途排版后字号是否太小。模型能看图时附带预览图。画完或改完都要检查，有问题用 diagram_edit 改，再检查。',
    parameters: {
      path: pathParameter,
      purpose: {
        type: 'string', enum: Object.keys(PURPOSES), required: true,
        description: '图的用途，决定字号检查：slide 16:9 幻灯片，document Word 文档正文（版心 160 mm），paper-single 论文单栏（85 mm），paper-double 论文双栏（180 mm），free 不限尺寸、只查版面。',
      },
      page: pageParameter,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          path: { type: 'string', required: true }, page: { type: 'string', required: true }, purpose: { type: 'string', required: true },
          width: { type: 'number', required: true }, height: { type: 'number', required: true }, smallestPt: { type: 'number' },
          unlisted: { type: 'integer' },
          issues: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { type: { type: 'string', required: true }, message: { type: 'string', required: true } } } },
          preview: IMAGE,
        },
      },
      render: (_, value) => [{ type: 'text', text: checkText(value) }, ...value.preview ? [{ type: 'image', attachment: value.preview }] : []],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { target, name, xml } = await page(args, exec)
      const preview = await seesImages(ctx, exec)
      const { check, exports } = await renderer.render({ xml, check: { target: PURPOSES[args.purpose] }, exports: preview ? [{ format: 'png', scale: 1 }] : [] }, exec.signal)
      const image = preview && await ctx.get('attachments').saveImage({ data: Buffer.from(exports[0].base64, 'base64'), mediaType: 'image/png', name: `${name}.png` })
      return {
        path: target.displayPath, page: name, purpose: args.purpose, ...check, issues: check.issues.slice(0, SHOWN_ISSUES),
        ...check.issues.length > SHOWN_ISSUES && { unlisted: check.issues.length - SHOWN_ISSUES },
        ...image && { preview: { attachmentId: image.attachmentId, mediaType: image.mediaType, bytes: image.bytes, width: image.width, height: image.height } },
      }
    },
    presentCall: present('检查图', 'read'),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'diagram_export',
    description: '把 .drawio 图的一页导出到工作区：PNG（插进 Word、PPT 用这个）、SVG（网页用；文字是 HTML，Word 显示不出）或 PDF（LaTeX 用，嵌入字体）。PNG 和 SVG 里嵌着这一页的源数据，以后还能用 draw.io 打开编辑。已有的同名文件会被替换。',
    parameters: {
      path: pathParameter,
      format: { type: 'string', enum: Object.keys(EXPORTS), required: true },
      output: { type: 'string', description: '导出文件路径，扩展名要和 format 一致；默认和 .drawio 同名' },
      page: pageParameter,
      scale: { type: 'number', description: 'PNG 的放大倍数，0.5 到 4，默认 2' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true }, bytes: { type: 'integer', required: true }, width: { type: 'integer' }, height: { type: 'integer' } } },
      // The size in pixels too: without it the model opens the picture to learn it.
      render: (_, value) => [{ type: 'text', text: `已导出 ${value.path}（${value.width === undefined ? '' : `${value.width}×${value.height} 像素，`}${value.bytes} 字节）` }],
    },
    async execute(args, exec) {
      const scale = args.format === 'png' ? args.scale ?? 2 : 1
      if (!(scale >= 0.5 && scale <= 4)) throw new Error('scale 要在 0.5 到 4 之间')
      const { xml } = await page(args, exec)
      const path = exportPath(args), extension = `.${args.format}`
      const checked = await workspaceFile(ctx, exec, path, extension)
      const { exports: [exported] } = await renderer.render({ xml, exports: [{ format: EXPORTS[args.format], scale }] }, exec.signal)
      const data = args.format === 'pdf' ? Buffer.from(await renderer.pdf(exported.text, exported.width, exported.height, exec.signal))
        : exported.base64 === undefined ? Buffer.from(exported.text) : Buffer.from(exported.base64, 'base64')
      // Resolved again just before writing, as DSH's own writes are: a directory swapped for a link while
      // rendering cannot take the file outside the workspace.
      const output = await workspaceFile(ctx, exec, path, extension)
      if (output.absolute !== checked.absolute) throw new Error('导出路径已改变，请重试')
      await writeWhole(output, data, exec.signal)
      // A PNG's size is in its header; an SVG's is what draw.io drew.
      const size = args.format === 'png' ? { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
        : args.format === 'svg' ? { width: Math.round(exported.width), height: Math.round(exported.height) } : {}
      return { path: output.relative, bytes: data.length, ...size }
    },
    presentCall: present('导出图', 'edit'),
  })))

  return {
    // With pages, only the pages of those indexes: the others keep their lines as they are.
    async route(xml, signal, pages) {
      let routed = xml
      for (let index = 0; index < pageCount(xml); index++) {
        if (pages && !pages.includes(index)) continue
        const page = pageDrawio(routed, index)
        if (page.edges) routed = withPage(routed, index, (await renderer.render({ xml: page.xml, route: true }, signal)).xml)
      }
      return routed
    },
  }
}
