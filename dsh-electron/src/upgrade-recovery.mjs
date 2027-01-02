import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync } from 'node:fs'
import { mkdir, readdir, rename, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { assertNoLinks, copyBytes, copyPlan, exists, publishVerifiedCopy, requiredSpace, sourceEntry } from './migration-files.mjs'
import { atomicJSON, checkDesktopHomeOwner } from '../../dsh-host/product-profile.mjs'
import { readMigrationJSON } from './first-run-migration-intent.mjs'
import { assertRetirableStorage, upgradedEmptyWorkspace } from './upgrade-preflight.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const generationId = (key, parent, hash) => digest([key, parent, hash]).slice(0, 16)
const validId = id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)

// The desktop owns the lifecycle. A drained request queue is not proof that
// the old Host, scheduled tasks and Chromium storage have all stopped.
async function offline({ isOffline }) {
  if (await isOffline?.() !== true) throw Error('请先完全退出旧版和新版客户端。')
}

function canonicalSync(path) {
  path = resolve(path)
  try { return realpathSync.native(path) }
  catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    return join(canonicalSync(dirname(path)), basename(path))
  }
}

function locations({ paths, distribution }) {
  const root = canonicalSync(paths.userRoot), home = canonicalSync(paths.home)
  const userData = canonicalSync(paths.userData), config = canonicalSync(paths.config)
  const updateDataRoot = canonicalSync(paths.updateDataRoot)
  // Keep only the state consumed by the old client. Never rewind a user's
  // working directories, credentials or the entire Chromium profile.
  const history = join(dirname(home), 'upgrade-0.4')
  const live = {
    ...Object.fromEntries(['storages', 'sessions', 'attachments', 'imports/sessions.json', 'settings.yaml',
      'cordis.patch.yml', 'profiles/desktop-017/cordis.patch.yml'].map(name => ['dsh/' + name, join(home, name)])),
    'browser/Local Storage': join(userData, 'Local Storage'),
    'config/eduwork.jsonc': config,
    ...Object.fromEntries(['update-preferences', 'software-update-preferences', 'update-channel-040']
      .map(name => ['state/' + name + '.json', join(updateDataRoot, 'state', name + '.json')])),
  }
  if (config !== join(root, 'config/eduwork.jsonc')) throw Error('升级保护不支持自定义配置路径。')
  const pointer = join(history, 'current.json'), pending = join(history, 'restoring')
  directory(history)
  const id = entry(pointer) ? readMigrationJSON(pointer, 128) : undefined
  if (id !== undefined && !validId(id)) throw Error('升级记录校验失败。')
  const state = { root, live, pending, history, key: digest([distribution, root, live]) }
  return id ? generation(state, id) : state
}

function entry(path, directory = false) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && !(directory ? info.isDirectory() : info.isFile())) throw Error('升级记录校验失败。')
  return info
}
const directory = path => entry(path, true)

async function layout(options) {
  await offline(options)
  const { paths, distribution } = options
  await assertNoLinks(join(dirname(paths.home), 'upgrade-0.4'))
  const root = canonicalSync(paths.userRoot), home = canonicalSync(paths.home)
  await sourceEntry(root, join(home, '.eduwork-desktop-home.json'))
  await checkDesktopHomeOwner({ home, distribution, shell: 'electron' })
  return locations(options)
}

function generation(state, id) {
  const { history, key } = state, before = join(history, id)
  if (!directory(before)) throw Error('升级副本缺失。')
  const receipt = readMigrationJSON(join(before, 'receipt.json'))
  if (receipt?.key !== key || typeof receipt.hash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.hash)
    || (receipt.parent !== null && !validId(receipt.parent))
    || generationId(key, receipt.parent, receipt.hash) !== id) throw Error('升级记录校验失败。')
  return { ...state, id, before, after: join(before, 'after'), receipt }
}

