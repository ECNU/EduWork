import { lstatSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { readMigrationJSON } from './first-run-migration-intent.mjs'

const unknown = '无法确认数据版本或目录归属。请保留原目录和已有副本，联系维护人员检查后再启动。'
const legacy = '检测到旧版数据。请先完全退出旧客户端，并在支持升级保护的版本中完成备份和校验。'
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const dsh04 = /^0\.4\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/u

export function legacyDesktopEngine(version = import.meta.eduworkDshVersion) {
  return /^0\.[123]\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version)
}

// Never follow links inside the application data tree or open a special file.
function entry(path, directory = true) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  if (directory ? !info.isDirectory() : !info.isFile()) throw Error('Unexpected data entry')
  return true
}

function read(path) {
  if (!entry(path, false)) return
  const data = readMigrationJSON(path)
  if (!record(data)) throw Error('Invalid data record')
  return data
}

// rc.2 can open a v3 envelope containing old directory rows. Its registry
// rewrites them, reconciles pending mutations and drops orphan environments
// during startup. Do not let that become the first write to an unknown home.
function currentWorkspaces({ global, tables }, allowRecovery = false) {
  let ids = global?.workspaceIds
  const { workspaces, environments } = tables
  if (global?.initialized !== true || !Array.isArray(ids) || !record(workspaces) || !record(environments) ||
    new Set(ids).size !== ids.length) return false
  // Both rc.2 operations persist the marker with the affected id OUT of
  // registry order. A row still on disk must be as sound as a live row.
  const pending = global.pendingMutation
  if (Object.hasOwn(global, 'pendingMutation')) {
    if (!allowRecovery || !record(pending) || !only(pending, 'operation', 'workspaceId') ||
      !['create', 'delete'].includes(pending.operation) || !nonempty(pending.workspaceId) ||
      ids.includes(pending.workspaceId)) return false
    if (Object.hasOwn(workspaces, pending.workspaceId)) {
      if (pending.operation === 'create' && workspaces[pending.workspaceId]?.sessionIds?.length !== 0) return false
      ids = [...ids, pending.workspaceId]
    }
  }
  if (Object.keys(workspaces).length !== ids.length) return false
  const { archivedSessionIds = [], pinnedSessionIds = [] } = global
  if (!Array.isArray(archivedSessionIds) || !Array.isArray(pinnedSessionIds) ||
    (Object.hasOwn(global, 'defaultWorkspaceId') && !nonempty(global.defaultWorkspaceId))) return false
  const flags = [...archivedSessionIds, ...pinnedSessionIds]
  if (!flags.every(nonempty) || new Set(flags).size !== flags.length) return false
  const owned = new Set()
  const sessions = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || !id || !Object.hasOwn(workspaces, id)) return false
    const row = workspaces[id]
    if (!record(row) || Object.hasOwn(row, 'path') || typeof row.title !== 'string' || !Array.isArray(row.sessionIds)) return false
    for (const session of row.sessionIds) {
      if (typeof session !== 'string' || !session || sessions.has(session)) return false
      sessions.add(session)
    }
    const key = row.defaultEnvironmentId
    if (typeof key !== 'string' || !key || owned.has(key) || !Object.hasOwn(environments, key)) return false
    owned.add(key)
    if (typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string') return false
  }
  // A crash between the environment and workspace writes can leave just
  // one valid, unowned environment. DSH removes it during normal startup.
  let allowUnowned = pending && !Object.hasOwn(workspaces, pending.workspaceId)
  for (const [key, env] of Object.entries(environments)) {
    if (!key || !record(env) || typeof env.createdAt !== 'string' || typeof env.updatedAt !== 'string' ||
      !Array.isArray(env.resources) || !env.resources.length ||
      !env.resources.every(r => r?.kind === 'dir' && directory(r.path))) return false
    if (!owned.has(key)) {
      if (!allowUnowned) return false
      allowUnowned = false
    }
  }
  return true
}

// The registry rewrites v2 directory rows. With no rows and bootstrap
// already complete, even a successful mount never writes the v3 header.
export function upgradedEmptyWorkspace(data) {
  if (data?.unit?.name !== 'workspace' || data.unit.version !== 2 || !record(data.tables) ||
    !only(data.tables, 'workspaces') || data.global?.workspaceIds?.length !== 0) return
  const next = { ...data, unit: { ...data.unit, version: 3 }, tables: { ...data.tables, environments: {} } }
  if (currentWorkspaces(next)) return next
}

