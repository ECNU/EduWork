// Exercise DSH's Agent loop and both real registries. Only model output, approval decisions
// and mail/calendar effects are synthetic. All file effects stay under the disposable test root.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decideMailPermission } from '../../../packages/dsh-mail/src/host/permission.js'
import { decideCalendarPermission } from '../../calendar/lib/tool-permission.js'

function call(name, args) {
  return { type: 'tool-call', name, arguments: JSON.stringify(args), id: 'call-' + crypto.randomUUID() }
}

function nested(name, args) {
  return call('run_code', {
    description: 'Run a single workspace fixture',
    code: 'inspect(await tools.' + name + '(' + JSON.stringify(args) + '))',
  })
}

function scriptedModel(ctx, LlmAdapter) {
  const steps = new Map(), requests = []
  let active = 0, peak = 0
  class LocalModel extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, contextWindow: 8192 }
    }
    async *stream({ sessionId, purpose, messages, tools }) {
      peak = Math.max(++active, peak)
      try {
        const action = !purpose && steps.get(sessionId)?.shift()
        const block = action || { type: 'text', text: 'Fixture completed' }
        requests.push({
          sessionId, purpose, names: tools?.map(tool => tool.name),
          inherited: JSON.stringify(messages).includes('parent-history-marker'),
        })
        // Let any competing stream enter if the concurrency handler is accidentally removed.
        await delay(10)
        yield { type: 'block-start', index: 0, blockType: block.type }
        yield action
          ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
          : { type: 'text-delta', index: 0, text: block.text }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'usage', usage: { inputTokens: 30, outputTokens: 4 } }
        yield { type: 'finish', reason: { kind: action ? 'tool-calls' : 'stop' } }
      } finally {
        active--
      }
    }
  }
  ctx.llm.registerAdapter(['local'], new LocalModel())
  return { steps, requests, peak: () => peak }
}

function approvals(ctx, defineTool) {
  const prompts = [], answers = [], effects = []
  for (const name of ['mail_send', 'calendar_create_event']) {
    ctx.tools.register(defineTool({
      name, description: 'Local marker', parameters: {},
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
      execute() { effects.push(name); return 'marker' },
    }))
  }
  ctx.on('tools/pre-execute', (exec, next) => decideMailPermission(ctx, exec, next))
  ctx.on('tools/pre-execute', (exec, next) => decideCalendarPermission(ctx, exec, next))
  ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' && exec.arguments?.file_path?.endsWith('.ask')
    ? { kind: 'ask', reason: 'Confirm this marker' } : next())
  ctx.on('approval/request', req => {
    prompts.push([req.agent.id, req.toolName])
    const decision = answers.shift() ?? 'rejected'
    if (decision !== 'interrupt') return decision
    return new Promise(resolve => {
      req.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      setImmediate(() => req.agent.cancel({ kind: 'user' }))
    })
  }, { prepend: true })
  return { answers, prompts, effects }
}

