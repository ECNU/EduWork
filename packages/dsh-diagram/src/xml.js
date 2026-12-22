import { DOMParser, XMLSerializer } from '@xmldom/xmldom'
import pako from 'pako'

const serializer = new XMLSerializer()

export const EMPTY_DRAWIO = '<mxfile host="DSH" compressed="false"><diagram id="page-1" name="Page-1"><mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>'

export function inspectDrawio(source, includeXml = false) {
  const document = parseDrawio(source || EMPTY_DRAWIO)
  const pages = pageNodes(document).map((page, index) => {
    const model = modelForPage(page)
    const cells = Array.from(model.getElementsByTagName('mxCell'))
    const nodeCells = cells.filter(cell => cell.getAttribute('vertex') === '1')
    const edgeCells = cells.filter(cell => cell.getAttribute('edge') === '1')
    const childMap = new Map()
    for (const cell of nodeCells) {
      childMap.set(cell.getAttribute('id'), [])
    }
    for (const cell of nodeCells) {
      const parentId = cell.getAttribute('parent')
      if (parentId && childMap.has(parentId)) {
        childMap.get(parentId).push(cell.getAttribute('id'))
      }
    }
    return {
      index,
      id: page.getAttribute('id') || `page-${index + 1}`,
      name: page.getAttribute('name') || `Page-${index + 1}`,
      nodes: nodeCells.map(cell => {
        const id = cell.getAttribute('id')
        const rawValue = cell.getAttribute('value') || ''
        return {
          ...cellSummary(cell),
          plainText: stripHtml(rawValue),
          children: childMap.get(id) || [],
        }
      }),
      edges: edgeCells.map(cell => {
        const rawValue = cell.getAttribute('value') || ''
        return {
          id: cell.getAttribute('id'),
          label: rawValue,
          plainText: stripHtml(rawValue),
          source: cell.getAttribute('source') || '',
          target: cell.getAttribute('target') || '',
          style: cell.getAttribute('style') || '',
          ...edgeGeometry(cell),
        }
      }),
    }
  })
  return { pages, ...(includeXml ? { xml: serializer.serializeToString(document) } : {}) }
}

export const editDrawio = (source, operations, pageSelector) => editDrawioPage(source, operations, pageSelector).xml

/**
 * Apply operations to a file: the file, with the index of the page whose shapes or lines they changed, if any.
 * Shape and line operations act on the selected page only; page operations add, delete or rename whole pages.
 */
export function editDrawioPage(source, operations, pageSelector) {
  const document = parseDrawio(source || EMPTY_DRAWIO)
  let pages = pageNodes(document)
  let currentPage = selectPage(pages, pageSelector)
  let model = modelForPage(currentPage)
  let root = model.getElementsByTagName('root')[0]
  if (!root) throw new Error('The selected page has no mxGraphModel/root element.')
  let edited

  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') throw new Error('Every operation must be an object.')
    const { type } = operation
    if (type === 'add_page') {
      const taken = new Set(pages.flatMap(page => [page.getAttribute('id'), page.getAttribute('name')]))
      if (operation.id && taken.has(operation.id)) throw new Error(`A page with ID or name "${operation.id}" already exists.`)
      let n = pages.length + 1
      while (taken.has(`page-${n}`)) n++
      const newPageId = operation.id || `page-${n}`
      const newPageName = operation.name || `Page-${pages.length + 1}`
      const newDiagram = document.createElement('diagram')
      newDiagram.setAttribute('id', newPageId)
      newDiagram.setAttribute('name', newPageName)
      const templateDoc = parseDrawio(EMPTY_DRAWIO)
      const templateModel = modelForPage(pageNodes(templateDoc)[0])
      newDiagram.appendChild(document.importNode(templateModel, true))
      document.documentElement.appendChild(newDiagram)
      pages = pageNodes(document)
      continue
    }
    if (type === 'delete_page') {
      if (pages.length <= 1) throw new Error('Cannot delete the only remaining diagram page.')
      const targetPage = selectPage(pages, operation.page)
      document.documentElement.removeChild(targetPage)
      if (edited === targetPage) edited = undefined
      pages = pageNodes(document)
      if (currentPage === targetPage) {
        currentPage = pages[0]
        model = modelForPage(currentPage)
        root = model.getElementsByTagName('root')[0]
      }
      continue
    }
    if (type === 'rename_page') {
      const targetPage = operation.page !== undefined ? selectPage(pages, operation.page) : currentPage
      const newName = required(operation.name, 'rename_page.name')
      targetPage.setAttribute('name', newName)
      continue
    }

    applyOperation(document, root, operation)
    edited = currentPage
  }

  replacePageModel(document, currentPage, model)
  document.documentElement.setAttribute('compressed', 'false')
  document.documentElement.setAttribute('modified', new Date().toISOString())
  return { xml: serializer.serializeToString(document), page: edited && pageNodes(document).indexOf(edited) }
}