function readStorage(folder, name, allowRecovery = false) {
  const data = read(join(folder, name + '.json'))
  if (!data) return
  if (data.unit?.name !== name || !Number.isInteger(data.unit.version) || !record(data.tables)
    || Object.values(data.tables).some(table => !record(table))) throw Error('Invalid storage unit')
  if (data.unit.version === 3) {
    if (name === 'workspace') {
      if (!currentWorkspaces(data, allowRecovery)) throw Error('Incomplete workspace registry')
      // Check task targets against the surviving rows in this in-memory
      // snapshot. Only the native registry may recover the on-disk state.
      if (data.global.pendingMutation) delete data.tables.workspaces[data.global.pendingMutation.workspaceId]
    }
    if (name === 'schedule' && (!record(data.tables.tasks) || Object.values(data.tables.tasks).some(task =>
      !record(task) || !record(task.record) || Object.hasOwn(task, 'sessionId') || Object.hasOwn(task, 'pendingDelivery') ||
      !['session', 'new', 'new_once'].includes(task.target?.kind)))) throw Error('Unverified schedule task')
  }
  return data
}

const nonempty = value => typeof value === 'string' && value.length > 0
const only = (value, ...keys) => Object.keys(value).every(key => keys.includes(key))
const directory = value => nonempty(value) && !value.includes('\0') && isAbsolute(value)

function creationTarget(create, workspaces) {
  if (!record(create) || (Object.hasOwn(create, 'agentPreset') && !nonempty(create.agentPreset))) return false
  // rc.2 retains the old directory when it cannot identify a unique workspace.
  // Leave that decision to the registry. Preflight must not open or rebind it.
  if (!Object.hasOwn(create, 'destination')) {
    return only(create, 'cwd', 'agentPreset') && (!Object.hasOwn(create, 'cwd') || directory(create.cwd))
  }
  const dest = create.destination
  if (!only(create, 'destination', 'agentPreset') || !record(dest)) return false
  switch (dest.kind) {
    case 'workspace': return only(dest, 'kind', 'workspaceId') && nonempty(dest.workspaceId) && Object.hasOwn(workspaces, dest.workspaceId)
    case 'directory': return only(dest, 'kind', 'cwd') && directory(dest.cwd)
    case 'default': return only(dest, 'kind')
    default: return false
  }
}

// After its first delivery, new_once becomes a session target. A session
// created in the default or an unregistered directory may have no workspace.
// Require the persisted target and the latest delivery to corroborate it.
function deliveredToSession({ involvedSessionIds, lastDelivery, deliveryHistory }, id) {
  const records = deliveryHistory?.records
  if (!Array.isArray(records) || !records.length) return false
  const latest = records.at(-1)
  return nonempty(id) && Array.isArray(involvedSessionIds) && involvedSessionIds.includes(id) &&
    lastDelivery?.targetSessionId === id && nonempty(lastDelivery.messageId) &&
    [lastDelivery.scheduledAt, lastDelivery.deliveredAt].every(time => nonempty(time) && Number.isFinite(Date.parse(time))) &&
    ['targetSessionId', 'messageId', 'scheduledAt', 'deliveredAt'].every(key => latest?.[key] === lastDelivery[key])
}

// A single adopted target upgrades the whole table. Other rows can stay
// unchanged, so a ready migration must apply the same checks to v2 and v3.
function retainedSchedule(workspace, schedule) {
  if (workspace?.unit.version !== 3 || !record(schedule.tables.tasks)) return false
  const { workspaces } = workspace.tables
  const members = new Set(Object.values(workspaces).flatMap(row => row.sessionIds))
  const delivered = new Set()
  const reserved = new Set()
  return Object.entries(schedule.tables.tasks).every(([id, task]) => {
    if (!id || !record(task) || task.record?.id !== id || Object.hasOwn(task, 'pendingDelivery') ||
      Object.hasOwn(task, 'sessionId') || !record(task.target)) return false
    const { target } = task
    if (target.kind === 'session') {
      const { sessionId } = target
      if (!only(target, 'kind', 'sessionId') || reserved.has(sessionId)) return false
      if (members.has(sessionId)) return true
      if (!deliveredToSession(task, sessionId)) return false
      delivered.add(sessionId)
      return true
    }
    if (!creationTarget(target.create, workspaces)) return false
    if (target.kind === 'new') return only(target, 'kind', 'create')
    if (target.kind !== 'new_once' || !only(target, 'kind', 'create', 'sessionId') ||
      !nonempty(target.sessionId) || members.has(target.sessionId) || delivered.has(target.sessionId) ||
      reserved.has(target.sessionId)) return false
    reserved.add(target.sessionId)
    return true
  })
}

// Giving up rollback needs the same workspace and task evidence as a
// post-upgrade restart, even when the operator is retrying an interrupted cleanup.
export function assertRetirableStorage(folder) {
  try {
    entry(folder)
    const workspace = readStorage(folder, 'workspace')
    const schedule = readStorage(folder, 'schedule')
    if (workspace?.unit.version === 3 && (!schedule ||
      ([2, 3].includes(schedule.unit.version) && retainedSchedule(workspace, schedule)))) return
  } catch { /* Missing, unreadable or invalid live storage must retain the backup. */ }
  throw Error('无法确认当前工作区或任务，已保留旧版副本。')
}

