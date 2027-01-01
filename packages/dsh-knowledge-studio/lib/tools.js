import { defineTool } from '@deepseek-ai/dsh-tools'
import { sessionWorkspace, studioToolSources, studioWorkspace } from './workspace.js'

function renderJSON(tag, value) {
  return [{ type: 'text', text: `<${tag}>\n${JSON.stringify(value, null, 2)}\n</${tag}>` }]
}

export function installKnowledgeStudioTools(ctx, artifacts) {
  ctx.tools.register(defineTool({
    name: 'knowledge_studio_create_artifact',
    description: 'Generate and save a grounded Studio report, mindmap, quiz, flashcards, table, slides, audio or video using current workspace files. Only report success when status is completed. To fix or improve the SAME deliverable in this turn, including a completed file needing edits, pass its returned artifactId as retryArtifactId or reuse its targetKey. Prior versions remain saved and only the final version appears in recent artifacts. Use distinct targetKey values only when the user requests separate deliverables, never for revision numbers or title changes.',
    parameters: {
      kind: { type: 'string', required: true, enum: ['quiz', 'flashcards', 'report', 'mindmap', 'table', 'slides', 'audio', 'video'] },
      retryArtifactId: {type:'string',description:'ArtifactId from this turn to revise the same deliverable, whether its last attempt failed or completed. Keeps prior versions.'},
      targetKey: {type:'string',description:'Stable identity for a user-requested deliverable, unchanged across retries, title/focus changes and completed-file edits. Use different keys only for separate requested outputs, not v1/v2/v3.'},
      detail: { type: 'string', enum: ['auto', 'overview', 'detailed'], description: 'Mindmap only. Preserve 展开程度: 按材料决定 = auto, 简明概览 = overview, 深入展开 = detailed.' },
      count: { type: 'integer' },
      difficulty: { type: 'string', enum: ['easy', 'medium', 'hard'] },
      focus: { type: 'string' },
      sourceDirectory: { type: 'string', description: 'Copy the sourceDirectory identifier supplied by Studio exactly. Omit for the current directory. Never supply a filesystem path.' },
      pathPrefix: { type:'string',description:'Optional existing INPUT source file or directory relative to the current checkout or selected source directory. Omit or use an empty string to read its sources. This is NOT an output destination: saving to Studio does not mean pathPrefix="studio". Never invent a directory.' },
      template: { type:'string' },
      columns: { type:'string' },
      style: { type:'string' },
      delivery: { type:'string',enum:['presentation','reading'] },
      language: { type:'string' },
      audience: { type:'string' },
      narration: { type:'string', enum:['on','off'] },
      subtitles: { type:'string', enum:['on','off'] },
      provider: { type:'string' },
      voice: { type:'string' },
      voiceB: { type:'string' },
      speed: { type:'number' },
      aspect: { type:'string', enum:['16:9','9:16','1:1'] },
      bgm: { type:'string' },
      bgmVolume: { type:'number' },
      sceneSeconds: { type:'number' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        artifactId: { type: 'string', required: true }, status: { type: 'string', required: true },
        message: { type: 'string', required: true },
      } },
      render: (_args, value) => renderJSON('studio_artifact', value),
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      const owner = await sessionWorkspace(ctx.workspaceRegistry, session?.id, session?.header?.cwd)
      const workspace = studioWorkspace(ctx.workspaceRegistry, owner, args.sourceDirectory)
      if (!workspace) throw new Error('This tool requires a DSH session attached to a workspace')
      const parameters = await studioToolSources(ctx, exec, workspace, args)
      const artifact = await artifacts.start(workspace, args.kind, parameters, session.id, exec.signal, exec)
      const result = await artifacts.wait(artifact.id)
      const retry=result.lifecycle?.state==='open'?` 本轮继续修正或完善同一成果（包括已生成的文件）时，保留 kind=${result.kind}，传 retryArtifactId="${result.id}" 或沿用原 targetKey；不要给修订版本另起 targetKey。中间版本会保留在历史中，成果区在轮末仅展示最终版本。`:''
      const pptx=result.exports?.find(file=>file.format==='pptx')
      const pages=pptx?.pageCount?` 实际 PPTX 为 ${pptx.pageCount} 页。${pptx.adaptations?.length?'已按可读空间自动换行或续页，保留完整内容。':''}`:''
      const items=result.content?.questions??result.content?.cards
      const count=result.status==='completed'&&items?` 实际生成 ${items.length} ${result.kind==='quiz'?'道题目':'张卡片'}${items.length<result.parameters.count?`（请求 ${result.parameters.count}）`:''}。`:''
      return { artifactId: result.id, status: result.status, message: (result.message || '成果已保存在 Studio 右栏，可答题、翻卡和继续追问。')+pages+count+retry }
    },
    presentCall: args => ({ card: 'generic', title: `Studio · ${args.kind}`, kind: 'read' }),
  }))
}
