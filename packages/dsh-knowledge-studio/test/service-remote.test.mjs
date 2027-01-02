import assert from 'node:assert/strict'
import test from 'node:test'
import { KnowledgeStudioService } from '../lib/index.js'
import { TYPERT } from '../lib/typert.host.js'
import { knowledgeStudioRemote } from '../src/client/remote.ts'
import { artifactRequest } from '../lib/studio-instructions.js'

test('host and mounted client agree on every remote parameter', () => {
  const shape = descriptors => descriptors.map(item => ({
    method: item.method, parameters: item.parameters.map(parameter => parameter.name),
  }))
  assert.deepEqual(shape(TYPERT.invocations), shape(knowledgeStudioRemote.descriptors))
})

test('Studio looks up session ownership before paths and keeps project source choices separate', async () => {
  const rows = ['A', 'B'].map(id => ({ id, title: 'Same', defaultEnvironmentId: id }))
  const registry = {
    get: id => rows.find(row => row.id === id),
    resolveBySession: id => rows.find(row => 's' + row.id === id),
    findByMainDirectory: async () => rows,
    resolveByPath: () => assert.fail('ambiguous directory fallback'),
    environments: {
      get: id => ({ id, resources: ['/shared', '/' + id].map(path => ({ kind: 'dir', path })) }),
      mainDirectory: () => '/shared',
    },
  }
  const service = Object.assign(Object.create(KnowledgeStudioService.prototype), {
    ctx: { workspaceRegistry: registry }, artifacts: { list: async id => [id] },
    listCapabilities: async () => [{ execution: 'artifact', title: '闪卡', parameters: [] }],
  })
  assert.equal(await service.workspaceForPath('/shared'), null)
  assert.equal(await service.workspaceForSession('unknown', '/shared'), null)
  await assert.rejects(service.invokeStudio('B', 'quiz', {}, 'sA'), /不属于/)
  for (const id of ['A', 'B']) {
    const result = await service.workspaceForSession('s' + id, '/shared')
    assert.equal(result.id, id)
    assert.deepEqual(result.artifacts, [id])
    const capability = result.capabilities[0], options = capability.parameters[0].options
    assert.deepEqual(options.map(choice => choice.label), ['/shared', '/' + id])
    const prompt = artifactRequest(capability, { sourceDirectory: options[1].value })
    assert.ok(prompt.includes(options[1].value))
    assert.ok(!prompt.includes('/' + id))
  }
})

test('remote methods tolerate the proxy receiver used by the Typert gateway', async () => {
  const workspace = { id: 'workspace-1', title: 'Workspace', path: 'C:/workspace' }
  const target = Object.assign(Object.create(KnowledgeStudioService.prototype), {
    ctx: {
      artifactServices: {ready: Promise.resolve(),mediaReadiness:async()=>({available:true})},
      workspaceRegistry: {
        get: id => id === workspace.id ? workspace : undefined,
        resolveByPath: async path => path === workspace.path ? workspace : undefined,
      },
    },
    artifacts: { list: async () => [] },
    registry: { list: () => [] },
    mediaProviders: { describe: async () => ({speech:[],music:[]}) },
  })
  const receiver = new Proxy(target, {})

  const snapshot = await KnowledgeStudioService.prototype.workspaceForPath.call(
    receiver,
    workspace.path,
  )
  assert.equal(snapshot.id, workspace.id)
  assert.deepEqual(Object.keys(snapshot).sort(), ['artifacts', 'capabilities', 'id', 'path', 'title'])
  for (const method of ['readEvidence', 'prepare', 'cancelTask', 'search', 'wiki', 'readWikiPage', 'clear']) {
    assert.equal(typeof KnowledgeStudioService.prototype[method], 'undefined')
    assert.equal(TYPERT.invocations.some(item => item.method === method), false)
  }
})
