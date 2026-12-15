// Checks a page as draw.io draws it, so a model that cannot see the figure gets
// concrete problems to fix: shapes on top of each other, text leaving its shape
// or lying on other text or shapes, lines through shapes or text or along other
// lines, shapes leaving their container, and, for a target such as a slide or a
// paper column, fonts too small once the figure is scaled to fit it. Positions
// come from the SVG draw.io exports, which keeps each cell's drawing in a group
// carrying its id: a shape group, then a text group.
const WRAPPERS = ['object', 'UserObject']
const innerCell = element => WRAPPERS.includes(element.tagName) ? element.querySelector(':scope > mxCell') : element
const modelRoot = file => {
  const model = file.querySelector('mxfile > diagram > mxGraphModel')
  return model.querySelector(':scope > root') ?? model.appendChild(file.createElement('root'))
}
function cellsOf(file) {
  const cells = new Map(), duplicates = new Set()
  for (const element of modelRoot(file).children) {
    const id = element.getAttribute('id')
    if (id === null || id === '') continue
    if (cells.has(id)) duplicates.add(id)
    cells.set(id, element)
  }
  return { cells, duplicates }
}
function parseStyle(style) {
  const out = {}
  for (const part of (style ?? '').split(';')) {
    if (!part) continue
    const i = part.indexOf('=')
    out[i < 0 ? part : part.slice(0, i)] = i < 0 ? '1' : part.slice(i + 1)
  }
  return out
}

/** One page of an uncompressed mxfile. */
function readFile(xml) {
  const file = new DOMParser().parseFromString(xml, 'text/xml')
  if (!file.querySelector('mxfile > diagram > mxGraphModel')) throw new Error('页面里没有 <mxGraphModel>')
  return file
}

/** Problems that keep draw.io from showing the page as its author meant; the two root cells are added when missing. */
function validate(file) {
  const root = modelRoot(file)
  const { cells } = cellsOf(file)
  if (!cells.has('0')) { const cell = file.createElement('mxCell'); cell.setAttribute('id', '0'); root.prepend(cell) }
  if (!cells.has('1')) {
    const cell = file.createElement('mxCell'); cell.setAttribute('id', '1'); cell.setAttribute('parent', '0')
    cellsOf(file).cells.get('0').after(cell)
  }
  const { cells: all, duplicates } = cellsOf(file)
  const errors = [...duplicates].map(id => `id「${id}」重复`)
  for (const element of root.children) {
    const id = element.getAttribute('id')
    const cell = innerCell(element)
    if (!id) { errors.push(`有一个 <${element.tagName}> 没有 id`); continue }
    if (!cell) { errors.push(`「${id}」的 <${element.tagName}> 里没有 <mxCell>`); continue }
    if (id === '0') { if (cell.hasAttribute('parent')) errors.push('根单元格「0」不能有 parent'); continue }
    const parent = cell.getAttribute('parent')
    if (!parent || !all.has(parent)) errors.push(`「${id}」的 parent「${parent ?? ''}」不存在`)
    else {
      const seen = new Set([id])
      for (let up = parent; up && up !== '0' && all.has(up); up = innerCell(all.get(up))?.getAttribute('parent')) {
        if (seen.has(up)) { errors.push(`「${id}」的 parent 一层层往上又回到了「${up}」`); break }
        seen.add(up)
      }
    }
    if (cell.getAttribute('edge') === '1') {
      for (const end of ['source', 'target']) {
        const other = cell.getAttribute(end)
        if (other !== null && !all.has(other)) errors.push(`连线「${id}」的 ${end}「${other}」不存在`)
      }
    } else if (cell.getAttribute('vertex') === '1' && !cell.querySelector(':scope > mxGeometry')) errors.push(`「${id}」没有 <mxGeometry>`)
  }
  return errors
}