// Synchronous, before Chromium selects its profile. A ready generation still
// needs the desktop's normal owner and live storage version checks.
function phaseOf(state) {
  const { history, before, pending, after, receipt } = state
  if (directory(pending)) return 'restoring'
  if (!before) return directory(history) && readdirSync(history).length ? 'unknown' : 'none'
  if (directory(after)) {
    restoreReceipt(state, after)
    return 'restored'
  }
  let result = 'protected'
  for (const phase of ['started', 'ready', 'retired']) {
    const path = join(before, phase), info = entry(path)
    if (!info) continue
    if (result !== 'protected' || info.size !== 64 || readFileSync(path, 'utf8') !== receipt.hash) throw Error('升级记录校验失败。')
    result = phase
  }
  if (result !== 'retired' && !directory(join(before, 'data'))) throw Error('升级副本缺失。')
  return result
}

function liveStorage({ live }, name) {
  const folder = live['dsh/storages']
  const path = join(folder, name + '.json')
  if (!directory(folder) || !entry(path)) return
  const data = readMigrationJSON(path)
  const { unit, tables } = data
  const supported = unit?.version === 3 || unit?.version === 2 || (name === 'schedule' && unit?.version === 1)
  if (unit?.name !== name || !supported || !tables || typeof tables !== 'object' || Array.isArray(tables)) {
    throw Error('无法确认存储版本，请保留现有数据和副本。')
  }
  return data
}

function converted(state) {
  const workspace = liveStorage(state, 'workspace'), schedule = liveStorage(state, 'schedule')
  return workspace?.unit.version === 3 || schedule?.unit.version === 3
}

// A v3 write is evidence that conversion started even if the launch marker
// is missing. Never infer this from ordinary edits after cancelling a launch.
function livePhase(state) {
  const phase = phaseOf(state)
  return phase === 'protected' && converted(state) ? 'started' : phase
}

export function readUpgradeState(options) {
  return livePhase(locations(options))
}

// A case-insensitive data volume can be mounted on any supported platform.
// Keep every spelling in the backup and never restore it into an active home.
const isSchedule = target => target.toLowerCase() === join('dsh/storages/schedule.json')
const attachments = 'dsh/attachments'
async function inventory(state, folder) {
  const root = folder ?? state.root
  const plan = copyPlan(root), marks = {}
  let withoutTasks
  for (const [name, live] of Object.entries(state.live)) {
    const path = folder ? join(folder, name) : live
    marks[name] = null
    if (!await sourceEntry(root, path)) continue
    const start = plan.files.length, dir = plan.directories.length
    await plan.addTree(path, name, '', name === attachments ? new Map() : undefined)
    const entries = plan.files.slice(start).map(({ target, bytes, sha256, linkTo }) => [target, bytes, sha256, linkTo])
    const fingerprint = files => digest([plan.directories.slice(dir), files])
    marks[name] = fingerprint(entries)
    if (name === 'dsh/storages' && entries.some(([target]) => isSchedule(target))) {
      withoutTasks = fingerprint(entries.filter(([target]) => !isSchedule(target)))
    }
  }
  return { plan, marks, withoutTasks, hash: digest(marks) }
}

async function original(state, interrupted = false) {
  const { before, receipt } = state
  if (!before) throw Error('升级副本缺失。')
  const backup = join(before, 'data')
  const saved = await inventory(state, backup)
  // A resumed swap may already have moved the attachment tree into place.
  // The move check below must then find its exact fingerprint in the live home.
  const ready = saved.marks[attachments]
  if (interrupted && !ready) saved.marks[attachments] = receipt.attachments
  if (saved.marks[attachments] !== receipt.attachments || digest(saved.marks) !== receipt.hash) throw Error('升级副本与当前数据目录不匹配或校验失败。')
  return { backup, ...saved, hash: receipt.hash, ready }
}

