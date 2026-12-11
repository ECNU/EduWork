// Routes a page's orthogonal edges around its shapes with draw.io's libavoid
// layout, without moving a shape. An edge does not attach to a side its end's
// text lies outside of, as below an icon: in the copy draw.io lays out, that
// side is left out of the end's port constraint, as is a side where it ran
// along another line (separate). The file keeps only the routes, so each
// routing follows where the text is now.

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
    const [e, end] = at?.ends.find(([e, end]) => routable(e, cells) && freeEnd(e, end, cells) && !avoid.get(e.id)?.[end].includes(at.side)) ?? []
    if (!e) continue
    const sides = avoid.get(e.id) ?? { source: [], target: [] }, taken = [...labelSides(cells.get(e[end])), ...sides[end], at.side]
    if (Object.keys(SIDES).every(side => taken.includes(side))) continue
    sides[end].push(at.side)
    avoid.set(e.id, sides)
    added = true
  }
  return added
}