// Line breaks and the ends of blocks such as <div> are where an HTML label starts a new line.
const plain = html => new DOMParser().parseFromString(html.replace(/<br\s*\/?>|<\/(div|p|li|h[1-6])>/gi, '\n'), 'text/html').body.textContent
function readCells(file) {
  const cells = new Map()
  for (const element of modelRoot(file).children) {
    const node = innerCell(element), geometry = node.querySelector(':scope > mxGeometry')
    const style = parseStyle(node.getAttribute('style'))
    const value = (element === node ? node.getAttribute('value') : element.getAttribute('label')) ?? ''
    const number = key => +(geometry?.getAttribute(key) ?? 0)
    cells.set(element.getAttribute('id'), {
      id: element.getAttribute('id'), parent: node.getAttribute('parent'), vertex: node.getAttribute('vertex') === '1', edge: node.getAttribute('edge') === '1',
      source: node.getAttribute('source'), target: node.getAttribute('target'), style,
      label: (style.html === '1' ? plain(value) : value).trim(), x: number('x'), y: number('y'), w: number('width'), h: number('height'),
      bent: !!geometry?.querySelector(':scope > Array[as="points"] > mxPoint'),
      offset: { x: +(geometry?.querySelector(':scope > mxPoint[as="offset"]')?.getAttribute('x') ?? 0), y: +(geometry?.querySelector(':scope > mxPoint[as="offset"]')?.getAttribute('y') ?? 0) },
    })
  }
  return cells
}

// The edges routed around shapes (route.js): between two shapes, those marked for it (libavoidRouting=1, as
// draw.io marks the edges it keeps routing), and orthogonal ones that are not curved and have no bends of their
// own. Others, such as curves, straight lines, edges with bends set and edges ending on another edge, keep their path.
const routable = (c, cells) => c.edge && cells.get(c.source)?.vertex && cells.get(c.target)?.vertex
  && (c.style.libavoidRouting === '1' || (c.style.libavoidRouting === undefined && c.style.edgeStyle === 'orthogonalEdgeStyle' && c.style.curved !== '1' && !c.bent))
// The sides of a shape its text lies outside, as below an icon.
const SIDES = { north: [0.5, 0, 0, -1], south: [0.5, 1, 0, 1], west: [0, 0.5, -1, 0], east: [1, 0.5, 1, 0] }
const labelSides = c => !c.label ? [] : [
  c.style.verticalLabelPosition === 'top' && 'north', c.style.verticalLabelPosition === 'bottom' && 'south',
  c.style.labelPosition === 'left' && 'west', c.style.labelPosition === 'right' && 'east',
].filter(Boolean)

// The sizes a label's words are drawn at, inline sizes of rich text included.
function fontSizes(text) {
  const shown = text.querySelector('foreignObject') ? text.querySelectorAll('foreignObject *') : text.querySelectorAll('text')
  return [...shown].filter(e => [...e.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()))
    .map(e => parseFloat(getComputedStyle(e).fontSize)).filter(size => size > 0)
}
// The lines an HTML label's words take as drawn: pieces level with each other are on one line; across, for
// words turned a quarter round, pieces side by side are.
function lineCount(words, across) {
  const walker = document.createTreeWalker(words, NodeFilter.SHOW_TEXT), range = document.createRange(), pieces = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node)
    pieces.push(...[...range.getClientRects()].filter(r => r.width > 0))
  }
  const [start, end] = across ? ['left', 'right'] : ['top', 'bottom']
  let lines = 0, reached = -Infinity
  for (const r of pieces.sort((a, b) => a[start] - b[start])) {
    if (r[start] >= reached - 1) lines++
    reached = Math.max(reached, r[end])
  }
  return lines
}

