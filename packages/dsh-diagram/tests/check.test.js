// The renderer with the vendored draw.io in a real Chromium: DSH_MEDIA_BROWSER
// when set, else an installed Chrome or Edge, as the plugin finds one.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { inflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { PURPOSES } from '../src/purposes.js'
import { createRenderer } from '../src/renderer.js'
import { editDrawio, pageDrawio } from '../src/xml.js'

// A renderer that lists each browser it launches, to make one go away under it.
const counted = (browsers, host = fileURLToPath(new URL('../src/host/', import.meta.url))) => createRenderer({
  drawio: fileURLToPath(new URL('../vendor/drawio/', import.meta.url)),
  host,
  executablePath: process.env.DSH_MEDIA_BROWSER || undefined,
  load: async () => {
    const { chromium } = await import('playwright-core')
    return { chromium: { launch: async options => { const browser = await chromium.launch(options); browsers.push(browser); return browser } } }
  },
})
const browsers = []
const renderer = counted(browsers)
after(() => renderer.close())

const shape = (id, label, x, y, style = 'rounded=1;whiteSpace=wrap;html=1;', w = 100, h = 40, parent = '1') =>
  `<mxCell id="${id}" value="${label}" style="${style}" vertex="1" parent="${parent}"><mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry"/></mxCell>`
const box = (id, label, x, y) => shape(id, label, x, y)
const edge = (id, source, target, { label = '', style = '', points = [] } = {}) =>
  `<mxCell id="${id}" value="${label}" style="edgeStyle=orthogonalEdgeStyle;html=1;${style}" edge="1" parent="1" source="${source}" target="${target}"><mxGeometry relative="1" as="geometry">${points.length ? `<Array as="points">${points.map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join('')}</Array>` : ''}</mxGeometry></mxCell>`
const below = 'html=1;verticalLabelPosition=bottom;verticalAlign=top;'
const icon = (id, label, x, y, place = below) => shape(id, label, x, y, `shape=mxgraph.networks.switch;${place}`, 50, 50)
const page = cells => pageDrawio(`<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel>`).xml
const check = async (cells, purpose = 'free') => (await renderer.render({ xml: page(cells), check: { target: PURPOSES[purpose] } })).check
const types = async cells => (await check(cells)).issues.map(issue => issue.type)

test('a tidy figure has nothing to fix, and its size is what draw.io draws', async () => {
  const flow = await check([box('a', '提出问题', 0, 0), box('b', '设计实验', 0, 100), shape('c', '通过？', 0, 200, 'rhombus;whiteSpace=wrap;html=1;', 100, 60), edge('ab', 'a', 'b'), edge('bc', 'b', 'c', { label: '完成' })], 'paper-single')
  assert.deepEqual(flow.issues, [])
  assert.deepEqual([flow.width, flow.height], [102, 262], 'the shapes and their outlines')
  assert.equal(flow.smallestPt, 9)
})

test('shapes on top of each other are named with the numbers to change, unless one frames the other', async () => {
  const { issues } = await check([box('a', 'A', 0, 0), box('b', 'B', 50, 20)])
  assert.deepEqual(issues, [{ type: 'overlap', message: '「A」(a)（x 0，y 0，宽 100，高 40） 和 「B」(b)（x 50，y 20，宽 100，高 40） 重叠' }])
  assert.deepEqual(await types([shape('frame', '', -20, -20, 'rounded=0;html=1;fillColor=#f5f5f5;', 300, 200), box('a', 'A', 0, 0), box('b', 'B', 150, 100)]), [])
  // Boxes that cross where the shapes drawn do not: rhombi side by side, turned shapes.
  const rhombus = (id, x, y) => shape(id, '', x, y, 'rhombus;html=1;', 100, 60)
  assert.deepEqual(await types([rhombus('p', 0, 0), rhombus('q', 70, 40)]), [])
  const turned = (id, label, y) => shape(id, label, 0, y, 'rounded=0;whiteSpace=wrap;html=1;rotation=45;', 120, 40)
  assert.deepEqual(await types([turned('t1', 'Label', 0), turned('t2', '', 65)]), [])
  assert.deepEqual(await types([turned('t1', '', 0), turned('t2', '', 20)]), ['overlap'])
  const group = shape('g', '实验组', 0, 0, 'swimlane;html=1;startSize=30;', 200, 120)
  assert.deepEqual(await types([group, shape('in', 'In', 20, 50, 'html=1;', 100, 40, 'g')]), [])
  assert.deepEqual((await check([group, shape('top', 'Top', 50, 0, 'html=1;', 100, 40, 'g')])).issues.map(issue => issue.message),
    ['「Top」(top)（x 50，y 0，宽 100，高 40） 挡住了 「实验组」(g) 的标题：把它挪开'])
  assert.deepEqual(await check([group, shape('out', 'Out', 150, 50, 'html=1;', 100, 40, 'g')]).then(c => c.issues.map(i => i.message)),
    ['「Out」(out)（x 150，y 50，宽 100，高 40） 超出所在的容器 「实验组」(g)（宽 200，高 120；容器里的坐标从容器左上角算）'])
})

