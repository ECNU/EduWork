// Drives draw.io's embed mode (embed=1, proto=json) in the frame, offline:
// load one page, route its edges (route.js), check it as draw.io draws it
// (check.js) and export it. The renderer calls window.diagram.render for each job.
const frame = document.getElementById('editor')
const waiters = []
// After draw.io missed a reply, a late one could answer a later job: the page is not used again.
let broken = false
addEventListener('message', event => {
  if (event.source !== frame.contentWindow || typeof event.data !== 'string') return
  let message
  try { message = JSON.parse(event.data) } catch { return }
  const index = waiters.findIndex(waiter => waiter.event === message.event)
  if (index >= 0) waiters.splice(index, 1)[0].resolve(message)
})
function next(event, ms = 30000) {
  return new Promise((resolve, reject) => {
    const waiter = { event, resolve }
    waiters.push(waiter)
    setTimeout(() => {
      const index = waiters.indexOf(waiter)
      if (index >= 0) { waiters.splice(index, 1); broken = true; reject(new Error(`draw.io sent no ${event} in ${ms} ms`)) }
    }, ms)
  })
}
const send = async (message, event = message.action) => {
  const reply = next(event)
  frame.contentWindow.postMessage(JSON.stringify(message), '*')
  return reply
}

const ready = (async () => {
  frame.src = '/index.html?' + new URLSearchParams({ embed: '1', proto: 'json', spin: '0', stealth: '1', lang: 'zh' })
  await next('init')
})()

// An export's data, a data URL or the text itself: SVG as text, images as base64.
function decode(data) {
  if (!data.startsWith('data:')) return { text: data }
  const comma = data.indexOf(','), head = data.slice(0, comma), body = data.slice(comma + 1)
  if (!head.endsWith(';base64')) return { text: decodeURIComponent(body) }
  if (!head.startsWith('data:image/svg')) return { base64: body }
  return { text: new TextDecoder().decode(Uint8Array.from(atob(body), c => c.charCodeAt(0))) }
}
function svgSize(text) {
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement
  return { width: parseFloat(svg.getAttribute('width')), height: parseFloat(svg.getAttribute('height')) }
}
// The margin an export leaves around the figure, px on each side; the size checks count it too.
const BORDER = 10
const exported = async (format, scale = 1, border = BORDER, background) => {
  const data = decode((await send({ action: 'export', format, scale, border, background, embedImages: true })).data)
  return { format, ...data, ...data.text !== undefined && svgSize(data.text) }
}

const load = file => send({ action: 'load', autosave: 0, xml: new XMLSerializer().serializeToString(file) })
// The loaded page as draw.io draws it, in the document while body runs on it.
async function drawn(body) {
  const svg = new DOMParser().parseFromString((await exported('svg', 1, 0)).text, 'image/svg+xml').documentElement
  const place = document.getElementById('drawn')
  place.replaceChildren(document.importNode(svg, true))
  try { return body(place.firstElementChild) } finally { place.replaceChildren() }
}

// The file draw.io holds, as it saves it: its page uncompressed.
async function saved() {
  const { xml } = await send({ action: 'export', format: 'xml' })
  return readFile(xml.replace(/(<diagram\b[^>]*>)([^<]+)(<\/diagram>)/, (_, open, packed, close) => open + frame.contentWindow.Graph.decompress(packed) + close))
}
async function layout(file) {
  await load(file)
  await send({ action: 'layout', layouts: 'libavoid' })
  return saved()
}

/**
 * @param job.xml - one page as an uncompressed mxfile.
 * @param job.route - route its edges first (route.js); the routed page is returned as xml.
 * @param job.check - { target } to check the page for the size target allows (purposes.js; null for none).
 * @param job.exports - [{ format: 'xmlsvg' | 'svg' | 'xmlpng' | 'png', scale, border }].
 * @returns the routed page, the check, when asked for, and the exports.
 */
async function render({ xml, route = false, check, exports = [] }) {
  await ready
  const file = readFile(xml)
  const errors = validate(file)
  if (errors.length) throw new Error(`图有 ${errors.length} 处问题：\n- ${errors.slice(0, 20).join('\n- ')}`)
  if (route) {
    // Lines laid along each other where one enters a shape and the other leaves it are routed again apart, and
    // lines that turned out of the side of a shape to reach one straight across go out of the facing side, three
    // times at most (route.js separate, faceAcross).
    const avoid = new Map(), apart = async () => { const turned = faceAcross(file, avoid); await load(file); return await drawn(svg => separate(file, svg, avoid)) || turned }
    if (await routeEdges(file, layout, avoid)) for (let again = 0; again < 3 && await apart(); again++) await routeEdges(file, layout, avoid)
  }
  await load(file)
  const result = { exports: [], ...route && { xml: new XMLSerializer().serializeToString(file) } }
  if (check) result.check = await drawn(svg => checkDiagram(file, svg, check.target, BORDER))
  // A picture goes into documents and slides as it is: without a background of its own it is white, not see-through.
  const own = file.querySelector('mxGraphModel')?.getAttribute('background')
  const background = own && own !== 'none' ? undefined : '#ffffff'
  for (const { format, scale, border } of exports) result.exports.push(await exported(format, scale, border, format.endsWith('png') ? background : undefined))
  return result
}

window.diagram = { ready: ready.then(() => true), render: job => render(job).catch(error => ({ error: error.message, broken })) }