// Run before Chromium selects userData. The build supplies the *engine* version,
// not the independently versioned desktop release. This is a read-only stop
// condition, never evidence that writers have stopped or a backup is valid.
export function desktopUpgradeBlock(options) {
  return inspectProfile(options, false)
}

// The launch that owns the one-shot acknowledgement must pass all the same
// live checks as a restart. A started marker never admits a new process.
export function assertUpgradeReady({ paths, distribution, readUpgradeState, dshVersion }) {
  if (inspectProfile({ paths, distribution, readUpgradeState, dshVersion, argv: [] }, true)) {
    throw Error('无法确认升级后的数据，请保留副本并检查恢复选项。')
  }
}

function inspectProfile({ paths, distribution, argv, testRoot, migrationPending, readUpgradeState,
  dshVersion = import.meta.eduworkDshVersion }, acknowledging) {
  if (legacyDesktopEngine(dshVersion)) return acknowledging ? unknown : undefined
  if (!dsh04.test(dshVersion)) return unknown
  // The deployed portable helper rolls back binaries and relaunches the old
  // executable on a failed handshake. It cannot roll back 0.4 data.
  if (argv.includes('--update-health-file')) return '当前测试版不支持通过旧版便携更新器启动。'
  try {
    const { home, userData, logs } = paths
    // Non-installed smoke runs override the data directory, not paths.userRoot.
    const userRoot = testRoot ? resolve(testRoot) : paths.userRoot
    const dataRoot = dirname(home)
    const chain = []
    for (let current = dataRoot; current !== userRoot; current = dirname(current)) {
      if (current === dirname(current)) return unknown
      chain.unshift(current)
    }
    for (const current of [userRoot, ...chain]) {
      entry(current)
    }
    const hasHome = entry(home) && readdirSync(home).length > 0
    const hasBrowser = entry(userData) && readdirSync(userData).length > 0
    const history = join(dataRoot, 'upgrade-0.4')
    const hasHistory = entry(history) && readdirSync(history).length > 0
    if (acknowledging && !hasHistory) return unknown
    if (hasHistory) {
      // Retirement gives up rollback. It never waives the live checks below.
      const phase = readUpgradeState?.({ paths, distribution })
      if (phase === 'restoring') return '上次恢复尚未完成。请保留原目录和副本，继续恢复后再启动。'
      if (phase === 'restored') return '已回退到旧版，请保留新版归档并重新确认升级。'
      if (phase === 'started' && !acknowledging) return '上次升级未完成，请先检查恢复选项。'
      if (phase === 'protected') return '旧版数据已备份，请确认是否继续升级。'
      if (acknowledging ? phase !== 'started' : phase !== 'ready' && phase !== 'retired') {
        return '无法确认升级记录，请保留原目录和副本，检查升级状态后再启动。'
      }
    }
    // Legacy Wails imports happen later in startup, even for an empty target.
    if (migrationPending) return '检测到待处理的迁移记录。请保留原目录和迁移记录，确认迁移状态后再启动。'
    if (argv.includes('--eduwork-migration')) return legacy
    const previous = entry(logs) ? read(join(logs, 'desktop-start.json')) : undefined
    if (acknowledging && previous?.dshVersion !== dshVersion) return unknown
    if (!hasHome && !hasBrowser && !previous) {
      if (hasHistory) return unknown
      if (entry(join(userRoot, '.eduwork-migration.json'), false)) return unknown
      return
    }
    const owner = read(join(home, '.eduwork-desktop-home.json'))
    if (owner && (owner.schemaVersion !== 1 || owner.shell !== 'electron' || owner.distribution !== distribution)) return unknown
    const storage = join(home, 'storages')
    entry(storage)
    const workspace = readStorage(storage, 'workspace', !acknowledging && dshVersion === '0.4.0-rc.2')
    const schedule = readStorage(storage, 'schedule')
    const version = schedule?.unit.version
    if (workspace?.unit.version === 2 || version === 1 || /^0\.[123]\./u.test(previous?.dshVersion)) return legacy
    if (version === 2 && !hasHistory) return legacy
    if (hasHistory && (version === 2 || version === 3) && !retainedSchedule(workspace, schedule)) {
      return version === 2 ? legacy : unknown
    }
    // desktop-start.json is written *before* Host readiness. A log alone
    // cannot authorize a partially converted or unowned profile.
    if (!owner || previous?.shell !== 'electron' || !dsh04.test(previous.dshVersion)
      || workspace?.unit.version !== 3 || (schedule && version !== 2 && version !== 3)) return unknown
  } catch { return unknown }
}