test('text that leaves its shape is found against the shape drawn, a rhombus included', async () => {
  assert.deepEqual(await types([shape('t', '这一段文字远远超过方框能放下的宽度', 0, 0, 'rounded=1;whiteSpace=nowrap;html=1;')]), ['text'])
  assert.deepEqual(await types([shape('t', '第一行&lt;br&gt;第二行&lt;br&gt;第三行&lt;br&gt;第四行', 0, 0, 'rounded=1;whiteSpace=wrap;html=1;')]), ['text'])
  assert.deepEqual(await types([shape('d', '同意？', 0, 0, 'rhombus;whiteSpace=wrap;html=1;', 120, 80)]), [])
  // Fits the rhombus's box, not the rhombus.
  assert.deepEqual(await types([shape('d', '直属主管审批是否同意', 0, 0, 'rhombus;whiteSpace=nowrap;html=1;', 140, 40)]), ['text'])
  assert.deepEqual(await types([shape('g', '一个比容器宽得多的容器标题文字', 0, 0, 'swimlane;whiteSpace=nowrap;html=1;startSize=30;', 120, 100), shape('in', 'In', 10, 40, 'html=1;', 60, 30, 'g')]), ['text'])
})

test('text beside or below a shape takes room of its own and is not folded at the shape', async () => {
  assert.deepEqual(await types([icon('gpu', 'GPU 服务器集群（4 台）', 0, 0)]), [])
  const { issues } = await check([icon('fw', '防火墙', 0, 0), icon('core', '核心交换机', 0, 60), icon('nas', 'NAS 存储设备', 0, 200), icon('gpu', 'GPU 服务器集群', 60, 200)])
  assert.deepEqual(issues.map(issue => issue.message), ['「防火墙」(fw) 的文字压住了 「核心交换机」(core)（x 0，y 60，宽 50，高 50）', '「NAS 存储设备」(nas) 的文字和「GPU 服务器集群」(gpu) 的文字叠在一起'])
  assert.deepEqual((await check([icon('fw', '出口防火墙', 0, 0, below + 'whiteSpace=wrap;')])).issues.map(issue => issue.message),
    ['「出口防火墙」(fw) 在图形外的文字被折成 2 行：去掉 whiteSpace=wrap，或设更大的 labelWidth'])
  assert.deepEqual(await types([icon('fw', '出口防火墙', 0, 0, below + 'whiteSpace=wrap;labelWidth=120;')]), [])
  // Paragraphs of an HTML label are lines of their own, wrapped or not.
  const paragraphs = '&lt;div&gt;核心&lt;/div&gt;&lt;div&gt;交换机&lt;/div&gt;'
  assert.deepEqual(await types([icon('two', paragraphs, 0, 0)]), [])
  assert.deepEqual(await types([icon('two', paragraphs, 0, 0, below + 'whiteSpace=wrap;')]), [])
  // Pieces of one line of rich text, turned a quarter round, are still one line.
  const rich = (turn = '') => shape('r', '&lt;b&gt;First&lt;/b&gt; Second', 0, 0, below + `whiteSpace=wrap;labelWidth=200;${turn}`, 140, 50)
  assert.deepEqual(await types([rich()]), [])
  assert.deepEqual(await types([rich('rotation=90;')]), [])
})

