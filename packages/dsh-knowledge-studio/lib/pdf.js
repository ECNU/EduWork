import { parsePdfDocument } from './parser.js'

export async function parsePdfBytes({ path, bytes, maxChunkChars = 1200 }) {
  const { extractPdfText } = await import('./pdf-runtime.js')
  // DSH returns Buffer, a Uint8Array subclass rejected by PDF.js. Copy just this view.
  const result = await extractPdfText(new Uint8Array(bytes))
  const pages = Array.isArray(result.text) ? result.text : [result.text]
  return parsePdfDocument({ path, pages, maxChunkChars })
}
