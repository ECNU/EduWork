// Routes a page's orthogonal edges around its shapes with draw.io's libavoid
// layout, without moving a shape. An edge does not attach to a side its end's
// text lies outside of, as below an icon: in the copy draw.io lays out, that
// side is left out of the end's port constraint, as is a side where it ran
// along another line (separate), and every side but the one facing the
// other end's shape when it turned out of another side (faceAcross). The file
// keeps only the routes, so each routing follows where the text is now.

const setStyle = (cell, key, value) => {
  const parts = (cell.getAttribute('style') ?? '').split(';').filter(part => part && !part.startsWith(`${key}=`))
  cell.setAttribute('style', [...parts, `${key}=${value}`, ''].join(';'))
}

/** The file draw.io lays out: only the edges to route, as draw.io's layout routes every edge it sees. */
function layoutCopy(file, cells, ids, avoid) {
  const copy = file.cloneNode(true), keep = new Set(ids), elements = cellsOf(copy).cells
  const gone = new Set([...elements.keys()].filter(id => !keep.has(id) && cells.get(id).edge))
  // A label or other cell inside a dropped edge goes with it.
  for (let grew = true; grew;) {
    grew = false
    for (const id of elements.keys()) if (!gone.has(id) && gone.has(cells.get(id).parent)) { gone.add(id); grew = true }
  }
  for (const id of gone) elements.get(id).remove()
  for (const id of ids) {
    const c = cells.get(id), cell = innerCell(elements.get(id))
    for (const end of ['source', 'target']) {
      const taken = [...labelSides(cells.get(c[end])), ...avoid.get(id)?.[end] ?? []]
      if (!taken.length || !freeEnd(c, end, cells)) continue
      setStyle(cell, ENDS[end][1], Object.keys(SIDES).filter(side => !taken.includes(side)).join(','))
    }
  }
  return copy
}

/**
 * Route the file's routable edges (check.js) in place: each takes the path draw.io's layout gives it and is
 * marked libavoidRouting=1, so the canvas keeps routing it when its shapes move.
 * @param layout - loads a file in draw.io, lays out its edges with libavoid and returns the file draw.io saves.
 * @param avoid - edge id -> { source, target }: sides of its end shapes it keeps off (separate).
 * @returns whether there was an edge to route.
 */
async function routeEdges(file, layout, avoid = new Map()) {
  const cells = readCells(file)
  const ids = [...cells.values()].filter(c => routable(c, cells)).map(c => c.id)
  if (!ids.length) return false
  const routed = cellsOf(await layout(layoutCopy(file, cells, ids, avoid))).cells, elements = cellsOf(file).cells
  for (const id of ids) {
    const cell = innerCell(elements.get(id)), path = innerCell(routed.get(id))
    cell.querySelector(':scope > mxGeometry')?.remove()
    cell.append(file.importNode(path.querySelector(':scope > mxGeometry'), true))
    setStyle(cell, 'libavoidRouting', '1')
  }
  return true
}

/**
 * Lines the router laid along each other where one enters a shape and the other leaves it (check.js sharedEnd):
 * the first of them free to (the leaving one) keeps off that side of the shape when routed again, while it has
 * another side left.
 * @param svg - the routed page as draw.io draws it, in the document.
 * @returns whether a side was added to avoid.
 */
function separate(file, svg, avoid) {
  const cells = readCells(file), parts = drawnParts(svg)
  let added = false
  for (const pair of linesAlong(sampledEdges(cells, parts), parts)) {
    const at = sharedEnd(pair, parts)
    // The end must still have a side left once it keeps off this one; else the other end may take another.
    const left = (e, end) => { const taken = [...labelSides(cells.get(e[end])), ...avoid.get(e.id)?.[end] ?? [], at.side]; return Object.keys(SIDES).some(side => !taken.includes(side)) }
    const [e, end] = at?.ends.find(([e, end]) => routable(e, cells) && freeEnd(e, end, cells) && !avoid.get(e.id)?.[end].includes(at.side) && left(e, end)) ?? []
    if (!e) continue
    const sides = avoid.get(e.id) ?? { source: [], target: [] }
    sides[end].push(at.side)
    avoid.set(e.id, sides)
    added = true
  }
  return added
}