test('lines through shapes and text are found on the path draw.io drew', async () => {
  const through = await check([box('s', 'S', 0, 0), box('m', 'M', 0, 100), box('d', 'D', 0, 200), edge('e', 's', 'd')])
  assert.deepEqual(through.issues.map(issue => issue.type), ['edge-through'])
  assert.match(through.issues[0].message, /^「S」\(s\)→「D」\(d\) 的连线穿过 「M」\(m\)（x 0，y 100，宽 100，高 40）：/)
  // A line leaving an icon downwards crosses the label below it, not one beside it.
  const leaving = (place, style = '') => check([icon('up', '核心交换机', 0, 0, place), icon('down', '接入交换机', 0, 200, place), edge('e', 'up', 'down', { style: `endArrow=none;${style}` })])
    .then(({ issues }) => issues.map(issue => issue.type))
  assert.deepEqual((await check([icon('up', '核心交换机', 0, 0), icon('down', '接入交换机', 0, 200), edge('e', 'up', 'down', { style: 'endArrow=none;' })])).issues.map(issue => issue.message),
    ['「核心交换机」(up)→「接入交换机」(down) 的连线从 「核心交换机」(up) 自己的文字中间穿过：用 stylePatch 给连线设 exitX: 0、exitY: 0.5，从左边出，避开文字'])
  assert.deepEqual(await leaving(below, 'exitX=0;exitY=0.5;'), [], 'the side given')
  // A fixed exit on the text's side is moved off it; text beside a shape keeps lines off that side too.
  assert.match((await check([icon('up', '核心交换机', 0, 0), icon('down', '接入交换机', 0, 200), edge('e', 'up', 'down', { style: 'endArrow=none;exitX=0.5;exitY=1;' })])).issues[0].message, /设 exitX: 0、exitY: 0\.5，从左边出/)
  const right = 'html=1;labelPosition=right;verticalLabelPosition=middle;align=left;verticalAlign=middle;'
  const entering = await check([icon('to', '接入交换机', 0, 0, right), icon('from', 'S', 300, 0, right), edge('e', 'from', 'to', { style: 'endArrow=none;' })])
  assert.deepEqual(entering.issues.map(issue => issue.message), ['「S」(from)→「接入交换机」(to) 的连线从 「接入交换机」(to) 自己的文字中间穿过：用 stylePatch 给连线设 entryX: 0.5、entryY: 0，从上边进，避开文字'])
  assert.deepEqual(await types([icon('to', '接入交换机', 0, 0, right), icon('from', 'S', 300, 0, right), edge('e', 'from', 'to', { style: 'endArrow=none;entryX=0.5;entryY=0;' })]), [])
  assert.deepEqual(await leaving('html=1;labelPosition=right;verticalLabelPosition=middle;align=left;verticalAlign=middle;'), [])
  // A cell with a link is drawn inside an <a>, and checked as any other.
  const linked = `<object id="m" label="M" link="https://example.com"><mxCell style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="0" y="100" width="100" height="40" as="geometry"/></mxCell></object>`
  assert.deepEqual(await types([box('s', 'S', 0, 0), linked, box('d', 'D', 0, 200), edge('e', 's', 'd')]), ['edge-through'])
  // A line that is not routed is told how to have it routed, and is clear once routed.
  const curve = edge('e', 's', 'd', { style: 'curved=1;' }), boxes = [box('s', 'S', 0, 0), box('m', 'M', 0, 100), box('d', 'D', 0, 200)]
  assert.match((await check([...boxes, curve])).issues[0].message, /用 stylePatch 设 libavoidRouting: '1'、edgeStyle: 'orthogonalEdgeStyle'、curved: '0'/)
  const patched = curve.replace('curved=1;', 'curved=0;libavoidRouting=1;')
  assert.deepEqual((await renderer.render({ xml: page([...boxes, patched]), route: true, check: { target: null } })).check.issues, [])
  // Around the shape in the way, by bends of its own, the line is clear.
  assert.deepEqual(await types([box('s', 'S', 0, 0), box('m', 'M', 0, 100), box('d', 'D', 0, 200), edge('e', 's', 'd', { style: 'exitX=1;exitY=0.5;entryX=1;entryY=0.5;', points: [[160, 20], [160, 220]] })]), [])
})