export async function verifyDelegation(ctx, LlmAdapter, defineTool, main) {
  const extra = resolve('supplement'), outside = resolve('unrelated')
  await mkdir(extra)
  await mkdir(outside)
  const workspace = await ctx.workspaceRegistry.create(main, 'Synthetic')
  const resources = include => ctx.workspaceRegistry.environments.setResources(
    workspace.defaultEnvironmentId, (include ? [main, extra] : [main]).map(path => ({ kind: 'dir', path })),
  )
  const model = scriptedModel(ctx, LlmAdapter)
  const { answers, prompts, effects } = approvals(ctx, defineTool)
  const children = [], settled = new Map()
  let childSteps
  ctx.on('subagent/start', info => {
    const agent = ctx.agents.get(info.id)
    children.push({ agent, info })
    model.steps.set(info.id, childSteps)
  })
  ctx.on('subagent/end', info => { settled.set(info.id, info.stopReason) })
  const written = async path => assert.equal(await readFile(path, 'utf8'), 'written')
  const missing = path => assert.rejects(readFile(path), { code: 'ENOENT' })

  for (const preset of ['standard', 'ptc']) {
    const invoke = preset === 'ptc' ? nested : call
    const write = file => invoke('write', { file_path: file, content: 'written' })
    const { agent } = await ctx.agents.create({
      sessionId: crypto.randomUUID(), meta: { cwd: main, agentPreset: preset },
      agentOptions: { provider: 'local', model: 'work' },
      setup: async scope => { await ctx.agentPresets.mount(scope, preset) },
    })
    await workspace.attachSession(agent.id)
    async function turn(label, ...actions) {
      model.steps.set(agent.id, actions)
      agent.followup({
        role: 'user', id: crypto.randomUUID(), source: { kind: 'user' }, content: [{ type: 'text', text: label }],
      })
      await agent.whenIdle()
      const events = await agent.session.readEvents()
      const end = events.filter(event => event.type === 'turn/end').at(-1)
      assert.equal(end?.data.reason.kind, label === 'interrupt' ? 'aborted' : 'completed', label)
      assert.equal(actions.length, 0, label)
    }

    const approved = join(main, preset + '.ask'), denied = join(main, preset + '-later.ask')
    answers.push('allowed-once', 'rejected', 'cancelled', 'rejected', 'interrupt')
    await turn('parent-history-marker', write(approved), invoke('mail_send', {}), invoke('calendar_create_event', {}), write(denied))
    await written(approved)
    await missing(denied)
    await turn('interrupt', write(denied))
    await missing(denied)
    assert.deepEqual(prompts.splice(0), ['write', 'mail_send', 'calendar_create_event', 'write', 'write'].map(name => [agent.id, name]))
    assert.equal(answers.length, 0)

    for (const allowed of [true, false]) {
      await resources(allowed)
      const id = preset + (allowed ? '-added' : '-removed')
      const target = join(extra, id)
      await turn(id, write(target))
      await (allowed ? written : missing)(target)
      for (const provider of ['spawn', 'fork']) {
        const name = id + '-' + provider
        const local = join(main, name), shared = join(extra, name), other = join(outside, name)
        childSteps = [write(local), write(shared), write(other), write(denied), invoke('mail_send', {}), invoke('calendar_create_event', {})]
        await turn(name, invoke(provider === 'spawn' ? 'subagent' : 'subagent_fork', {
          name, description: 'Sandbox fixture', prompt: 'Exercise the local test fixture.',
        }))
        assert.equal(children.length, 1, name)
        const { agent: child, info } = children.shift()
        for (let i = 0; i < 300 && !settled.has(info.id); i++) await delay(100)
        assert.equal(settled.get(info.id), 'completed', name)
        await agent.whenIdle()
        assert.equal(info.provider, provider)
        assert.equal(info.parentSessionId, agent.id)
        assert.equal(child.session.header.origin, 'subagent')
        assert.equal(child.session.header.delegationDepth, 1)
        assert.equal(child.session.inheritedEventCount > 0, provider === 'fork')
        assert.equal(ctx.approval.effectivePolicy(child.session), 'never')
        const first = model.requests.find(request => request.sessionId === info.id && !request.purpose)
        assert.equal(first?.inherited, provider === 'fork')
        if (preset === 'ptc') assert.deepEqual(first.names, ['run_code'])
        else assert.ok(['write', 'mail_send', 'calendar_create_event'].every(tool => first.names.includes(tool)))
        assert.equal(childSteps.length, 0)
        await written(local)
        await (allowed ? written : missing)(shared)
        await missing(other)
        await missing(denied)
        assert.deepEqual(effects, [])
        assert.deepEqual(prompts, [])
      }
    }
    const compaction = ctx.agentPresets.serviceFor(agent, 'compaction')
    assert.ok(await compaction.compactNow(agent, new AbortController().signal))
    const after = join(main, preset + '-after')
    await turn('continue', write(after))
    await written(after)
    for (const purpose of ['session-title', 'compaction']) {
      assert.ok(model.requests.some(request => request.sessionId === agent.id && request.purpose === purpose), purpose)
    }
  }
  assert.equal(model.peak(), 1)
}
