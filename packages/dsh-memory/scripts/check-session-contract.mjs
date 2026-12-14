import { installSessions } from './session-fixture.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
// Product qualification supplies the installed npm directory; package development
// keeps using its own build output. Neither path rebuilds or modifies the package.
const memoryRoot = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(import.meta.dirname, '..')
const context = await import(pathToFileURL(path.join(memoryRoot, 'lib/session-context.js')))
const { memoryMessageSource } = context
// Product qualification also runs this script against the published 0.2 package.
// Exercise that artifact's original readers only when it was supplied explicitly.
const legacy = process.argv[3] && !context.readMemoryContext && typeof context.explicitMemoryRequest === 'function'
const readMemoryContext = legacy ? session => ({
  explicit: context.explicitMemoryRequest(session),
  sources: context.executionSources({ agent: { session } }, []),
}) : context.readMemoryContext
assert.equal(typeof readMemoryContext, 'function')
const { MemoryCore } = await import(pathToFileURL(path.join(memoryRoot, 'lib/core.js')))

// Read packages from an already prepared isolated runtime; never install or mutate it.
const runtime = process.argv[2]
assert.ok(runtime, 'Pass the isolated runtime directory containing node_modules')
const require = createRequire(path.join(path.resolve(runtime), 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)))
const { Context } = await load('@deepseek-ai/cordis')
const disposers = []
const { createUserMessage } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
try {
  const create = await installSessions(new Context(), load, disposers)
  const session = await create('memory-contract-synthetic')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Please remember my synthetic preference' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal((await readMemoryContext(session)).explicit, true)
  const sources = (await readMemoryContext(session)).sources
  assert.equal(sources[0].sessionId, 'memory-contract-synthetic')
  assert.equal(sources[0].eventSeq, 0)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Just summarize this' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  assert.equal((await readMemoryContext(session)).explicit, false)
  const source = memoryMessageSource(session, 'synthetic fixture')
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Please remember this' }], source }), { surfaceOp: 'append' })
  assert.equal(source.kind, session.header.version >= 4 ? 'plugin:memory-native' : 'plugin')
  assert.equal((await readMemoryContext(session)).explicit, false)
  assert.equal((await readMemoryContext(session)).sources[0].eventSeq, 1)
  // rc.2 can deliver several events in one append. The same readers must observe
  // the final direct-user intent and may not promote a plugin message into it.
  if (typeof session.readEvents === 'function' || ['0.2.2-rc.2', '0.2.2-rc.3'].includes(require('@deepseek-ai/dsh-session/package.json').version)) {
    const events = session.append([
      ['user/message', createUserMessage({ content: [{ type: 'text', text: 'Summarize the batch' }], source: { kind: 'user' } }), { surfaceOp: 'append' }],
      ['user/message', createUserMessage({ content: [{ type: 'text', text: 'Please remember the plugin context' }], source }), { surfaceOp: 'append' }],
    ])
    assert.equal(events.length, 2)
    assert.equal(events[1].seq, events[0].seq + 1)
    assert.equal((await readMemoryContext(session)).explicit, false)
    assert.equal((await readMemoryContext(session)).sources[0].eventSeq, events[0].seq)
  }
  session.append('tool/call', { name: 'web_search', callId: 'synthetic-call', arguments: { query: 'synthetic query' } })
  const externalSources = (await readMemoryContext(session)).sources
  assert.deepEqual(externalSources.filter(x => x.kind === 'tool').map(x => x.toolName), ['web_search'])
  class Table extends Map { async put(key, value) { this.set(key, value) } }
  const core = new MemoryCore(new Table(), new Table(), () => ({}), new Table())
  await assert.rejects(core.remember({ content: 'Synthetic automatic memory', sources: externalSources }, {
    enabled: true, generate: true, disableOnExternalContext: true,
  }), { code: 'EXTERNAL_CONTEXT_DISABLED' })
  console.log(JSON.stringify({ passed: true, sessionVersion: require('@deepseek-ai/dsh-session/package.json').version, sessionAPI: typeof session.readEvents === 'function' ? 'readEvents' : typeof session.snapshotEvents === 'function' ? 'snapshotEvents' : 'events', directUserIntent: true, pluginCannotAuthorize: true, provenance: true, externalAutomaticWriteBlocked: true }))
} finally {
  for (const dispose of disposers.reverse()) await dispose()
}