test('edges are routed around shapes that stay put, away from the side their ends\' text is on', async () => {
  const cells = [icon('up', '核心交换机', 0, 0), box('m', 'M', -25, 110), icon('down', '接入交换机', 0, 220), edge('e', 'up', 'down', { style: 'endArrow=none;' }),
    box('a', 'A', 300, 0), box('b', 'B', 300, 220), edge('bent', 'a', 'b', { points: [[350, 150]] }), edge('curve', 'a', 'b', { style: 'curved=1;' })]
  const { xml, check: { issues } } = await renderer.render({ xml: page(cells), route: true, check: { target: null } })
  assert.deepEqual(issues, [])
  const cellIn = (text, id) => text.match(new RegExp(`<mxCell id="${id}"[^>]*>[\\s\\S]*?</mxCell>`))[0], cell = id => cellIn(xml, id), before = id => cellIn(page(cells), id)
  for (const id of ['up', 'm', 'down', 'a', 'b']) assert.equal(cell(id), before(id), `${id} stays put`)
  assert.match(cell('e'), /style="edgeStyle=orthogonalEdgeStyle;html=1;endArrow=none;libavoidRouting=1;"/, 'the sides it may take are not kept: they follow the text')
  assert.match(cell('e'), /<mxPoint /)
  assert.equal(cell('bent'), before('bent'), 'its own bends are kept')
  assert.equal(cell('curve'), before('curve'))
  assert.equal((await renderer.render({ xml, route: true })).xml, xml, 'routing again changes nothing')
})

test('lines the router lays along each other where one enters a shape and the other leaves it are routed apart', async () => {
  // Two users, two clients and a wide gateway below, as drawn for slides: routed once, 教师→网页端 and 网页端→网关
  // ran along each other at the right of 网页端.
  const card = (id, label, x, y, w, h) => shape(id, label, x, y, 'rounded=1;whiteSpace=wrap;html=1;', w, h)
  const cells = [card('student', '学生', 410, 30, 160, 60), card('teacher', '教师', 710, 30, 160, 60), card('web', '网页端', 400, 165, 200, 60),
    card('mobile', '手机端', 680, 165, 200, 60), card('gw', '统一认证网关', 440, 300, 400, 75),
    edge('sw', 'student', 'web'), edge('sm', 'student', 'mobile'), edge('tw', 'teacher', 'web'), edge('tm', 'teacher', 'mobile'), edge('wg', 'web', 'gw'), edge('mg', 'mobile', 'gw')]
  const { xml, check: { issues } } = await renderer.render({ xml: page(cells), route: true, check: { target: null } })
  assert.deepEqual(issues, [])
  assert.doesNotMatch(xml, /PortConstraint/, 'the file keeps only the routes')
})

test('a line to a shape straight across leaves by the facing side, and a straight line stays straight', async () => {
  // From a research route laid out for a document: routed once, 访谈资料编码→综合 left 访谈资料编码 by its left side and
  // turned down, while 问卷分析→综合 beside it left by the bottom. Held to a side, the line from 预调研 to the rhombus would
  // get a step: draw.io puts no pin in the middle of a side 160 px wide.
  const card = (id, label, x, y, w, h) => shape(id, label, x, y, 'rounded=1;whiteSpace=wrap;html=1;', w, h)
  const cells = [card('survey', '问卷分析', 120, 628, 200, 48), card('coding', '访谈资料编码', 440, 628, 200, 48), card('merge', '综合', 230, 728, 220, 48),
    edge('left', 'survey', 'merge', { style: 'entryX=0.25;entryY=0;entryDx=0;entryDy=0;' }), edge('right', 'coding', 'merge', { style: 'entryX=0.75;entryY=0;entryDx=0;entryDy=0;' }),
    card('pilot', '预调研', 845, 290, 190, 50), shape('check', '检验', 860, 370, 160, 100, 'rhombus;whiteSpace=wrap;html=1;'), edge('down', 'pilot', 'check')]
  const { xml, check: { issues } } = await renderer.render({ xml: page(cells), route: true, check: { target: null } })
  assert.deepEqual(issues, [])
  const bends = id => [...xml.match(new RegExp(`<mxCell id="${id}"[^>]*>[\\s\\S]*?</mxCell>`))[0].matchAll(/<mxPoint x="([-\d.]+)" y="([-\d.]+)"/g)].map(m => [+m[1], +m[2]])
  assert.ok(bends('right')[0][1] > 676, `out of the bottom of 访谈资料编码: ${JSON.stringify(bends('right'))}`)
  assert.ok(bends('left')[0][1] > 676)
  assert.deepEqual(bends('down'), [])
  assert.doesNotMatch(xml, /PortConstraint/, 'the file keeps only the routes')
})

