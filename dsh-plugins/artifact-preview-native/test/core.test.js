import assert from 'node:assert/strict'
import test from 'node:test'
import { PREVIEW_ERROR_CODES, assertInlinePreviewSize, isOfficePreview, isStreamPreview, isTextPreview, parseByteRange, previewError, previewLimit, previewType } from '../lib/core.js'

test('supports safe bounded inline preview formats', () => {
  assert.equal(previewType('report.PDF'), 'application/pdf')
  assert.equal(previewType('notes.md'), 'text/markdown')
  assert.equal(previewType('slides.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  assert.equal(previewType('report.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(previewType('book.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(isOfficePreview(previewType('report.docx')), true)
  assert.equal(isTextPreview('application/json'), true)
  assert.equal(previewType('movie.mp4'), 'video/mp4')
  assert.equal(isStreamPreview('video/mp4'), true)
  assert.ok(previewLimit('text/plain') < previewLimit('image/png'))
  assert.doesNotThrow(() => assertInlinePreviewSize('text/markdown', 2 * 1024 * 1024))
  assert.throws(() => assertInlinePreviewSize('text/markdown', 2 * 1024 * 1024 + 1), /2 MB inline preview limit; use Open instead/)
  assert.doesNotThrow(() => assertInlinePreviewSize('image/png', 16 * 1024 * 1024))
  assert.throws(() => assertInlinePreviewSize('image/png', 16 * 1024 * 1024 + 1), /16 MB inline preview limit; use Open instead/)
  const remoteErr = previewError(PREVIEW_ERROR_CODES.UNSUPPORTED_TYPE, 'unsupported')
  assert.equal(remoteErr.isDSHRemoteError, true)
  assert.deepEqual(remoteErr.details, {})
  const nonRecordDetailsErr = previewError(PREVIEW_ERROR_CODES.OUTSIDE_WORKSPACE, 'outside', ['not-a-record'])
  assert.deepEqual(nonRecordDetailsErr.details, {})
})

test('parses one bounded HTTP byte range for media streaming', () => {
  assert.deepEqual(parseByteRange('bytes=10-19', 100), { start: 10, end: 19 })
  assert.deepEqual(parseByteRange('bytes=90-', 100), { start: 90, end: 99 })
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.equal(parseByteRange('bytes=100-101', 100), null)
  assert.equal(parseByteRange('bytes=1-2,4-5', 100), null)
})
