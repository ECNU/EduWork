import test from 'node:test'
import assert from 'node:assert/strict'
import { EMPTY_DRAWIO, editDrawio, inspectDrawio, normalizeDrawio, patchStyle, stripHtml } from '../src/xml.js'

test('adds nodes and edges and exposes a structured inspection', () => {
  const xml = editDrawio(EMPTY_DRAWIO, [
    { type: 'add_node', id: 'client', label: '<div><b>Client</b></div>', x: 40, y: 80 },
    { type: 'add_node', id: 'api', label: 'API', x: 260, y: 80 },
    { type: 'add_edge', id: 'client-api', source: 'client', target: 'api', label: 'HTTPS' },
  ])
  const view = inspectDrawio(xml)
  assert.equal(view.pages[0].nodes.length, 2)
  assert.equal(view.pages[0].nodes[0].plainText, 'Client')
  assert.deepEqual(view.pages[0].edges[0], {
    id: 'client-api', label: 'HTTPS', plainText: 'HTTPS', source: 'client', target: 'api',
    style: 'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;',
    points: [], labelOffset: { x: 0, y: 0 },
  })
  assert.match(xml, /compressed="false"/)
})

test('updates a node with stylePatch and removes connected edges on delete', () => {
  const initial = editDrawio(EMPTY_DRAWIO, [
    { type: 'add_node', id: 'a', label: 'Old', style: 'rounded=1;fillColor=#ffffff;strokeColor=#000000;' },
    { type: 'add_node', id: 'b', label: 'B' },
    { type: 'add_edge', id: 'edge', source: 'a', target: 'b' },
  ])
  const updated = editDrawio(initial, [
    { type: 'update', id: 'a', label: 'New', x: 90, stylePatch: { fillColor: '#dae8fc' } },
  ])
  const nodeA = inspectDrawio(updated).pages[0].nodes.find(node => node.id === 'a')
  assert.equal(nodeA.label, 'New')
  assert.match(nodeA.style, /rounded=1/)
  assert.match(nodeA.style, /fillColor=#dae8fc/)
  assert.match(nodeA.style, /strokeColor=#000000/)

  const removed = editDrawio(updated, [{ type: 'delete', id: 'a' }])
  assert.equal(inspectDrawio(removed).pages[0].edges.length, 0)
})

test('update moves an edge to other shapes, which must exist', () => {
  const initial = editDrawio(EMPTY_DRAWIO, [
    { type: 'add_node', id: 'a', label: 'A' }, { type: 'add_node', id: 'b', label: 'B' }, { type: 'add_node', id: 'c', label: 'C' },
    { type: 'add_edge', id: 'edge', source: 'a', target: 'b' },
  ])
  const moved = editDrawio(initial, [{ type: 'update', id: 'edge', target: 'c' }])
  assert.deepEqual(inspectDrawio(moved).pages[0].edges.map(({ source, target }) => [source, target]), [['a', 'c']])
  assert.throws(() => editDrawio(initial, [{ type: 'update', id: 'edge', source: 'gone' }]), /Cell gone does not exist/)
  assert.throws(() => editDrawio(initial, [{ type: 'update', id: 'a', target: 'c' }]), /update\.target applies to an edge/)
})

test('update sets an edge\'s bends and label offset, and a shape\'s geometry only on shapes', () => {
  const initial = editDrawio(EMPTY_DRAWIO, [
    { type: 'add_node', id: 'a', label: 'A' }, { type: 'add_node', id: 'b', label: 'B', x: 300 },
    { type: 'add_edge', id: 'e', source: 'a', target: 'b', label: '是', style: 'edgeStyle=orthogonalEdgeStyle;html=1;libavoidRouting=1;' },
  ])
  const edge = xml => inspectDrawio(xml).pages[0].edges[0]
  const set = editDrawio(initial, [{ type: 'update', id: 'e', points: [{ x: 150, y: 30 }, { x: 150, y: 90 }], labelOffset: { x: -20, y: 8 } }])
  assert.deepEqual(edge(set).points, [{ x: 150, y: 30 }, { x: 150, y: 90 }])
  assert.deepEqual(edge(set).labelOffset, { x: -20, y: 8 })
  assert.doesNotMatch(edge(set).style, /libavoidRouting/, 'bends of its own take the edge off automatic routing')
  const cleared = editDrawio(set, [{ type: 'update', id: 'e', points: [], labelOffset: { x: 0, y: 0 } }])
  assert.deepEqual([edge(cleared).points, edge(cleared).labelOffset], [[], { x: 0, y: 0 }])
  assert.doesNotMatch(cleared, /<mxPoint/)
  assert.match(edge(cleared).style, /libavoidRouting=1/, 'given no bends, the edge is routed again')
  for (const style of ['libavoidRouting=0;', 'curved=1;libavoidRouting=1;', 'edgeStyle=elbowEdgeStyle;']) {
    const other = editDrawio(set, [{ type: 'update', id: 'e', style: `html=1;${style}` }, { type: 'update', id: 'e', points: [] }])
    assert.match(edge(other).style, /libavoidRouting=1/, style)
  }
  assert.throws(() => editDrawio(initial, [{ type: 'update', id: 'e', x: 10 }]), /update\.x applies to a shape; e is an edge/)
  assert.throws(() => editDrawio(initial, [{ type: 'update', id: 'a', labelOffset: { x: 1 } }]), /update\.labelOffset applies to an edge; a is not one/)
})

test('manages multiple pages: add_page, rename_page, and delete_page', () => {
  const docWithPages = editDrawio(EMPTY_DRAWIO, [
    { type: 'add_page', id: 'page-deploy', name: '部署架构' },
    { type: 'rename_page', page: 0, name: '应用架构' },
  ])
  const view = inspectDrawio(docWithPages)
  assert.equal(view.pages.length, 2)
  assert.equal(view.pages[0].name, '应用架构')
  assert.equal(view.pages[1].name, '部署架构')
  assert.equal(view.pages[1].id, 'page-deploy')
  // Pages added without an ID get one no other page has; an ID taken already is refused.
  const added = inspectDrawio(editDrawio(docWithPages, [{ type: 'add_page' }, { type: 'add_page' }, { type: 'add_page' }])).pages.map(page => page.id)
  assert.equal(new Set(added).size, 5)
  assert.throws(() => editDrawio(docWithPages, [{ type: 'add_page', id: 'page-deploy' }]), /already exists/)
  // Nor one another page is named, and a selector naming two pages is refused.
  const named = editDrawio(EMPTY_DRAWIO, [{ type: 'rename_page', name: 'page-2' }, { type: 'add_page', name: 'B' }])
  assert.deepEqual(inspectDrawio(named).pages.map(page => [page.id, page.name]).slice(1), [['page-3', 'B']])
  const twice = editDrawio(EMPTY_DRAWIO, [{ type: 'add_page', id: 'x', name: 'A' }, { type: 'add_page', id: 'y', name: 'x' }])
  assert.throws(() => editDrawio(twice, [{ type: 'delete_page', page: 'x' }]), /more than one page/)

  // 在新增的页面上添加节点
  const editedPage2 = editDrawio(docWithPages, [
    { type: 'add_node', id: 'k8s', label: 'K8s Cluster' },
  ], '部署架构')
  const view2 = inspectDrawio(editedPage2)
  assert.equal(view2.pages[1].nodes.length, 1)
  assert.equal(view2.pages[1].nodes[0].id, 'k8s')

  // 删除一个页面
  const deletedDoc = editDrawio(editedPage2, [
    { type: 'delete_page', page: 'page-deploy' },
  ])
  assert.equal(inspectDrawio(deletedDoc).pages.length, 1)
  assert.equal(inspectDrawio(deletedDoc).pages[0].name, '应用架构')
})

test('accepts a bare mxGraphModel and wraps it as uncompressed drawio', () => {
  const xml = normalizeDrawio('<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>')
  assert.match(xml, /^<mxfile/)
  assert.equal(inspectDrawio(xml).pages.length, 1)
})

test('rejects malformed XML and duplicate ids', () => {
  assert.throws(() => normalizeDrawio('<mxfile>'), /Invalid Draw.io XML/)
  assert.throws(() => editDrawio(EMPTY_DRAWIO, [{ type: 'add_node', id: '1' }]), /already exists/)
})