test('a line keeps its way round when facing the other shape would make it worse', async () => {
  const routed = async cells => (await renderer.render({ xml: page(cells), route: true, check: { target: null } }))
  const bends = (xml, id) => [...xml.match(new RegExp(`<mxCell id="${id}"[^>]*>[\\s\\S]*?</mxCell>`))[0].matchAll(/<mxPoint /g)].length
  // A shape between the two: going straight would cross it.
  assert.deepEqual((await routed([box('a', 'A', 0, 0), box('b', 'B', 0, 64), box('c', 'C', 0, 128), edge('ca', 'c', 'a')])).check.issues, [])
  // Beside the span the two share, but under most of A's bottom.
  assert.deepEqual((await routed([box('a', 'A', 20, 0), box('b', 'B', 0, 64), box('c', 'C', 110, 128), edge('ca', 'c', 'a')])).check.issues, [])
  // Kept off the bottom of A by the line coming in, the line out of A goes from another side.
  assert.deepEqual((await routed([box('a', 'A', 0, 0), box('b', 'B', 60, 150), box('c', 'C', -70, 150), edge('ba', 'b', 'a'), edge('ac', 'a', 'c')])).check.issues, [])
  // A lane sized by its children is drawn where they are, not where its geometry says: off to a corner of A.
  const lane = [box('a', 'A', 100, 50), shape('g', 'G', 100, 250, 'swimlane;transparentBounds=1;html=1;', 400, 200), shape('k', 'K', 260, 50, 'rounded=1;html=1;', 100, 50, 'g'), edge('ag', 'a', 'g')]
  const { xml, check } = await routed(lane)
  assert.deepEqual(check.issues, [])
  assert.equal(bends(xml, 'ag'), 1)
})

test('lines along each other at a shape they share name the change that takes one of them to another side', async () => {
  // Bends of their own, so not routed: A→S enters S from the right, S→B leaves it there too.
  const cells = [box('a', 'A', 300, 0), box('s', 'S', 0, 100), box('b', 'B', 300, 200),
    edge('as', 'a', 's', { points: [[150, 20], [150, 120]] }), edge('sb', 's', 'b', { points: [[150, 120], [150, 220]] })]
  assert.deepEqual((await check(cells)).issues.filter(issue => issue.type === 'edge-along').map(issue => issue.message),
    ['「A」(a)→「S」(s) 的连线和「S」(s)→「B」(b) 的连线在 「S」(s) 的右边重合：用 update 给「S」(s)→「B」(b) 的连线设 points: []（交回自动走线，原有折点由走线替换）和 stylePatch: { exitX: 0.5, exitY: 1 }，从下边出'])
  const changed = editDrawio(page(cells), [{ type: 'update', id: 'sb', points: [], stylePatch: { exitX: 0.5, exitY: 1 } }])
  assert.deepEqual((await renderer.render({ xml: changed, route: true, check: { target: null } })).check.issues, [], 'done as it says, nothing is left')
  // Back and forth between A and B, the run at B, where B→A may leave from another side; A's ends are fixed.
  const both = [shape('a', 'A', 0, 0, 'rounded=1;whiteSpace=wrap;html=1;', 100, 60), shape('b', 'B', 300, 100, 'rounded=1;whiteSpace=wrap;html=1;', 100, 60),
    edge('ab', 'a', 'b', { style: 'exitX=1;exitY=0.5;', points: [[200, 30], [200, 130]] }), edge('ba', 'b', 'a', { style: 'entryX=0.5;entryY=1;' })]
  assert.deepEqual((await renderer.render({ xml: page(both), route: true, check: { target: null } })).check.issues, [])
})