async function protectionPlan(options) {
  const state = await layout(options)
  const { before } = state
  const phase = phaseOf(state)
  if (phase === 'unknown') throw Error('无法确认升级记录，请保留原目录和副本。')
  if (phase === 'restoring') throw Error('恢复尚未完成，请先继续恢复。')
  if (phase === 'retired') throw Error('已确认清理旧版副本，无法再次用于升级。')
  const saved = before && phase !== 'restored' ? await original(state) : null
  if (saved && phase !== 'protected') return { saved }
  const current = await inventory(state)
  if (saved?.hash === current.hash) return { saved }
  if (!current.plan.files.length) return null
  if (converted(state)) {
    if (saved) return { saved }
    throw Error('不能将升级后的存储用作原始副本。')
  }
  return { state, current }
}

export async function previewUpgradeProtection(options) {
  const plan = await protectionPlan(options)
  const backupBytes = plan?.current ? copyBytes(plan.current.plan) : 0
  return { backupBytes, requiredBytes: requiredSpace(backupBytes) }
}

export async function protectUpgrade(options) {
  const result = await protectionPlan(options)
  if (!result) return null
  const { state, current, saved } = result
  if (!current) return { backup: saved.backup, bytes: copyBytes(saved.plan) }
  const { key, history } = state
  const { plan, hash, marks } = current
  const id = generationId(key, state.id, hash)
  const before = join(history, id)
  const receipt = { key, hash, parent: state.id ?? null, attachments: marks[attachments] }
  const copy = { source: state.root, plan, receipt }
  async function commit(root) {
    const verified = await original(generation({ ...state, history: root }, id))
    if (verified.hash !== hash) throw Error('升级记录校验失败。')
    await offline(options)
    await atomicJSON(join(root, 'current.json'), id, 0o600)
  }
  if (!state.id) {
    // Publish the first pointer with its generation. A missing pointer in a
    // nonempty history must remain indistinguishable from a damaged upgrade.
    if (directory(history)) await rmdir(history) // Windows cannot rename over an empty directory.
    await stageCopy(options, state, { ...copy, target: history, prefix: id, prepare: commit })
  } else {
    if (!await sourceEntry(history, before)) await stageCopy(options, state, { ...copy, target: before })
    await commit(history)
  }
  return { backup: join(before, 'data'), bytes: copyBytes(plan) }
}

// Called at the last cancellable boundary, before Chromium or Host can write.
export async function beginUpgrade(options) {
  const state = await layout(options)
  const { before } = state
  if (phaseOf(state) !== 'protected') throw Error('升级已开始或保护未完成，请检查升级状态。')
  const started = join(before, 'started')
  const saved = await original(state)
  if ((await inventory(state)).hash !== saved.hash) {
    if (converted(state)) throw Error('数据已按新版格式改写，请保留现有副本并先恢复或核对升级状态。')
    throw Error('旧版数据已变化，请重新备份。')
  }
  await offline(options)
  await writeFile(started, saved.hash, { flag: 'wx', mode: 0o600, flush: true })
  // Only this protected, offline handoff may complete an empty registry.
  // A failed write leaves the started marker and the original v2 backup.
  if (options.dshVersion === '0.4.0-rc.2') {
    await offline(options)
    const workspace = liveStorage(state, 'workspace')
    const empty = upgradedEmptyWorkspace(workspace)
    if (empty) {
      if (digest(workspace) !== digest(readMigrationJSON(join(saved.backup, 'dsh/storages/workspace.json')))) {
        throw Error('旧版工作区已变化，请保留副本并检查恢复选项。')
      }
      await atomicJSON(join(state.live['dsh/storages'], 'workspace.json'), empty, 0o600)
    }
  }
  // Only this launch can acknowledge readiness, from desktopReady after Host startup.
  return async () => {
    const current = locations(options)
    if (current.before !== before || phaseOf(current) !== 'started') throw Error('升级状态已变化。')
    renameSync(started, join(before, 'ready'))
  }
}