export function normalizeDrawio(source) {
  const document = parseDrawio(source || EMPTY_DRAWIO)
  for (const page of pageNodes(document)) replacePageModel(document, page, modelForPage(page))
  document.documentElement.setAttribute('compressed', 'false')
  return serializer.serializeToString(document)
}

export const pageCount = source => pageNodes(parseDrawio(source || EMPTY_DRAWIO)).length

/** One page of a file, as an uncompressed mxfile of its own, and how many edges it has. */
export function pageDrawio(source, pageSelector) {
  const document = parseDrawio(source || EMPTY_DRAWIO)
  const page = selectPage(pageNodes(document), pageSelector), model = modelForPage(page)
  for (const other of pageNodes(document)) if (other !== page) document.documentElement.removeChild(other)
  replacePageModel(document, page, model)
  document.documentElement.setAttribute('compressed', 'false')
  const edges = cellsIn(model).filter(cell => cell.getAttribute('edge') === '1').length
  return { name: page.getAttribute('name') || page.getAttribute('id') || '', edges, xml: serializer.serializeToString(document) }
}

/** The file with one page's model replaced by that of a page on its own (pageDrawio). */
export function withPage(source, pageSelector, pageXml) {
  const document = parseDrawio(source || EMPTY_DRAWIO)
  replacePageModel(document, selectPage(pageNodes(document), pageSelector), modelForPage(pageNodes(parseDrawio(pageXml))[0]))
  document.documentElement.setAttribute('compressed', 'false')
  return serializer.serializeToString(document)
}