test('routing follows the text where it is now, keeps what hangs on other edges and leaves bare icons alone', async () => {
  const routed = async cells => (await renderer.render({ xml: page(cells), route: true, check: { target: null } }))
  // Text moved to the right of the source: the edge now leaves from below, not the right.
  const right = 'html=1;labelPosition=right;verticalLabelPosition=middle;align=left;verticalAlign=middle;'
  const moved = await routed([icon('up', '核心交换机', 0, 0, right), icon('down', 'D', 200, 220, right), edge('e', 'up', 'down', { style: 'endArrow=none;' })])
  assert.deepEqual(moved.check.issues, [])
  // A label inside an edge that keeps its own bends stays with it.
  const label = `<mxCell id="tag" value="说明" style="edgeLabel;html=1;" vertex="1" connectable="0" parent="bent"><mxGeometry x="-0.2" relative="1" as="geometry"><mxPoint as="offset"/></mxGeometry></mxCell>`
  const kept = await routed([box('a', 'A', 0, 0), box('b', 'B', 0, 200), edge('e', 'a', 'b'), box('c', 'C', 300, 0), box('d', 'D', 300, 200), edge('bent', 'c', 'd', { points: [[400, 100]] }), label])
  assert.match(kept.xml, /<mxCell id="tag"[^>]*parent="bent"/)
  assert.match(kept.xml, /<mxCell id="e"[^>]*libavoidRouting=1/)
  // Icons with no text attach anywhere: straight down.
  const bare = await routed([icon('p', '', 0, 0), icon('q', '', 0, 200), edge('e', 'p', 'q', { style: 'endArrow=none;' })])
  assert.doesNotMatch(bare.xml.match(/<mxCell id="e"[\s\S]*?<\/mxCell>/)[0], /<mxPoint /)
})

test('labels on lines are checked against each other, shapes and other lines', async () => {
  // Two lines from one decision, their labels set at the same place.
  const decision = [shape('q', '同意？', 100, 0, 'rhombus;whiteSpace=wrap;html=1;', 120, 80), box('yes', '备案', 0, 160), box('no', '退回', 220, 160)]
  const clash = await check([...decision, edge('y', 'q', 'yes', { label: '同意' }), edge('n', 'q', 'no', { label: '不同意' }), `<mxCell id="note" value="退回后修改再提交" style="text;html=1;" vertex="1" parent="1"><mxGeometry x="200" y="108" width="110" height="24" as="geometry"/></mxCell>`])
  assert.ok(clash.issues.some(issue => issue.type === 'label' && /「同意？」\(q\)→「退回」\(no\) 的连线上的文字和「退回后修改再提交」\(note\) 的文字叠在一起/.test(issue.message)), JSON.stringify(clash.issues))
  assert.deepEqual(await types([...decision, edge('y', 'q', 'yes', { label: '同意' }), edge('n', 'q', 'no', { label: '不同意' })]), [])
  // A label on a shape beside its line, another shape on the other side: the check says where to move it, and
  // there it is clear of both.
  const beside = [box('a', 'A', 0, 0), box('b', 'B', 0, 200), edge('ab', 'a', 'b', { label: '一段说明文字' }),
    shape('c', 'C', 70, 110, 'rounded=1;whiteSpace=wrap;html=1;', 80, 20), shape('d', 'D', -80, 110, 'rounded=1;whiteSpace=wrap;html=1;', 90, 20)]
  const [moved] = (await check(beside)).issues.map(issue => issue.message.match(/labelOffset: \{ x: (-?\d+), y: (-?\d+) \}/)).filter(Boolean)
  assert.ok(moved, 'the check gives the offset')
  const xml = editDrawio(page(beside), [{ type: 'update', id: 'ab', labelOffset: { x: +moved[1], y: +moved[2] } }])
  assert.deepEqual((await renderer.render({ xml, check: { target: PURPOSES.free } })).check.issues.filter(issue => issue.type === 'label'), [])
  // A line running through another line's label.
  const crossed = [box('a', 'A', 0, 0), box('b', 'B', 0, 200), edge('ab', 'a', 'b', { label: '一段写在线上的说明' }), box('c', 'C', -150, 100), box('d', 'D', 150, 100), edge('cd', 'c', 'd')]
  assert.ok((await types(crossed)).includes('edge-text'))
})

test('lines lying on each other are found; lines from one shape may share their start', async () => {
  const cells = [box('a', 'A', 0, 0), box('b', 'B', 300, 0), box('c', 'C', 0, 200), box('d', 'D', 300, 200)]
  const shared = [[150, 20], [150, 220]]
  assert.deepEqual(await types([...cells, edge('ad', 'a', 'd', { points: shared }), edge('cb', 'c', 'b', { points: [[150, 220], [150, 20]] })]), ['edge-along'])
  assert.deepEqual(await types([...cells, edge('ab', 'a', 'b'), edge('ad', 'a', 'd', { points: [[150, 20], [150, 220]] })]), [])
  // Lines drawn from point to point, with no shape at either end.
  const loose = (id, from, to) => `<mxCell id="${id}" style="html=1;endArrow=none;" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="${from}" y="0" as="sourcePoint"/><mxPoint x="${to}" y="0" as="targetPoint"/></mxGeometry></mxCell>`
  assert.deepEqual(await types([loose('l1', 0, 200), loose('l2', 20, 180)]), ['edge-along'])
})

