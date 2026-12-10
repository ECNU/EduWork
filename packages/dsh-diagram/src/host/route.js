// Routes a page's orthogonal edges around its shapes with draw.io's libavoid
// layout, without moving a shape. An edge does not attach to a side its end's
// text lies outside of, as below an icon: in the copy draw.io lays out, that
// side is left out of the end's port constraint. The file keeps only the
// routes, so each routing follows where the text is now.

const setStyle = (cell, key, value) => {
  const parts = (cell.getAttribute('style') ?? '').split(';').filter(part => part && !part.startsWith(`${key}=`))
  cell.setAttribute('style', [...parts, `${key}=${value}`, ''].join(';'))
}

/** The file draw.io lays out: only the edges to route, as draw.io's layout routes every edge it sees. */
function layoutCopy(file, cells, ids) {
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
    for (const [end, fixed, constraint] of [['source', 'exitX', 'sourcePortConstraint'], ['target', 'entryX', 'targetPortConstraint']]) {
      const shape = cells.get(c[end]), taken = labelSides(shape)
      if (!taken.length || c.style[fixed] !== undefined || c.style[constraint] !== undefined || shape.style.portConstraint !== undefined) continue
      setStyle(cell, constraint, Object.keys(SIDES).filter(side => !taken.includes(side)).join(','))
    }
  }
  return copy
}

/**
 * Route the file's routable edges (check.js) in place: each takes the path draw.io's layout gives it and is
 * marked libavoidRouting=1, so the canvas keeps routing it when its shapes move.
 * @param layout - loads a file in draw.io, lays out its edges with libavoid and returns the file draw.io saves.
 */
async function routeEdges(file, layout) {
  const cells = readCells(file)
  const ids = [...cells.values()].filter(c => routable(c, cells)).map(c => c.id)
  if (!ids.length) return
  const routed = cellsOf(await layout(layoutCopy(file, cells, ids))).cells, elements = cellsOf(file).cells
  for (const id of ids) {
    const cell = innerCell(elements.get(id)), path = innerCell(routed.get(id))
    cell.querySelector(':scope > mxGeometry')?.remove()
    cell.append(file.importNode(path.querySelector(':scope > mxGeometry'), true))
    setStyle(cell, 'libavoidRouting', '1')
  }
}