async function stageCopy(options, state, { source, target, plan, receipt, prefix = '', prepare }) {
  const { distribution, freeSpace, onProgress } = options
  const folder = join(prefix, receipt.previous ? 'restore' : 'data')
  await publishVerifiedCopy({ source, target, plan, distribution, freeSpace, onProgress, folder }, async stage => {
    await offline(options)
    if ((await inventory(state)).hash !== receipt.hash) throw Error('数据仍在被写入，已停止复制。')
    await writeFile(join(stage, prefix, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    await prepare?.(stage)
  })
}

const tokenFor = (state, hash) => digest([state.key, state.id, state.receipt.hash, hash])

function restoreReceipt(state, folder) {
  const receipt = readMigrationJSON(join(folder, 'receipt.json'))
  if (typeof receipt?.tasksHeld !== 'boolean' || receipt.hash !== digest(receipt.previous)
    || receipt.token !== tokenFor(state, receipt.hash)) throw Error('中断恢复记录校验失败。')
  return receipt
}

// inventory() hashes managed trees, but a user may also have put a file
// beside them. Check their parent directories before trashing the data root.
async function checkContents(backup, live, dir = '') {
  for (const item of await readdir(join(backup, dir), { withFileTypes: true })) {
    const name = dir + item.name
    if (Object.hasOwn(live, name)) continue
    if (!item.isDirectory() || !Object.keys(live).some(key => key.startsWith(name + '/'))) throw Error('副本内容已变化。')
    await checkContents(backup, live, name + '/')
  }
}

// Follow published predecessors only. A staged or unrelated directory is
// never a cleanup candidate, even if its name looks like a generation ID.
async function cleanupCandidates(options, selected) {
  const state = await layout(options)
  if (directory(state.pending)) throw Error('恢复尚未完成，请先继续恢复。')
  const candidates = []
  // Ordinary housekeeping must never offer to discard the user's rollback option.
  const retire = options.retireCurrent === true
  for (let id = state.id; id;) {
    const current = id === state.id
    const cycle = current ? state : generation(state, id)
    const { before, receipt } = cycle
    id = retire ? null : receipt.parent
    if (!current && !directory(join(before, 'data'))) continue
    const phase = phaseOf(cycle)
    const restored = phase === 'restored'
    const token = digest([state.id, cycle.id, receipt.hash, phase])
    if (retire) {
      if (phase !== 'ready' && phase !== 'retired') break
    } else if (current && !restored) {
      if (receipt.parent && phase !== 'retired') await original(cycle)
      continue
    } else if (!restored && phase !== 'protected') continue
    if ((selected && token !== selected) || !directory(join(before, 'data'))) continue
    const saved = await original(cycle, restored)
    if (restored && saved.ready) throw Error('副本内容已变化。')
    if (restored && saved.withoutTasks) continue
    await checkContents(saved.backup, state.live)
    candidates.push({ backup: saved.backup, bytes: copyBytes(saved.plan), token, phase })
    if (token === selected) break
  }
  await offline(options)
  const latest = locations(options)
  if (latest.id !== state.id || directory(state.pending)) throw Error('升级记录已变化，请重新确认。')
  if (retire && candidates.length) {
    // Recheck after the asynchronous backup scan, for both preview and
    // execution. A prior consent to retire cannot vouch for current data.
    if (phaseOf(latest) !== candidates[0].phase) throw Error('升级记录已变化，请重新确认。')
    const folder = latest.live['dsh/storages']
    assertRetirableStorage(folder)
    // On a case-sensitive disk the normal reader misses a second task table.
    if (readdirSync(folder).some(name => name !== 'schedule.json' && name.toLowerCase() === 'schedule.json')) {
      throw Error('任务表文件名异常，已保留旧版副本。')
    }
  }
  return candidates
}

export const previewUpgradeCleanup = options => cleanupCandidates(options)

// The main process supplies shell.trashItem. Never accept a renderer path.
export async function cleanupUpgradeBackup(options) {
  if (typeof options.trash !== 'function') throw Error('当前无法移入回收站。')
  const items = await cleanupCandidates(options, options.token)
  const selected = items.find(item => item.token === options.token)
  if (!selected) throw Error('可清理副本已变化，请重新确认。')
  if (selected.phase === 'ready') {
    // Commit consent first. A crash on either side of trash must not block startup.
    const state = locations(options)
    if (phaseOf(state) !== 'ready' || join(state.before, 'data') !== selected.backup) throw Error('升级记录已变化，请重新确认。')
    renameSync(join(state.before, 'ready'), join(state.before, 'retired'))
  }
  await options.trash(selected.backup)
}

async function restorePlan(options) {
  const state = await layout(options)
  const phase = livePhase(state)
  if (phase === 'protected') throw Error('升级尚未开始，不能回退仍在使用的旧版数据。')
  if (phase === 'restored') throw Error('旧版已恢复，请先确认并保留两份数据。')
  if (phase === 'retired') throw Error('已确认清理旧版副本，无法回退。')
  const interrupted = phase === 'restoring'
  const saved = await original(state, interrupted)
  const current = await inventory(state)
  const tasksHeld = !!saved.withoutTasks
  let receipt
  if (interrupted) {
    receipt = restoreReceipt(state, state.pending)
    if (receipt.tasksHeld !== tasksHeld) throw Error('中断恢复记录校验失败。')
  } else {
    // Replaying pendingDelivery can duplicate a real-world side effect.
    receipt = { hash: current.hash, previous: current.marks, token: tokenFor(state, current.hash), tasksHeld }
  }
  const copy = target => target !== join(attachments) && !target.startsWith(join(attachments) + sep)
  saved.plan.files = saved.plan.files.filter(file => !isSchedule(file.target) && copy(file.target))
  saved.plan.directories = saved.plan.directories.filter(copy)
  if (tasksHeld) saved.marks['dsh/storages'] = saved.withoutTasks
  const restoreBytes = interrupted ? 0 : copyBytes(saved.plan)
  const preview = { token: receipt.token, taskReview: tasksHeld, interrupted, restoreBytes, requiredBytes: requiredSpace(restoreBytes) }
  return { state, saved, current, receipt, preview }
}

export async function previewUpgradeRestore(options) {
  return (await restorePlan(options)).preview
}

export async function restoreUpgrade(options) {
  const { state, saved, current, receipt, preview } = await restorePlan(options)
  const { live, pending, after } = state
  if (options.token !== preview.token) throw Error('数据已变化，请重新确认恢复范围。')
  const { previous, tasksHeld } = receipt
  if (!preview.interrupted) await stageCopy(options, state, { source: saved.backup, target: pending, ...saved, receipt })

  // A rename leaves each entry in exactly one of three states: untouched,
  // parked or restored. Validate the whole set before resuming any move.
  const archive = join(pending, 'data'), stage = join(pending, 'restore')
  const parked = await inventory(state, archive)
  const staged = await inventory(state, stage)
  const moves = []
  for (const [name, path] of Object.entries(live)) {
    const active = current.marks[name], held = parked.marks[name]
    const ready = name === attachments ? saved.ready : staged.marks[name]
    const prior = previous[name], desired = saved.marks[name]
    if (active === desired && held === prior && ready === null) continue
    if (ready !== desired || !((active === prior && held === null) || (active === null && held === prior))) {
      throw Error('恢复期间数据已变化，请保留原目录和两份副本。')
    }
    if (active) moves.push([path, join(archive, name)])
    if (ready) moves.push([join(name === attachments ? saved.backup : stage, name), path])
  }
  for (const [from, to] of moves) {
    await offline(options)
    await mkdir(dirname(to), { recursive: true })
    if (await exists(to)) throw Error('恢复目标已存在。')
    await rename(from, to)
  }
  await offline(options)
  if ((await inventory(state)).hash !== digest(saved.marks)
    || (await inventory(state, archive)).hash !== receipt.hash) throw Error('恢复结果校验失败。')
  await rename(pending, after)
  return { archived: join(after, 'data'), tasksHeld }
}