test('a purpose sets how wide and tall the figure may be for its smallest text', async () => {
  const wide = Array.from({ length: 12 }, (_, i) => box(`n${i}`, `步骤${i}`, i * 140, 0))
  const paper = await check(wide, 'paper-single')
  assert.deepEqual(paper.issues.map(issue => issue.type), ['font'])
  assert.match(paper.issues[0].message, /^缩到论文单栏的宽度（85 mm）时最小字号只有 [\d.]+ pt，要 6 pt 以上：图宽不能超过 \d+ px（现在 1642 px）/)
  const tall = Array.from({ length: 12 }, (_, i) => box(`n${i}`, `步骤${i}`, 0, i * 80))
  assert.deepEqual((await check(tall, 'slide')).issues.map(issue => issue.type), ['shape'])
  // A figure that fits the slide's height with large enough text is fine, however its sides compare.
  const big = (id, x, y) => shape(id, id, x, y, 'html=1;fontSize=20;', 200, 60)
  const squarish = await check([big('a', 0, 0), big('b', 670, 640)], 'slide')
  assert.deepEqual(squarish.issues, [])
  assert.equal(squarish.smallestPt, 14.9)
  assert.equal((await check(wide)).smallestPt, undefined)
  // An export has a 10 px margin on each side, which shrinks with the figure: 480 px drawn are 500 px exported.
  const column = width => check([shape('t', '十二像素的字', 0, 0, 'html=1;fontSize=12;', width, 40)], 'paper-single')
  const [over, just, fits] = [await column(478), await column(462), await column(458)]
  assert.deepEqual([over.width, over.smallestPt, over.issues.map(issue => issue.type)], [480, 5.7, ['font']])
  // 5.97 pt is not 6 pt, and does not show as 6.
  assert.deepEqual([just.width, just.smallestPt, just.issues.map(issue => issue.type)], [464, 5.9, ['font']])
  assert.deepEqual([fits.width, fits.smallestPt, fits.issues], [460, 6, []])
  // The sizes drawn count: small words inside larger text do, a hidden cell does not.
  const rich = shape('r', 'Title &lt;font style=&quot;font-size:5px&quot;&gt;tiny&lt;/font&gt;', 0, 0, 'html=1;fontSize=20;', 480, 60)
  assert.equal((await check([rich], 'paper-single')).smallestPt, 2.3, '5 px at 85 mm for 482 px and the margins')
  const hidden = `<mxCell id="h" value="h" style="html=1;fontSize=1;" vertex="1" parent="1" visible="0"><mxGeometry x="0" y="100" width="10" height="10" as="geometry"/></mxCell>`
  assert.equal((await check([shape('big', 'Big', 0, 0, 'html=1;fontSize=20;', 200, 60), hidden], 'slide')).smallestPt, 28, 'scaled up to the slide\'s largest')
})

test('pages draw.io would show wrongly are refused with every problem named', async () => {
  const job = renderer.render({ xml: page([box('a', 'A', 0, 0), shape('b', 'B', 0, 0, 'html=1;', 10, 10, 'nowhere'), edge('e', 'a', 'gone')]), check: { target: null } })
  await assert.rejects(job, /图有 2 处问题：\n- 「b」的 parent「nowhere」不存在\n- 连线「e」的 target「gone」不存在/)
  const rooted = pageDrawio(`<mxGraphModel><root><mxCell id="0" parent="0"/><mxCell id="1" parent="0"/>${box('a', 'A', 0, 0)}</root></mxGraphModel>`).xml
  await assert.rejects(renderer.render({ xml: rooted, check: { target: null } }), /根单元格「0」不能有 parent/)
})

test('a browser that went away is opened anew; a stopped call renders nothing', async () => {
  await check([box('a', 'A', 0, 0)])
  await browsers.at(-1).close()
  assert.deepEqual((await check([box('b', 'B', 0, 0)])).issues, [])
  await assert.rejects(renderer.render({ xml: page([box('a', 'A', 0, 0)]) }, AbortSignal.abort()), { name: 'AbortError' })
})

