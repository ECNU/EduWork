import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

test('failure toast renders its warning icon, translated text and dismiss action', async () => {
  const output = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/primitives.jsx', import.meta.url))],
    bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'test-react', setup(builder) {
      builder.onResolve({ filter: /^react$/ }, () => ({
        path: import.meta.resolve('react'), external: true,
      }))
    } }],
  })
  const { Toast, IconWarningOutlineRegular } = await import(
    'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].text).toString('base64'))
  const html = renderToStaticMarkup(React.createElement(Toast, {
    text: '操作失败，请重试。', icon: React.createElement(IconWarningOutlineRegular),
    actions: [{ label: '关闭', onClick() {} }],
  }))
  assert.match(html, /role="status"/)
  assert.match(html, /<svg/)
  assert.match(html, /操作失败，请重试。/)
  assert.match(html, /<button[^>]*>关闭<\/button>/)
})
