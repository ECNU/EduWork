// Use the selected Runtime's own public constructor and event storage.
// Return a disposer for each acquired resource, in acquisition order.
export async function installSessions(ctx, load, disposers) {
  const sessions = await load('@deepseek-ai/dsh-session')
  const mount = async plugin => {
    const fiber = await ctx.plugin(plugin)
    disposers.push(() => fiber.dispose())
  }
  if (sessions.default) {
    await mount(sessions.default)
    return (id, meta) => ctx.sessions.create(id, { meta })
  }
  await mount((await load('@deepseek-ai/dsh-session-data-persisted')).default)
  await mount((await load('@deepseek-ai/dsh-session-store')).default)
  return async (id, meta) => {
    const data = await ctx.sessionData.create(sessions.SessionId(id), meta)
    disposers.push(() => data.close())
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    disposers.push(ctx.sessions.enter(session))
    ctx.sessions.announce(session)
    return session
  }
}