export function stripHtml(input) {
  if (!input || typeof input !== 'string') return ''
  return input
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

export function patchStyle(currentStyle = '', patch = {}) {
  const parts = currentStyle.split(';').map(s => s.trim()).filter(Boolean)
  const map = new Map()
  const bareKeys = []
  for (const part of parts) {
    const eqIdx = part.indexOf('=')
    if (eqIdx >= 0) {
      map.set(part.slice(0, eqIdx), part.slice(eqIdx + 1))
    } else {
      bareKeys.push(part)
    }
  }
  for (const [key, val] of Object.entries(patch)) {
    if (val === null || val === undefined || val === '') {
      map.delete(key)
    } else {
      map.set(key, String(val))
    }
  }
  const serialized = [
    ...bareKeys,
    ...Array.from(map.entries()).map(([k, v]) => `${k}=${v}`),
  ].join(';')
  return serialized ? `${serialized};` : ''
}

function applyOperation(document, root, operation) {
  if (!operation || typeof operation !== 'object') throw new Error('Every operation must be an object.')
  const type = operation.type
  if (type === 'add_node') {
    const id = required(operation.id, 'add_node.id')
    assertMissing(root, id)
    const cell = document.createElement('mxCell')
    cell.setAttribute('id', id)
    cell.setAttribute('value', stringValue(operation.label))
    cell.setAttribute('style', operation.style || 'rounded=1;whiteSpace=wrap;html=1;')
    cell.setAttribute('vertex', '1')
    cell.setAttribute('parent', operation.parent || '1')
    const geometry = document.createElement('mxGeometry')
    geometry.setAttribute('x', numberValue(operation.x, 0))
    geometry.setAttribute('y', numberValue(operation.y, 0))
    geometry.setAttribute('width', numberValue(operation.width, 120))
    geometry.setAttribute('height', numberValue(operation.height, 60))
    geometry.setAttribute('as', 'geometry')
    cell.appendChild(geometry)
    root.appendChild(cell)
    return
  }
  if (type === 'add_edge') {
    const id = required(operation.id, 'add_edge.id')
    const source = required(operation.source, 'add_edge.source')
    const target = required(operation.target, 'add_edge.target')
    assertMissing(root, id)
    assertCell(root, source)
    assertCell(root, target)
    const cell = document.createElement('mxCell')
    cell.setAttribute('id', id)
    cell.setAttribute('value', stringValue(operation.label))
    cell.setAttribute('style', operation.style || 'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;')
    cell.setAttribute('edge', '1')
    cell.setAttribute('parent', operation.parent || '1')
    cell.setAttribute('source', source)
    cell.setAttribute('target', target)
    const geometry = document.createElement('mxGeometry')
    geometry.setAttribute('relative', '1')
    geometry.setAttribute('as', 'geometry')
    cell.appendChild(geometry)
    root.appendChild(cell)
    return
  }
  if (type === 'update') {
    const cell = assertCell(root, required(operation.id, 'update.id'))
    if (operation.label !== undefined) cell.setAttribute('value', stringValue(operation.label))
    if (operation.style !== undefined) cell.setAttribute('style', stringValue(operation.style))
    if (operation.stylePatch && typeof operation.stylePatch === 'object') {
      const current = cell.getAttribute('style') || ''
      cell.setAttribute('style', patchStyle(current, operation.stylePatch))
    }
    if (operation.parent !== undefined) cell.setAttribute('parent', stringValue(operation.parent))
    for (const end of ['source', 'target']) {
      if (operation[end] === undefined) continue
      if (cell.getAttribute('edge') !== '1') throw new Error(`update.${end} applies to an edge; ${operation.id} is not one.`)
      cell.setAttribute(end, assertCell(root, required(operation[end], `update.${end}`)).getAttribute('id'))
    }
    const edge = cell.getAttribute('edge') === '1'
    const own = edge ? ['points', 'labelOffset'] : ['x', 'y', 'width', 'height'], other = edge ? ['x', 'y', 'width', 'height'] : ['points', 'labelOffset']
    const misplaced = other.find(key => operation[key] !== undefined)
    if (misplaced) throw new Error(edge ? `update.${misplaced} applies to a shape; ${operation.id} is an edge (its bends are points, its label moves with labelOffset).` : `update.${misplaced} applies to an edge; ${operation.id} is not one.`)
    if (!own.some(key => operation[key] !== undefined)) return
    let geometry = childElement(cell, 'mxGeometry')
    if (!geometry) {
      geometry = document.createElement('mxGeometry')
      if (edge) geometry.setAttribute('relative', '1')
      geometry.setAttribute('as', 'geometry')
      cell.appendChild(geometry)
    }
    if (!edge) {
      for (const key of own) if (operation[key] !== undefined) geometry.setAttribute(key, numberValue(operation[key], 0))
      return
    }
    const point = ({ x, y }, as) => {
      const element = document.createElement('mxPoint')
      element.setAttribute('x', numberValue(x, 0))
      element.setAttribute('y', numberValue(y, 0))
      if (as) element.setAttribute('as', as)
      return element
    }
    if (operation.points !== undefined) {
      const bends = childElement(geometry, 'Array', 'points')
      if (bends) geometry.removeChild(bends)
      // Bends given decide the route (check.js routable): an edge keeps its own; given none, it is routed around the shapes.
      cell.setAttribute('style', patchStyle(cell.getAttribute('style') || '', { libavoidRouting: operation.points.length ? null : '1' }))
      if (operation.points.length) {
        const array = document.createElement('Array')
        array.setAttribute('as', 'points')
        for (const bend of operation.points) array.appendChild(point(bend))
        geometry.appendChild(array)
      }
    }
    if (operation.labelOffset !== undefined) {
      const offset = childElement(geometry, 'mxPoint', 'offset')
      if (offset) geometry.removeChild(offset)
      if (Number(operation.labelOffset.x ?? 0) || Number(operation.labelOffset.y ?? 0)) geometry.appendChild(point(operation.labelOffset, 'offset'))
    }
    return
  }
  if (type === 'delete') {
    removeCells(root, required(operation.id, 'delete.id'))
    return
  }
  throw new Error(`Unsupported operation type: ${String(type)}`)
}

function removeCells(root, id) {
  assertCell(root, id)
  const remove = new Set([id])
  let changed = true
  while (changed) {
    changed = false
    for (const cell of cellsIn(root)) {
      const cellId = cell.getAttribute('id')
      if (!remove.has(cellId) && remove.has(cell.getAttribute('parent'))) {
        remove.add(cellId)
        changed = true
      }
    }
  }
  for (const cell of cellsIn(root)) {
    if (remove.has(cell.getAttribute('source')) || remove.has(cell.getAttribute('target'))) remove.add(cell.getAttribute('id'))
  }
  for (const cell of cellsIn(root)) if (remove.has(cell.getAttribute('id'))) cell.parentNode?.removeChild(cell)
}

function cellSummary(cell) {
  const geometry = childElement(cell, 'mxGeometry')
  return {
    id: cell.getAttribute('id'),
    label: cell.getAttribute('value') || '',
    parent: cell.getAttribute('parent') || '',
    style: cell.getAttribute('style') || '',
    geometry: geometry ? {
      x: numericAttribute(geometry, 'x'),
      y: numericAttribute(geometry, 'y'),
      width: numericAttribute(geometry, 'width'),
      height: numericAttribute(geometry, 'height'),
    } : null,
  }
}

function parseDrawio(source) {
  const errors = []
  const parser = new DOMParser({ onError: (level, message) => { if (level !== 'warning') errors.push(message) } })
  let document
  try {
    document = parser.parseFromString(source, 'application/xml')
  } catch (error) {
    throw new Error(`Invalid Draw.io XML: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (errors.length || document.getElementsByTagName('parsererror').length) throw new Error(`Invalid Draw.io XML: ${errors[0] || 'parse error'}`)
  if (document.documentElement.nodeName === 'mxGraphModel') {
    const wrapper = parser.parseFromString(EMPTY_DRAWIO, 'application/xml')
    const diagram = wrapper.getElementsByTagName('diagram')[0]
    while (diagram.firstChild) diagram.removeChild(diagram.firstChild)
    diagram.appendChild(wrapper.importNode(document.documentElement, true))
    document = wrapper
  }
  if (document.documentElement.nodeName !== 'mxfile') throw new Error('Expected an mxfile or mxGraphModel root element.')
  if (!pageNodes(document).length) throw new Error('The Draw.io document contains no diagram page.')
  return document
}

function pageNodes(document) {
  return Array.from(document.documentElement.childNodes).filter(node => node.nodeType === 1 && node.nodeName === 'diagram')
}

function selectPage(pages, selector) {
  if (selector === undefined || selector === null || selector === '') return pages[0]
  if (typeof selector === 'number') {
    const page = pages[selector]
    if (!page) throw new Error(`Page index ${selector} does not exist.`)
    return page
  }
  const matches = pages.filter(candidate => candidate.getAttribute('id') === selector || candidate.getAttribute('name') === selector)
  if (matches.length > 1) throw new Error(`"${selector}" names more than one page; give the page's index instead.`)
  if (!matches.length) throw new Error(`Page ${selector} does not exist.`)
  return matches[0]
}

function modelForPage(page) {
  const element = Array.from(page.childNodes).find(node => node.nodeType === 1 && node.nodeName === 'mxGraphModel')
  if (element) return element
  const encoded = (page.textContent || '').trim()
  if (!encoded) throw new Error(`Page ${page.getAttribute('name') || ''} has no graph model.`)
  try {
    const decoded = decodeURIComponent(pako.inflateRaw(Buffer.from(encoded, 'base64'), { to: 'string' }))
    return parseModel(decoded)
  } catch (error) {
    throw new Error(`Unable to decompress page ${page.getAttribute('name') || ''}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function parseModel(xml) {
  const document = new DOMParser().parseFromString(xml, 'application/xml')
  if (document.documentElement.nodeName !== 'mxGraphModel') throw new Error('Decoded page is not an mxGraphModel.')
  return document.documentElement
}

function replacePageModel(document, page, model) {
  while (page.firstChild) page.removeChild(page.firstChild)
  page.appendChild(document.importNode(model, true))
}

function cellsIn(root) {
  return Array.from(root.getElementsByTagName('mxCell'))
}

function assertCell(root, id) {
  const cell = cellsIn(root).find(candidate => candidate.getAttribute('id') === id)
  if (!cell) throw new Error(`Cell ${id} does not exist.`)
  return cell
}

function assertMissing(root, id) {
  if (cellsIn(root).some(candidate => candidate.getAttribute('id') === id)) throw new Error(`Cell ${id} already exists.`)
}

function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required.`)
  return value
}

function stringValue(value) {
  return value === undefined || value === null ? '' : String(value)
}

function numberValue(value, fallback) {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isFinite(number)) throw new Error(`Expected a finite number, received ${String(value)}.`)
  return String(number)
}

function childElement(element, name, as) {
  return Array.from(element.childNodes).find(node => node.nodeType === 1 && node.nodeName === name && (as === undefined || node.getAttribute('as') === as))
}

// An edge's own bends, and how far its label is moved from where draw.io puts it.
function edgeGeometry(cell) {
  const geometry = childElement(cell, 'mxGeometry')
  const point = element => ({ x: numericAttribute(element, 'x') ?? 0, y: numericAttribute(element, 'y') ?? 0 })
  const bends = geometry && childElement(geometry, 'Array', 'points'), offset = geometry && childElement(geometry, 'mxPoint', 'offset')
  return {
    points: bends ? Array.from(bends.childNodes).filter(node => node.nodeType === 1 && node.nodeName === 'mxPoint').map(point) : [],
    labelOffset: offset ? point(offset) : { x: 0, y: 0 },
  }
}

function numericAttribute(element, key) {
  const value = element.getAttribute(key)
  return value === '' ? null : Number(value)
}
