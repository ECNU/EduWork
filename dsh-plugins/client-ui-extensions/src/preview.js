// Self-contained illustrations. Only the fixed, localized labels below enter the SVG.
const blue = '#536bd8', purple = '#765acb', ink = '#354158', muted = '#cdd5e4'
const pale = '#edf1ff', lilac = '#f2edff', border = '#dfe4ef'
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const box = (x, y, w, h, fill = 'white', r = 9, stroke = 'none') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}"/>`
const line = (d, stroke = blue, width = 2.5) =>
  `<path d="${d}" stroke="${stroke}" stroke-width="${width}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
const label = (x, y, text, fill = ink, size = 17) =>
  `<text x="${x}" y="${y}" fill="${fill}" text-anchor="middle" font-size="${size}" font-weight="500">${escape(text)}</text>`
const tag = (x, y, w, text, color = blue, background = pale) =>
  box(x, y, w, 38, background) + label(x + w / 2, y + 25, text, color)
const lines = (x, y, w) => box(x, y, w, 7, muted) + box(x, y + 17, w * .7, 7, border)
const bubble = (x, y, w) => box(x, y, w, 50, pale, 13) + lines(x + 15, y + 13, w - 30)

function diagram(t) {
  const handles = [186, 294].flatMap(x => [81, 119].map(y => box(x - 3, y - 3, 6, 6, 'white', 1, blue)))
  return '<defs><pattern id="grid" width="15" height="15" patternUnits="userSpaceOnUse"><circle cx="6" cy="5" r="1" fill="#dee4ef"/></pattern></defs>' +
    box(30, 60, 420, 183, 'url(#grid)') +
    line('M133 150H159V100H184M159 150V200H184M294 100H320V200H294M320 150H345', '#96a7dc', 2) +
    line('M177 95l6 5-6 5M177 195l6 5-6 5M338 145l6 5-6 5', blue, 2) +
    tag(45, 131, 88, t('选题', 'Topic')) +
    box(186, 81, 108, 38, 'white', 1, blue) + label(240, 106, t('查阅文献', 'Literature')) + handles.join('') +
    tag(186, 181, 108, t('分析数据', 'Analysis'), purple, lilac) +
    tag(347, 131, 88, t('报告', 'Report'), 'white', blue)
}

const scenes = new Map([
  ['diagram', ['在侧栏编辑流程图', 'Edit a flowchart in the sidebar', diagram]],
  ['message-edit', ['编辑已发消息', 'Edit a sent message', t =>
    bubble(200, 74, 220) + box(58, 144, 364, 76, 'white', 12, blue) +
    label(160, 188, t('补充一个例子', 'Add an example')) + line('M243 168v26', blue, 2) +
    box(366, 163, 38, 38, blue, 19) + line('M385 191v-18m-7 7 7-7 7 7', 'white')]],
  ['annotation', ['给选中文字加批注', 'Annotate selected text', t =>
    lines(63, 83, 336) + box(60, 120, 133, 30, '#fff0b8', 5) + label(126, 141, t('实验方法', 'Methods')) +
    lines(204, 124, 203) + lines(63, 171, 120) + line('M162 150v12q0 22 22 22h28', '#d6aa54') +
    tag(211, 165, 202, t('补充样本量', 'Add sample size'), purple, lilac)]],
  ['side-chat', ['从回复展开侧聊', 'Start a side chat from a reply', t =>
    bubble(87, 79, 140) + lines(51, 149, 167) + lines(51, 190, 116) + line('M246 61v182', border, 1.5) +
    line('M181 170h40q12 0 12-12v-41q0-12 12-12h24m-7-7 7 7-7 7') +
    label(322, 111, t('侧聊', 'Side chat'), purple) + bubble(286, 129, 144) + lines(266, 194, 140)]],
  ['literature', ['检索学术文献', 'Search academic papers', () =>
    box(55, 76, 370, 40, 'white', 10, blue) + line('M86 95a8 8 0 1 1-16 0 8 8 0 1 1 16 0m-2 6 6 6') +
    box(107, 92, 165, 7, border) + tag(55, 132, 91, 'arXiv') + lines(164, 139, 246) +
    tag(55, 183, 91, 'DBLP', purple, lilac) + lines(164, 190, 207)]],
  ['mail', ['查看邮件', 'Read a message', t =>
    label(105, 96, t('收件箱', 'Inbox')) + bubble(49, 111, 145) + lines(64, 180, 101) +
    line('M211 60v183', border, 1.5) + box(241, 88, 51, 37, pale, 6, blue) +
    line('M242 91l24 18 25-18') + box(307, 101, 94, 9, muted) + lines(241, 146, 174) + lines(241, 185, 139)]],
  ['verymath', ['数学论文依赖图', 'Mathematical dependencies', t =>
    line('M176 101h42v99h-42m42-50h63m-8-7 8 7-8 7', '#96a7dc') +
    tag(54, 82, 122, t('引理 1', 'Lemma 1')) + tag(54, 181, 122, t('引理 2', 'Lemma 2')) +
    tag(283, 131, 133, t('定理', 'Theorem'), purple, lilac)]],
  ['auto-approval', ['待确认的申请', 'Request awaiting review', t =>
    box(62, 85, 355, 124, 'white', 12, border) + line('M104 110l20 8v14q0 20-20 29-20-9-20-29v-14z') +
    line('M104 124v11m0 8v1', purple, 4) + label(261, 125, t('需要你的确认', 'Review requested')) +
    lines(164, 142, 215) + box(164, 179, 102, 7, border)]],
  ['external-agents', ['委派给外部智能体', 'Delegate to an external agent', t =>
    bubble(201, 77, 217) + line('M239 127v29q0 20-20 20h-29m8-8-8 8 8 8') +
    tag(55, 157, 125, 'Codex', purple, lilac) + tag(266, 157, 146, t('委派任务', 'Delegate'))]],
  ['remote-access', ['在本机确认配对', 'Approve pairing locally', t =>
    box(58, 83, 203, 116, pale, 9, blue) + line('M159 200v14m-28 0h56') +
    label(159, 147, t('确认配对', 'Pair device'), blue) + line('M275 141h49m-7-7 7 7-7 7m-35-14-7 7 7 7', muted) +
    box(339, 78, 78, 133, lilac, 14, purple) + line('M367 199h22', purple, 3) + lines(351, 104, 53)]],
].map(([id, scene]) => ['@eduwork/dsh-' + id, scene]))

const captions = {
  diagram: ['让智能体画出研究流程，再用 draw.io 调整细节。', 'Draft a research flowchart with the agent, then refine it in draw.io.'],
  'message-edit': ['从修改处重新开始，原会话保留在归档中。', 'Restart from the edit and keep the original conversation in the archive.'],
  annotation: ['选中原文提出修改意见，随下一条消息发送。', 'Send feedback on a selected passage with your next message.'],
  'side-chat': ['单独追问一个细节，保留主对话的思路。', 'Explore one detail without interrupting the main conversation.'],
  literature: ['用同一个问题查找不同来源的研究。', 'Find research on the same question across multiple sources.'],
  mail: ['连接邮箱后，按授权查看邮件内容。', 'Connect a mailbox and review messages with your permission.'],
  verymath: ['沿着引理和定理之间的关系梳理论证。', 'Trace how lemmas support a theorem.'],
  'auto-approval': ['自动审批拿不准时，交给你确认。', 'Review requests the decision service cannot resolve.'],
  'external-agents': ['从当前对话向本机智能体分配任务。', 'Assign work to a local agent from the current conversation.'],
  'remote-access': ['在设置中开启连接，再确认新设备。', 'Enable the connection in settings, then approve the new device.'],
}

export function preview(packageName, language) {
  const scene = scenes.get(packageName)
  if (!scene) return undefined
  const t = (zh, en) => language === 'en' ? en : zh
  const [zh, en, draw] = scene
  const alt = t(zh, en)
  const caption = t(...captions[packageName.slice('@eduwork/dsh-'.length)])
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270" font-family="sans-serif">' +
    box(0, 0, 480, 270, '#f4f6fc', 0) +
    '<text x="24" y="47" fill="#202b49" font-size="19" font-weight="500">' + escape(alt) + '</text>' +
    '<text x="24" y="68" fill="#7886a4" font-size="10.5">' + escape(caption) + '</text>' +
    box(24, 91, 432, 154, '#e6eaf3', 10) + box(24, 88, 432, 154, 'white', 10, border) +
    '<g transform="translate(43.2 40) scale(.82)">' + draw(t) + '</g></svg>'
  return { src: 'data:image/svg+xml,' + encodeURIComponent(svg), alt }
}