test('a call stopped while its job runs or waits ends at once, and the next job gets a page of its own', async () => {
  await check([box('a', 'A', 0, 0)])
  // A page that never answers.
  await browsers.at(-1).contexts()[0].pages()[0].evaluate(() => { window.diagram.render = () => new Promise(() => {}) })
  const running = new AbortController(), waiting = new AbortController()
  const hung = renderer.render({ xml: page([box('a', 'A', 0, 0)]) }, running.signal)
  const queued = renderer.render({ xml: page([box('b', 'B', 0, 0)]) }, waiting.signal)
  waiting.abort()
  await assert.rejects(queued, { name: 'AbortError' })
  running.abort()
  await assert.rejects(hung, { name: 'AbortError' })
  assert.deepEqual((await check([box('c', 'C', 0, 0)])).issues, [])
})

test('a call stopped while the browser opens closes it, and the next job opens another', async t => {
  const host = await mkdtemp(join(tmpdir(), 'diagram-host-'))
  await writeFile(join(host, 'host.html'), '<script>window.diagram = { ready: new Promise(() => {}) }</script>')
  const launched = [], opening = counted(launched, host)
  t.after(async () => { await opening.close(); await rm(host, { recursive: true, force: true }) })
  const until = async done => { for (let i = 0; i < 500 && !done(); i++) await sleep(20); assert.ok(done()) }
  const first = new AbortController(), second = new AbortController()
  const stuck = opening.render({ xml: page([box('a', 'A', 0, 0)]) }, first.signal)
  await until(() => launched.length === 1)
  first.abort()
  await assert.rejects(stuck, { name: 'AbortError' })
  const next = opening.render({ xml: page([box('b', 'B', 0, 0)]) }, second.signal)
  await until(() => launched.length === 2)
  assert.equal(launched[0].isConnected(), false)
  second.abort()
  await assert.rejects(next, { name: 'AbortError' })
})

test('exports keep the source in SVG and PNG, and a PDF carries its fonts', async () => {
  const { exports: [svg, png] } = await renderer.render({ xml: page([box('a', 'Label 中文', 0, 0)]), exports: [{ format: 'xmlsvg' }, { format: 'xmlpng', scale: 2 }] })
  assert.match(svg.text, /^<svg[^>]* content="/)
  assert.ok(svg.width > 100 && svg.height > 40)
  const bytes = Buffer.from(png.base64, 'base64')
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG')
  assert.ok(bytes.readUInt32BE(16) >= 2 * 100, 'scaled')
  const pdf = Buffer.from(await renderer.pdf(svg.text, svg.width, svg.height))
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.ok(/\/ToUnicode/.test(pdf.toString('latin1')), 'the text stays text')
})

// The top-left pixel of an RGBA PNG: on the first row every filter stores the first pixel as it is.
function corner(png) {
  const data = []
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  return [...inflateSync(Buffer.concat(data)).subarray(1, 5)]
}

test('a PNG is white where the page has no background of its own, and keeps one it has', async () => {
  const corners = async model => (await renderer.render({
    xml: pageDrawio(`<mxGraphModel${model}><root><mxCell id="0"/><mxCell id="1" parent="0"/>${box('a', 'A', 0, 0)}</root></mxGraphModel>`).xml,
    exports: [{ format: 'png' }, { format: 'xmlpng' }],
  })).exports.map(png => corner(Buffer.from(png.base64, 'base64')))
  assert.deepEqual(await corners(''), [[255, 255, 255, 255], [255, 255, 255, 255]])
  assert.deepEqual(await corners(' background="#ffcc00"'), [[255, 204, 0, 255], [255, 204, 0, 255]])
})

test('nothing is fetched from outside the package', async t => {
  const hits = []
  const server = createServer((request, response) => { hits.push(request.url); response.end() })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const image = `http://127.0.0.1:${server.address().port}/picture.png`
  await renderer.render({ xml: page([shape('p', '', 0, 0, `shape=image;image=${image};`, 80, 80)]), check: { target: null }, exports: [{ format: 'xmlsvg' }, { format: 'png' }] })
  assert.deepEqual(hits, [])
})
