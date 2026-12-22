/** Invoke one service-owned tool while preserving DSH policy and settlement. */
export async function executeGovernedTool(ctx, input, parentHost) {
  const scopedRoot = typeof ctx.tools.setRoot === 'function'
  // Only 0.2.1 accepts an individual call through tools.execute. The batch
  // API loses the parent token and root call ID of a service subcall.
  if (!scopedRoot && typeof ctx.tools.setExecutor !== 'function') return ctx.tools.execute(input)
  const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline')
  // 0.2.2 supplies its own default source. 0.3 requires a source that
  // respects both the Agent's selected registry and the current model step.
  const source = scopedRoot ? {
    get(name, scope, step) {
      const entry = ctx.tools.get(name, scope)
      return entry && (!step || step.declares(entry)) ? entry : undefined
    },
  } : undefined
  const pipeline = new ToolExecutionPipeline(ctx, source)
  const call = scopedRoot && typeof input.parent === 'symbol'
    ? { ...input, parent: { token: input.parent, host: parentHost } }
    : input
  const prepared = await pipeline.prepare(call)
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  return pipeline.complete(prepared.exec, outcome)
}