// Each cell as drawn, in the SVG's units: its shape's elements and box, and its text's box, sizes and words.
function drawnParts(svg) {
  const origin = svg.getBoundingClientRect()
  const rect = element => { const r = element.getBoundingClientRect(); return { x: r.x - origin.x, y: r.y - origin.y, w: r.width, h: r.height } }
  const parts = new Map()
  for (const group of svg.querySelectorAll('g[data-cell-id]')) {
    // A cell with a link draws its shape and text inside an <a>.
    const [first, second] = [...group.children].flatMap(child => child.tagName === 'a' ? [...child.children] : [child]).filter(child => !child.hasAttribute('data-cell-id'))
    const text = second ?? (first?.querySelector('foreignObject, text') ? first : undefined)
    const shape = text === first ? undefined : first
    const elements = shape ? [...shape.querySelectorAll('*')].filter(e => e instanceof SVGGeometryElement || e instanceof SVGImageElement) : []
    // An HTML label's words sit in the innermost of the three blocks draw.io wraps them in.
    const words = text && (text.querySelector('foreignObject > div > div > div') ?? text)
    parts.set(group.getAttribute('data-cell-id'), {
      elements, box: shape && rect(shape), text: words && rect(words), fonts: text ? fontSizes(text) : [],
      words: words?.closest('foreignObject') ? words : undefined,
      visible: elements.some(e => e instanceof SVGImageElement || e.getAttribute('fill') !== 'none' || e.getAttribute('stroke') !== 'none'),
      strokes: elements.filter(e => e instanceof SVGGeometryElement && e.getAttribute('fill') === 'none'),
    })
  }
  return parts
}

const inverses = new WeakMap()
const local = (element, point) => {
  if (!inverses.has(element)) inverses.set(element, element.getCTM().inverse())
  return new DOMPoint(point.x, point.y).matrixTransform(inverses.get(element))
}
const within = (box, p, m = 0) => p.x > box.x + m && p.x < box.x + box.w - m && p.y > box.y + m && p.y < box.y + box.h - m
const crossing = (A, B) => Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x) > 2 && Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y) > 2
const near = (A, B, m = 4) => A.x - m < B.x + B.w && B.x - m < A.x + A.w && A.y - m < B.y + B.h && B.y - m < A.y + A.h
const contains = (A, B) => B.x >= A.x - 1 && B.y >= A.y - 1 && B.x + B.w <= A.x + A.w + 1 && B.y + B.h <= A.y + A.h + 1
// Whether a point lies on a shape's drawn area: an ellipse or rhombus, not just its box.
function covers(part, point) {
  if (!within(part.box, point)) return false
  const shapes = part.elements.filter(e => e instanceof SVGGeometryElement)
  return !shapes.length || shapes.some(e => e.isPointInFill(local(e, point)))
}
// Points over the part of two boxes both take.
function common(A, B, n = 8) {
  const x = Math.max(A.x, B.x), y = Math.max(A.y, B.y), w = Math.min(A.x + A.w, B.x + B.w) - x, h = Math.min(A.y + A.h, B.y + B.h) - y
  return Array.from({ length: (n - 1) ** 2 }, (_, k) => ({ x: x + w * (k % (n - 1) + 1) / n, y: y + h * (Math.floor(k / (n - 1)) + 1) / n }))
}
const grid = (box, m = 1) => [0, 0.5, 1].flatMap(fx => [0, 0.5, 1].map(fy => ({ x: box.x + m + fx * (box.w - 2 * m), y: box.y + m + fy * (box.h - 2 * m) })))
function samples(lines) {
  const points = []
  for (const line of lines) {
    const matrix = line.getCTM(), length = line.getTotalLength()
    for (let at = 0; at <= length; at += 2) points.push(line.getPointAtLength(at).matrixTransform(matrix))
  }
  return points
}
const sampledEdges = (cells, parts) => [...cells.values()].filter(c => c.edge && parts.get(c.id)?.strokes.length).map(e => ({ e, points: samples(parts.get(e.id).strokes) }))
// Lines drawn a few pixels apart read as one: each pair with the points of the first that run inside the second,
// widened. Lines leaving or entering one shape together are left out: they share that end by design.
function linesAlong(edges, parts) {
  for (const { e } of edges) for (const line of parts.get(e.id).strokes) line.style.strokeWidth = '6px'
  const pairs = []
  for (let i = 0; i < edges.length; i++) for (let j = i + 1; j < edges.length; j++) {
    const a = edges[i], b = edges[j]
    if ((a.e.source && a.e.source === b.e.source) || (a.e.target && a.e.target === b.e.target) || !near(parts.get(a.e.id).box, parts.get(b.e.id).box)) continue
    const lines = parts.get(b.e.id).strokes, along = a.points.filter(p => lines.some(line => line.isPointInStroke(local(line, p))))
    if (along.length > 6) pairs.push({ a: a.e, b: b.e, along })
  }
  return pairs
}
// Where two lines run along each other at a shape one enters and the other leaves: the shape and the side of it
// the nearest of those points lies beyond, and each line's end there.
function sharedEnd({ a, b, along }, parts) {
  const off = (box, p) => ({ x: p.x < box.x ? box.x - p.x : Math.max(0, p.x - box.x - box.w), y: p.y < box.y ? box.y - p.y : Math.max(0, p.y - box.y - box.h) })
  const far = (box, p) => Math.hypot(off(box, p).x, off(box, p).y)
  // Lines back and forth share both their ends: the one the run lies at.
  const [shape, box, p] = [a.source, a.target].filter(id => id && (id === b.source || id === b.target) && parts.get(id)?.box)
    .map(id => { const box = parts.get(id).box; return [id, box, along.reduce((best, q) => far(box, q) < far(box, best) ? q : best)] })
    .sort((m, n) => far(m[1], m[2]) - far(n[1], n[2]))[0] ?? []
  if (!shape) return undefined
  const d = off(box, p)
  const side = d.x >= d.y ? (p.x < box.x + box.w / 2 ? 'west' : 'east') : (p.y < box.y + box.h / 2 ? 'north' : 'south')
  // One line leaves the shape and the other enters it; the leaving one comes first.
  return { shape, side, ends: [[a, a.source === shape ? 'source' : 'target'], [b, b.source === shape ? 'source' : 'target']].sort((m, n) => (m[1] === 'target') - (n[1] === 'target')) }
}
// Whether the router may choose where an edge's end attaches: its style and its shape fix no side.
const ENDS = { source: ['exitX', 'sourcePortConstraint'], target: ['entryX', 'targetPortConstraint'] }
const freeEnd = (e, end, cells) => ENDS[end].every(key => e.style[key] === undefined) && cells.get(e[end])?.style.portConstraint === undefined

