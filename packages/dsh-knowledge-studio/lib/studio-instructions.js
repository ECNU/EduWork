const canonical=value=>value===true?'on':value===false?'off':String(value)

/** Keep the form and its generated request in sync, including hidden defaults. */
export function parameterVisible(parameter,values={}) {
  return (!parameter.when||Object.entries(parameter.when).every(([key,value])=>canonical(values[key])===canonical(value)))
    &&(!parameter.whenNot||Object.entries(parameter.whenNot).every(([key,value])=>canonical(values[key])!==canonical(value)))
    &&(!parameter.whenNonempty||Boolean(values[parameter.whenNonempty]))
}

/** Human-readable Studio request; only options relevant to this capability. */
export function artifactRequest(capability,parameters={}) {
  const lines=[]
  if (parameters.sourceDirectory) lines.push(`调用工具时原样传入 sourceDirectory="${parameters.sourceDirectory}"，仅使用选定的资料目录。`)
  for(const parameter of capability.parameters||[]) {
    const value=parameters[parameter.id]
    if (parameter.id === 'sourceDirectory') continue
    if(value==null||!parameterVisible(parameter,parameters))continue
    const option=parameter.options?.find(option=>canonical(option.value)===canonical(value)&&parameterVisible(option,parameters))
    // Empty selections can be explicit choices (e.g. music off); blank text is optional.
    if(value===''&&!option)continue
    lines.push(`${parameter.label}：${option?.label||String(value)}`)
  }
  return `请基于当前工作区生成${capability.title}，并将成果保存在 Studio。${lines.length?'\n\n'+lines.join('\n'):''}\n\n按 knowledge-studio 技能创建并登记成果，完成后确认其出现在 Studio 最近成果中。保留可核验的资料来源。资料不足时请明确说明。直接使用工作区原始资料。`
}

export function studioInstructions(kind,parameters={}) {
  switch(kind) {
    case 'mindmap':return `生成围绕一个中心主题的思维导图。按材料组织${parameters.detail==='overview'?'2～3':parameters.detail==='detailed'?'3～4':'2～4'}层。${parameters.detail==='overview'?'只选主要概念，概览也要解释末级知识点。':'教材或复习资料优先按章、主题、具体知识点逐级展开，重点辨析易混概念，不要只列目录。'}资料少可更浅，不硬凑节点数。仅一个根节点，其 parentId 为空；其他节点的 parentId 指向真实父节点。label 用简练短语。每个末级知识点都用 body 写一至两句说明其含义、条件或区别，不能照抄标题。每个知识点的 evidenceIds 必须指向直接支持说明的材料片段。只有标题、目录或证据不足时略去该知识点，不猜页码，页码由系统从来源中读取。材料只是节选，不宣称覆盖全文。`
    case 'report':return `生成${{briefing:'简报',faq:'问答报告','study-guide':'学习指南',custom:'自定义报告'}[parameters.template]||'报告'}。sections.body 使用 Markdown。`
    case 'table':return `生成资料整理表。${parameters.columns?'需要的列：'+parameters.columns+'。':''}当前 cells 为原始文本，不支持计算公式；需要计算型工作簿时使用 office_spreadsheet。`
    case 'slides':return `生成 ${parameters.count||6} 页演示文稿，主题为 ${parameters.theme||'modern-clean'}，用途为${parameters.delivery==='reading'?'独立阅读':'现场讲述'}。使用共享语义字段，完整讲者备注写入 notes。输出格式中的版式是示例，不要求照搬页数与次序。`
    case 'audio':return `生成${{narration:'单人讲解',dialogue:'双人深入探讨',critique:'评论分析',debate:'双方辩论'}[parameters.style]||'讲解'}，讲述者字段使用 A 或 B。`
    case 'video':return `生成 ${parameters.count||6} 个场景的视频分镜。配音：${parameters.narration===false||parameters.narration==='off'?'关闭':'开启'}。scenes 使用 heading、bullets 和 narration 字段。`
    default:throw new Error('Unknown Studio content kind')
  }
}
