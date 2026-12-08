import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as React from 'react'
import { MEMORY_REMOTE_DESCRIPTORS } from '../lib/typert.host.js'
import remote from '../lib/typert.remote-client.js'

test('published NOTICE includes the complete bundled Zod license', async () => {
  const require = createRequire(import.meta.url)
  const zodRoot = path.dirname(require.resolve('zod/package.json'))
  const license = (await readFile(path.join(zodRoot, 'LICENSE'), 'utf8')).replace(/\r\n/g, '\n').trim()
  const notice = (await readFile(new URL('../NOTICE', import.meta.url), 'utf8')).replace(/\r\n/g, '\n')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.files.includes('NOTICE'), 'NOTICE must be included in the published package')
  assert.ok(notice.includes(license), 'retain the original copyright and full MIT terms')
})

test('published Client factory uses matching package, shared UI primitives and Remote contracts', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  let registration
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { registration = value } } } })
  assert.equal(registration.id, '@eduwork/dsh-memory')
  const stub = () => null
  const primitives = {
    Button: stub,
    IconCloseOutlineRegular: stub,
    IconSearchOutlineRegular: stub,
    Input: stub,
    Modal: stub,
    Switch: stub,
    Tag: stub,
  }
  const required = []
  const client = registration.factory(name => {
    required.push(name)
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected client external dependency: ${name}`)
  })
  assert.deepEqual(required.sort(), ['@deepseek-ai/dsh-client-ui-primitives', 'react'])
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-primitives'))
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-client-ui-primitives'])
  assert.equal(typeof client.apply, 'function')
  assert.equal(typeof client.MemorySection, 'function')
  assert.deepEqual(MEMORY_REMOTE_DESCRIPTORS.map(x => x.id), remote.descriptors.map(x => x.id))
  for (const descriptor of remote.descriptors) assert.ok(descriptor.id.startsWith('@eduwork/dsh-memory#localMemories/'))
  assert.doesNotMatch(source, /@chatecnu-work|[A-Z]:\\\\Users\\\\|\.research/)
  assert.doesNotMatch(source, /window\.document\.addEventListener\(['"]keydown['"]/, 'Modal Escape/focus management belongs to @deepseek-ai/dsh-client-ui-primitives')
})