/**
 * @param file - the page as loaded (readFile, validate).
 * @param svg - draw.io's SVG export of it, without border, in the document.
 * @param target - the size a purpose allows ({ label, mm, minPt, maxPt, pageMm }), or null for no size checks.
 * @param border - the margin an export adds on each side, px, which is scaled with the figure.
 * @returns the figure's size in px, its smallest font in pt once fitted to the target, and the problems found.
 */
function checkDiagram(file, svg, target, border) {
  const cells = readCells(file), parts = drawnParts(svg)
  const ancestors = c => { const out = new Set(); for (let p = cells.get(c.parent); p; p = cells.get(p.parent)) out.add(p.id); return out }
  // Problems name a cell by its label and id, and give the numbers the file has, so the model can fix them without seeing the figure.
  const name = c => { const label = c.label.replace(/\s+/g, ' ').slice(0, 24); return label && label !== c.id ? `「${label}」(${c.id})` : `「${c.id}」` }
  const where = c => `（x ${c.x}，y ${c.y}，宽 ${c.w}，高 ${c.h}）`
  const edgeName = e => [e.source, e.target].every(id => cells.has(id)) ? `${name(cells.get(e.source))}→${name(cells.get(e.target))} 的连线` : `连线 ${name(e)}`
  const issues = []
  const issue = (type, message) => { if (!issues.some(known => known.message === message)) issues.push({ type, message }) }

  const shapes = [...cells.values()].filter(c => c.vertex && parts.get(c.id)?.visible && parts.get(c.id).box.w > 0)
  const box = c => parts.get(c.id).box, area = c => box(c).w * box(c).h
  const containers = new Set([...cells.values()].map(c => c.parent))
  // A box drawn behind others (a frame that is not their parent cell) wraps them instead of overlapping them.
  const frames = new Set(shapes.filter(a => shapes.some(b => b !== a && area(b) * 2 <= area(a) && contains(box(a), box(b)))).map(a => a.id))
  const related = (a, b) => ancestors(a).has(b.id) || ancestors(b).has(a.id)
  for (let i = 0; i < shapes.length; i++) for (let j = i + 1; j < shapes.length; j++) {
    const a = shapes[i], b = shapes[j], A = box(a), B = box(b)
    if (related(a, b) || (frames.has(a.id) && contains(A, B)) || (frames.has(b.id) && contains(B, A))) continue
    // Boxes that cross are compared by the shapes drawn: ellipses, rhombi and turned shapes may only meet in their boxes' corners.
    if (crossing(A, B) && common(A, B).some(point => covers(parts.get(a.id), point) && covers(parts.get(b.id), point))) issue('overlap', `${name(a)}${where(a)} 和 ${name(b)}${where(b)} 重叠`)
  }
  for (const c of shapes) {
    const p = cells.get(c.parent)
    if (p?.vertex && parts.get(p.id)?.visible && !contains(box(p), box(c))) issue('outside', `${name(c)}${where(c)} 超出所在的容器 ${name(p)}（宽 ${p.w}，高 ${p.h}；容器里的坐标从容器左上角算）`)
  }

  // Text that is not inside a shape of its own: on lines, beside or below a shape, or in a text cell.
  const outside = c => !['middle', undefined].includes(c.style.verticalLabelPosition) || !['center', undefined].includes(c.style.labelPosition)
  // Text turned at other than right angles is left out: its drawn box is wider than the words, at the corners.
  const square = c => +(c.style.rotation ?? 0) % 90 === 0
  const texts = [...cells.values()].filter(c => c.label && parts.get(c.id)?.text?.w > 0 && square(c)).map(c => {
    const owner = c.edge ? c : cells.get(c.parent)?.edge ? cells.get(c.parent) : undefined
    return { c, area: parts.get(c.id).text, owner, free: !!owner || outside(c) || !parts.get(c.id).visible }
  })
  const size = area => `约 ${Math.ceil(area.w)}×${Math.ceil(area.h)} px`
  for (const { c, area, free } of texts) {
    if (free) continue
    const part = parts.get(c.id)
    if (containers.has(c.id) || frames.has(c.id)) { if (area.w > part.box.w + 1) issue('text', `容器 ${name(c)} 的标题比容器宽（文字${size(area)}，容器宽 ${c.w}）`); continue }
    if (!grid(area).every(point => covers(part, point))) issue('text', `${name(c)} 的文字超出了图形（文字${size(area)}，图形宽 ${c.w}、高 ${c.h}）：加大图形、缩短文字或减小字号`)
  }
  // Children drawn over their container's title, or shapes inside a frame over its title, hide it.
  for (const { c, area, free } of texts) {
    if (free || !(containers.has(c.id) || frames.has(c.id))) continue
    for (const d of shapes) {
      if (d !== c && (ancestors(d).has(c.id) || (frames.has(c.id) && contains(box(c), box(d)))) && grid(area).some(point => covers(parts.get(d.id), point))) {
        issue('label', `${name(d)}${where(d)} 挡住了 ${name(c)} 的标题：把它挪开`)
      }
    }
  }
  // draw.io wraps a label beside or below its shape at the shape's width (labelWidth, when set) under whiteSpace=wrap.
  // horizontal=0 turns a label a quarter round, as rotation does.
  const across = c => (+(c.style.rotation ?? 0) + (c.style.horizontal === '0' ? 90 : 0)) % 180 !== 0
  for (const { c, owner } of texts) {
    const words = parts.get(c.id).words, lines = words && lineCount(words, across(c))
    if (!owner && outside(c) && c.style.whiteSpace === 'wrap' && lines > c.label.split('\n').length) issue('text', `${name(c)} 在图形外的文字被折成 ${lines} 行：去掉 whiteSpace=wrap，或设更大的 labelWidth`)
  }
  // A shape a free text lies on: not one it belongs to, nor a frame drawn around it.
  const under = (c, area, d) => d !== c && !ancestors(c).has(d.id) && !(frames.has(d.id) && contains(box(d), area)) && grid(area).some(point => covers(parts.get(d.id), point))
  for (const { c, area, free, owner } of texts) {
    if (!free) continue
    for (const d of shapes) {
      if (!under(c, area, d)) continue
      if (owner !== c) { issue('label', `${owner ? `${edgeName(owner)}上的 ${name(c)}` : `${name(c)} 的文字`}压住了 ${name(d)}${where(d)}`); continue }
      // The shortest move that takes the label off the shape without putting it on another shape or text, added to
      // where the label already is; none when every way out lands on something.
      const b = parts.get(d.id).box, gap = 6
      const [move] = [[b.x - area.x - area.w - gap, 0], [b.x + b.w - area.x + gap, 0], [0, b.y - area.y - area.h - gap], [0, b.y + b.h - area.y + gap]]
        .filter(([dx, dy]) => { const moved = { ...area, x: area.x + dx, y: area.y + dy }; return !shapes.some(s => under(c, moved, s)) && !texts.some(t => t.c !== c && crossing(t.area, moved)) })
        .sort((m, n) => Math.abs(m[0] + m[1]) - Math.abs(n[0] + n[1]))
      issue('label', `${edgeName(c)}上的文字压住了 ${name(d)}${where(d)}：用 update 给这条线设 labelOffset${move ? `: { x: ${Math.round(c.offset.x + move[0])}, y: ${Math.round(c.offset.y + move[1])} }` : ''}，把文字挪${move ? '开' : '到空处'}`)
    }
  }
  const textName = ({ c, owner }) => owner ? `${edgeName(owner)}上的${owner === c ? '文字' : ` ${name(c)}`}` : `${name(c)} 的文字`
  for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
    const a = texts[i], b = texts[j]
    if ((a.free || b.free) && crossing(a.area, b.area)) issue('label', `${textName(a)}和${textName(b)}叠在一起`)
  }

  const edges = sampledEdges(cells, parts)
  const leaves = shapes.filter(c => !containers.has(c.id) && !frames.has(c.id))
  const spot = c => { const r = c && (parts.get(c.id)?.box ?? parts.get(c.id)?.text); return r && { x: r.x + r.w / 2, y: r.y + r.h / 2 } }
  const SIDE_NAMES = { north: '上边', south: '下边', west: '左边', east: '右边' }
  // The side of a shape, away from its text and any side left out, that faces a point best.
  const freeSide = (c, toward, out = []) => {
    const from = spot(c), [dx, dy] = toward ? [toward.x - from.x, toward.y - from.y] : [0, 0]
    return Object.keys(SIDES).filter(side => !labelSides(c).includes(side) && !out.includes(side))
      .reduce((best, side) => dx * SIDES[side][2] + dy * SIDES[side][3] > dx * SIDES[best][2] + dy * SIDES[best][3] ? side : best)
  }
  for (const { e, points } of edges) {
    const ends = new Set([e.source, e.target].filter(id => cells.has(id)).flatMap(id => [id, ...ancestors(cells.get(id))]))
    const crossed = leaves.filter(c => !ends.has(c.id) && points.filter(p => covers(parts.get(c.id), p)).length > 1)
    const around = routable(e, cells)
      ? '挪开挡路的图形，或用 stylePatch 给这条线设出口、入口（exitX/exitY/entryX/entryY），写入时走线会照着绕'
      : cells.get(e.source)?.vertex && cells.get(e.target)?.vertex
        ? "这条线不自动走线：用 stylePatch 设 libavoidRouting: '1'、edgeStyle: 'orthogonalEdgeStyle'、curved: '0'，写入时会自动绕开（原有折点由走线替换）；或挪开挡路的图形"
        : '这条线有一端没连在图形上，不会自动走线：挪开挡路的图形，或把两端连到图形上'
    for (const c of crossed) issue('edge-through', `${edgeName(e)}穿过 ${name(c)}${where(c)}：${around}`)
    for (const t of texts) {
      if (t.owner === e || crossed.includes(t.c) || points.filter(p => within(t.area, p, 1)).length <= 1) continue
      // A line leaving or entering a shape through the shape's own text, as below an icon: it goes from another side.
      const end = t.c.id === e.source ? 'exit' : t.c.id === e.target ? 'entry' : undefined
      if (!end) { issue('edge-text', `${edgeName(e)}压住了${textName(t)}：${around}`); continue }
      const side = freeSide(t.c, spot(cells.get(end === 'exit' ? e.target : e.source))), [x, y] = SIDES[side]
      issue('edge-text', `${edgeName(e)}从 ${name(t.c)} 自己的文字中间穿过：用 stylePatch 给连线设 ${end}X: ${x}、${end}Y: ${y}，从${SIDE_NAMES[side]}${end === 'exit' ? '出' : '进'}，避开文字`)
    }
  }
  // At a shape one line enters and the other leaves, the one that may (the leaving one first) takes another side.
  for (const pair of linesAlong(edges, parts)) {
    // A line with bends of its own goes back to routing as well, or it keeps its path.
    const at = sharedEnd(pair, parts), [e, end] = at?.ends.find(([e, end]) => freeEnd(e, end, cells) && cells.get(e.source)?.vertex && cells.get(e.target)?.vertex) ?? []
    if (!e) { issue('edge-along', `${edgeName(pair.a)}和${edgeName(pair.b)}有一段重合：用 stylePatch 让其中一条从图形的另一边出入（exitX/exitY/entryX/entryY），或挪开图形`); continue }
    const shape = cells.get(at.shape), side = freeSide(shape, spot(cells.get(end === 'source' ? e.target : e.source)), [at.side]), [x, y] = SIDES[side], key = end === 'source' ? 'exit' : 'entry'
    const change = routable(e, cells) ? `用 stylePatch 给${edgeName(e)}设 ${key}X: ${x}、${key}Y: ${y}` : `用 update 给${edgeName(e)}设 points: []（交回自动走线，原有折点由走线替换）和 stylePatch: { ${key}X: ${x}, ${key}Y: ${y} }`
    issue('edge-along', `${edgeName(pair.a)}和${edgeName(pair.b)}在 ${name(shape)} 的${SIDE_NAMES[at.side]}重合：${change}，从${SIDE_NAMES[side]}${key === 'exit' ? '出' : '进'}`)
  }

  const width = Math.round(parseFloat(svg.getAttribute('width'))), height = Math.round(parseFloat(svg.getAttribute('height')))
  const result = { width, height, issues }
  const fonts = [...parts.values()].flatMap(part => part.fonts)
  if (!target || !width || !fonts.length) return result
  const smallest = Math.min(...fonts)
  // The figure is scaled to fit the target's width and the height it may take there, no further than
  // brings its smallest font to maxPt; that font must then be at least minPt.
  const px = mm => mm / 25.4 * 96
  const tallest = Math.min(target.pageMm, target.mm * 1.5)
  const byWidth = px(target.mm) / (width + 2 * border), byHeight = px(tallest) / (height + 2 * border)
  const scale = Math.min(byWidth, byHeight, target.maxPt / (smallest * 0.75))
  const smallestPt = smallest * scale * 0.75
  // Shown rounded down, so a font just under the minimum never reads as enough.
  result.smallestPt = Math.floor(smallestPt * 10 + 1e-9) / 10
  if (smallestPt < target.minPt) {
    const most = mm => Math.floor(px(mm) * smallest * 0.75 / target.minPt) - 2 * border
    const short = `最小字号只有 ${result.smallestPt} pt，要 ${target.minPt} pt 以上`
    issue(byWidth <= byHeight ? 'font' : 'shape', byWidth <= byHeight
      ? `缩到${target.label}的宽度（${target.mm} mm）时${short}：图宽不能超过 ${most(target.mm)} px（现在 ${width} px）。可以把并排的图形改成上下排、合并或删掉次要的图形、缩短文字，或加大字号`
      : `${target.label}里图最高 ${Math.round(tallest)} mm，缩到这个高度时${short}：图高不能超过 ${most(tallest)} px（现在 ${height} px）。可以把上下排的部分改成横向，或拆成并排的几列`)
  }
  return result
}
