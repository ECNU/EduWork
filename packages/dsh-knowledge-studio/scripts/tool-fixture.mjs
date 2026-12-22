import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve the installed packages, including transitive Runtime dependencies.
export function officeToolPrefix(runtime) {
  const require = createRequire(join(runtime, 'package.json'))
  for (const prefix of ['document', 'office']) {
    try {
      require.resolve('@deepseek-ai/dsh-tool-' + prefix)
      return prefix
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
}

export function pinTestRuntime(test) {
  if (!process.env.EDUWORK_TEST_RUNTIME) return
  const parentURL = pathToFileURL(join(process.env.EDUWORK_TEST_RUNTIME, 'package.json')).href
  const hook = registerHooks({ resolve(name, context, next) {
    return next(name, name.startsWith('@deepseek-ai/') ? { ...context, parentURL } : context)
  } })
  test.after(() => hook.deregister())
}

// Shared by the synthetic Studio/Office checks. Keep the registry and its
// supporting services on the same Runtime as the execution pipeline.
export async function mountToolRuntime(ctx, load) {
  const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const { default: Tools } = await load('@deepseek-ai/dsh-tools')
  const hasRoot = typeof Tools.prototype.setRoot === 'function'
  if (hasRoot) {
    await ctx.plugin((await load('@deepseek-ai/dsh-session-data-persisted')).default)
    await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
  }
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  if (hasRoot) await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'))
  return hasRoot
}

// The permission fixtures only consume the session ID and workspace header.
// In 0.3 the Session interface no longer exposes the old static constructor.
export function workspaceSession(sessions, name, cwd) {
  const id = sessions.SessionId(name)
  if (!sessions.Session?.create) return { id, header: sessions.buildSessionHeader(id, { cwd }) }
  return sessions.Session.create(id, [], {
    version: sessions.SESSION_FORMAT_VERSION, id, createdAt: Date.now(), cwd, isSeeded: false,
  })
}
