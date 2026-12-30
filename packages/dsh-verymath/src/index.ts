/**
 * VeryMath capability plugin for DSH — package entry.
 *
 * The bundle mounts three entries through `cordis.patch.yml`:
 * `./core` (the `ctx.verymath` service: glossary, paper, graph, gates, Sage),
 * `./tool` (the 14 model-facing tools), and this root module under its **bare
 * package name**. The root entry exists because the host resolves a client
 * plugin's package manifest from the loader entry name: with only `/core` and
 * `/tool` entries the specifier lookup returns undefined, so `dsh.client` is
 * never read and the browser bundle is never served.
 *
 * It also registers the routes that back the browser panel (see `./http`), so the
 * panel and the chat tools read one implementation of the same logic.
 *
 * Upstream: VeryMath AI4Math repositories; component licenses vary. See NOTICE.md and
 * UPSTREAM.json for per-repository provenance.
 *
 * @module @eduwork/dsh-verymath
 */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { registerHttp, type ConnectionLike } from './http.ts'

export * as core from './core/index.ts'
export * as tool from './tool/index.ts'

export const name = 'verymath-client'

/** `connection` is optional on purpose: see the apply comment. */
export const inject: string[] = []

interface WorkspaceRow {
  id: string
  title?: string
  path: string
  directories?: Array<{ id: string; path: string }>
}
interface WorkspaceRegistryLike {
  list?(): Array<{ id: string; title: string; defaultEnvironmentId?: string; path?: string }>
  environments?: {
    mainDirectory(id: string): string
    get(id: string): { resources: Array<{ kind: string; path: string }> } | undefined
  }
  readonly entities?: Map<string, { readonly path?: unknown }>
}

/**
 * Look up an optional host service. The cast is explained where it happens.
 */
function optionalService<T>(ctx: Context, service: string): T | undefined {
  // SAFETY: `Context.get` is typed by the cordis service map of the host build,
  // which this package does not import (the workspace registry lives in an
  // optional host package). The cast only narrows an `unknown` that every caller
  // re-checks field by field, so nothing is treated as more than the fields read.
  return (ctx as unknown as { get: (name: string) => unknown }).get(service) as T | undefined
}

/**
 * The workspace the panel browses.
 *
 * Read only a registered workspace explicitly selected by the panel. A single
 * registered workspace can be selected automatically; there is no cwd fallback.
 */
export function registeredWorkspaces(ctx: Context): WorkspaceRow[] {
  const registry = optionalService<WorkspaceRegistryLike>(ctx, 'workspaceRegistry')
  if (registry?.list) return registry.list().flatMap<WorkspaceRow>(({ id, title, defaultEnvironmentId, path }) => {
    if (!defaultEnvironmentId) return path ? [{ id, title, path }] : []
    const store = registry.environments
    const env = store?.get(defaultEnvironmentId)
    if (!store || !env) return []
    const directories = env.resources.filter(item => item.kind === 'dir').map(item => ({
      id: createHash('sha256').update(id).update('\0').update(item.path).digest('hex').slice(0, 24),
      path: item.path,
    }))
    return [{ id, title, path: store.mainDirectory(defaultEnvironmentId), directories }]
  })
  const entities = registry?.entities
  if (!(entities instanceof Map)) return []
  return [...entities].flatMap(([id, entity]) => typeof entity.path === 'string' && entity.path ? [{ id, path: entity.path }] : [])
}

export function resolveWorkspace(ctx: Context, request: Request): string {
  const rows = registeredWorkspaces(ctx)
  const params = new URL(request.url).searchParams
  const id = params.get('workspace')
  const selected = id ? rows.find(row => row.id === id) : rows.length === 1 ? rows[0] : undefined
  if (!selected) throw new Error('请先选择已打开的工作区；VeryMath 不会默认读写其他目录。')
  if (params.has('directory')) {
    const item = selected.directories?.find(row => row.id === params.get('directory'))
    if (!item) throw new Error('资料目录已失效，请重新选择工作区和目录。')
    return item.path
  }
  return selected.path
}

/**
 * Mount point for the bare-name loader entry.
 *
 * It registers the panel's HTTP routes and nothing else: the service and the
 * tools are mounted from `./core` and `./tool`, and the browser half is served by
 * the host from `dsh.client`.
 *
 * `connection` is looked up with `ctx.inject`, not `ctx.get`: at apply time the
 * service may not exist yet, and a `ctx.get` that quietly returns undefined
 * leaves every route unregistered — the panel then shows 404 for all of them.
 */
/** The slice of `ctx.verymath` the panel's routes share with the tools. */
interface VeryMathServiceLike {
  readonly skillSelection?: () => Promise<unknown>
  readonly selectSkill?: (name: string, loaded: boolean) => Promise<void>
  readonly withGlossaryWrite?: <T>(path: string, task: () => Promise<T>) => Promise<T>
  readonly invalidateAllGlossaries?: () => void
  readonly resolvePythonExecutable?: () => string | undefined
  readonly resolvePython?: () => Promise<string | undefined>
}

export const apply = (ctx: Context): void => {
  ctx.inject(['connection', 'verymath'], (inner) => {
    const connection = optionalService<ConnectionLike>(inner, 'connection')
    // The routes must share the service's write lock and cache instead of keeping
    // their own: two independent lock chains let a panel write and a tool write drop
    // each other's update, and an un-invalidated cache leaves the agent answering
    // from the pre-write snapshot.
    const service = optionalService<VeryMathServiceLike>(inner, 'verymath')
    registerHttp({
      ...(service?.skillSelection ? { skillSelection: service.skillSelection.bind(service) } : {}),
      ...(service?.selectSkill ? { selectSkill: service.selectSkill.bind(service) } : {}),
      workspace: request => resolveWorkspace(inner, request),
      workspaces: () => registeredWorkspaces(inner),
      log: (message: string) => inner.logger?.warn?.(message),
      ...(service?.withGlossaryWrite !== undefined
        ? { withWrite: service.withGlossaryWrite.bind(service) }
        : {}),
      ...(service?.invalidateAllGlossaries !== undefined
        ? { invalidateGlossaryCache: service.invalidateAllGlossaries.bind(service) }
        : {}),
      ...(service?.resolvePythonExecutable !== undefined
        ? { resolvePythonExecutable: service.resolvePythonExecutable.bind(service) }
        : {}),
      ...(service?.resolvePython !== undefined
        ? { resolvePython: service.resolvePython.bind(service) }
        : {}),
    }, connection)
  })
}
