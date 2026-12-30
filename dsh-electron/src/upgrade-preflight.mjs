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
function currentWorkspaces({ global, tables }) {
  const ids = global?.workspaceIds
  const { workspaces, environments } = tables
  if (global?.initialized !== true || Object.hasOwn(global, 'pendingMutation') ||
    !Array.isArray(ids) || !record(workspaces) || !record(environments) ||
    new Set(ids).size !== ids.length || Object.keys(workspaces).length !== ids.length ||
    Object.keys(environments).length !== ids.length) return false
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
    // Separate environments may legitimately start in the same directory.
    const env = environments[key]
    if (![row, env].every(r => record(r) && typeof r.createdAt === 'string' && typeof r.updatedAt === 'string')) return false
    if (!Array.isArray(env.resources) || !env.resources.length ||
      !env.resources.every(r => r?.kind === 'dir' && typeof r.path === 'string' && isAbsolute(r.path))) return false
  }
  return true
}

function readStorage(folder, name) {
  const data = read(join(folder, name + '.json'))
  if (!data) return
  if (data.unit?.name !== name || !Number.isInteger(data.unit.version) || !record(data.tables)
    || Object.values(data.tables).some(table => !record(table))) throw Error('Invalid storage unit')
  if (data.unit.version === 3) {
    if (name === 'workspace' && !currentWorkspaces(data)) throw Error('Incomplete workspace registry')
    if (name === 'schedule' && (!record(data.tables.tasks) || Object.values(data.tables.tasks).some(task =>
      !record(task) || !record(task.record) || Object.hasOwn(task, 'sessionId') ||
      !['session', 'new', 'new_once'].includes(task.target?.kind)))) throw Error('Unverified schedule task')
  }
  return data
}

// rc.2 leaves a v2 schedule on disk until an edit or delivery. Only accept
// the verified upgrade case with unambiguous, existing Session targets.
function retainedSchedule(workspace, schedule) {
  if (workspace?.unit.version !== 3 || !record(schedule.tables.tasks)) return false
  const members = new Set(Object.values(workspace.tables.workspaces).flatMap(row => row.sessionIds))
  return Object.entries(schedule.tables.tasks).every(([id, task]) =>
    record(task) && task.record?.id === id && !Object.hasOwn(task, 'pendingDelivery') &&
    !Object.hasOwn(task, 'sessionId') && task.target?.kind === 'session' && members.has(task.target.sessionId))
}

// Run before Chromium selects userData. The build supplies the *engine* version,
// not the independently versioned desktop release. This is a read-only stop
// condition, never evidence that writers have stopped or a backup is valid.
export function desktopUpgradeBlock({ paths, distribution, argv, testRoot, migrationPending, readUpgradeState,
  dshVersion = import.meta.eduworkDshVersion }) {
  if (legacyDesktopEngine(dshVersion)) return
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
    const history = join(dataRoot, 'upgrade-0.4')
    const hasHistory = entry(history) && readdirSync(history).length > 0
    if (hasHistory) {
      // Only the recovery provider can interpret generations. Until it is
      // bundled, a nonempty history cannot authorize an ordinary launch.
      const phase = readUpgradeState?.({ paths, distribution })
      if (phase === 'restoring') return '上次恢复尚未完成。请保留原目录和副本，继续恢复后再启动。'
      if (phase === 'restored') return '已回退到旧版，请保留新版归档并重新确认升级。'
      if (phase === 'started') return '上次升级未完成，请先检查恢复选项。'
      if (phase === 'protected') return '旧版数据已备份，请确认是否继续升级。'
      if (phase !== 'ready') return '无法确认升级记录，请保留原目录和副本，检查升级状态后再启动。'
    }
    // Legacy Wails imports happen later in startup, even for an empty target.
    if (migrationPending) return '检测到待处理的迁移记录。请保留原目录和迁移记录，确认迁移状态后再启动。'
    if (argv.includes('--eduwork-migration')) return legacy
    const hasHome = entry(home) && readdirSync(home).length > 0
    const hasBrowser = entry(userData) && readdirSync(userData).length > 0
    const previous = entry(logs) ? read(join(logs, 'desktop-start.json')) : undefined
    if (!hasHome && !hasBrowser && !previous) {
      if (hasHistory) return unknown
      if (entry(join(userRoot, '.eduwork-migration.json'), false)) return unknown
      return
    }
    const owner = read(join(home, '.eduwork-desktop-home.json'))
    if (owner && (owner.schemaVersion !== 1 || owner.shell !== 'electron' || owner.distribution !== distribution)) return unknown
    const storage = join(home, 'storages')
    entry(storage)
    const workspace = readStorage(storage, 'workspace')
    const schedule = readStorage(storage, 'schedule')
    const version = schedule?.unit.version
    if (workspace?.unit.version === 2 || version === 1 || /^0\.[123]\./u.test(previous?.dshVersion)) return legacy
    if (version === 2 && (!hasHistory || !retainedSchedule(workspace, schedule))) return legacy
    // desktop-start.json is written *before* Host readiness. A log alone
    // cannot authorize a partially converted or unowned profile.
    if (!owner || previous?.shell !== 'electron' || !dsh04.test(previous.dshVersion)
      || workspace?.unit.version !== 3 || (schedule && version !== 2 && version !== 3)) return unknown
  } catch { return unknown }
}