/** Where a shape's own place is measured from on the page: the corner of the shape it is in, if any. */
function origin(c, cells) {
  let x = 0, y = 0
  for (let p = cells.get(c.parent); p?.vertex; p = cells.get(p.parent)) { x += p.x; y += p.y }
  return { x, y }
}
const pageBox = (c, cells) => { const o = origin(c, cells); return { x: o.x + c.x, y: o.y + c.y, w: c.w, h: c.h } }

/** The side of a box straight across from another, as its bottom is when the other lies below and overlaps it from left to right. */
function facing(from, to) {
  const across = Math.min(from.x + from.w, to.x + to.w) > Math.max(from.x, to.x), along = Math.min(from.y + from.h, to.y + to.h) > Math.max(from.y, to.y)
  return across && to.y >= from.y + from.h ? 'south' : across && to.y + to.h <= from.y ? 'north'
    : along && to.x >= from.x + from.w ? 'east' : along && to.x + to.w <= from.x ? 'west' : undefined
}

/**
 * The room between two boxes straight across from each other: the gap between them, as wide as both together, as a
 * line held to the facing sides may leave and enter anywhere along them.
 */
function between(a, b) {
  if (Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x)) {
    const x = Math.min(a.x, b.x), y = Math.min(a.y + a.h, b.y + b.h)
    return { x, w: Math.max(a.x + a.w, b.x + b.w) - x, y, h: Math.max(a.y, b.y) - y }
  }
  const x = Math.min(a.x + a.w, b.x + b.w), y = Math.min(a.y, b.y)
  return { x, w: Math.max(a.x, b.x) - x, y, h: Math.max(a.y + a.h, b.y + b.h) - y }
}
const meet = (A, B) => Math.min(A.x + A.w, B.x + B.w) > Math.max(A.x, B.x) && Math.min(A.y + A.h, B.y + B.h) > Math.max(A.y, B.y)
const holds = (A, B) => A.x <= B.x && A.y <= B.y && A.x + A.w >= B.x + B.w && A.y + A.h >= B.y + B.h

/** The side of a box a line goes out of to its first bend. */
const sideTo = (box, p) => p.y >= box.y + box.h ? 'south' : p.y <= box.y ? 'north' : p.x >= box.x + box.w ? 'east' : 'west'

/**
 * Ends the router took out of the side of a shape to reach one straight across, as the shortest way from a box to
 * one below it may leave by the box's side and turn down: such an end keeps off every other side when routed
 * again, while the facing side is open to it. Only these ends are held: draw.io spreads a held end over pins along
 * the side, and with none in the middle a line that was straight would get a step.
 * @returns whether a side was added to avoid.
 */
function faceAcross(file, avoid) {
  const cells = readCells(file), elements = cellsOf(file).cells
  const ancestors = c => { const out = []; for (let p = cells.get(c.parent); p; p = cells.get(p.parent)) out.push(p.id); return out }
  let added = false
  for (const e of cells.values()) {
    const ends = [cells.get(e.source), cells.get(e.target)]
    // A container sized by its children (transparentBounds) is drawn elsewhere than its geometry says.
    if (!routable(e, cells) || ends.some(c => c.style.transparentBounds === '1')) continue
    const [S, T] = ends.map(c => pageBox(c, cells))
    if (!facing(S, T)) continue
    // A shape in the way between them: the router went round it, as it should.
    const room = between(S, T), skip = new Set([e.source, e.target, ...ends.flatMap(ancestors)])
    const blocked = [...cells.values()].some(c => {
      if (!c.vertex || skip.has(c.id) || !(c.w > 0 && c.h > 0)) return false
      const box = pageBox(c, cells)
      return meet(box, room) && !(holds(box, S) && holds(box, T))
    })
    if (blocked) continue
    const o = origin(e, cells)
    const bends = [...innerCell(elements.get(e.id)).querySelectorAll(':scope > mxGeometry > Array[as="points"] > mxPoint')]
      .map(p => ({ x: o.x + +p.getAttribute('x'), y: o.y + +p.getAttribute('y') }))
    if (!bends.length) continue
    for (const [end, box, other, bend] of [['source', S, T, bends[0]], ['target', T, S, bends.at(-1)]]) {
      const side = facing(box, other), sides = avoid.get(e.id) ?? { source: [], target: [] }
      if (!freeEnd(e, end, cells) || sideTo(box, bend) === side || [...labelSides(cells.get(e[end])), ...sides[end]].includes(side)) continue
      sides[end].push(...Object.keys(SIDES).filter(s => s !== side && !sides[end].includes(s)))
      avoid.set(e.id, sides)
      added = true
    }
  }
  return added
}
