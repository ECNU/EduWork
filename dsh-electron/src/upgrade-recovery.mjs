import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { activateStage, assertNoLinks, copyBytes, copyPlan, exists, requiredSpace, sourceEntry, stageVerifiedCopy } from './migration-files.mjs'
import { checkDesktopHomeOwner } from '../../dsh-host/product-profile.mjs'
import { readMigrationJSON } from './first-run-migration-intent.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const generationId = (key, parent, hash) => digest([key, parent, hash]).slice(0, 16)
const validId = id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)
const json = async path => JSON.parse(await readFile(path, 'utf8'))

// The desktop owns the lifecycle. A drained request queue is not proof that
// the old Host, scheduled tasks and Chromium storage have all stopped.
async function offline({ isOffline }) {
  if (await isOffline?.() !== true) throw Error('请先完全退出旧版和新版客户端。')
}

function locations({ paths, distribution }) {
  const root = paths.userRoot
  // Keep only the state consumed by the old client. Never rewind a user's
  // working directories, credentials or the entire Chromium profile.
  const history = join(dirname(paths.home), 'upgrade-0.4')
  const live = {
    ...Object.fromEntries(['storages', 'sessions', 'attachments', 'imports/sessions.json', 'settings.yaml',
      'cordis.patch.yml', 'profiles/desktop-017/cordis.patch.yml'].map(name => ['dsh/' + name, join(paths.home, name)])),
    'browser/Local Storage': join(paths.userData, 'Local Storage'),
    'config/eduwork.jsonc': paths.config,
    ...Object.fromEntries(['update-preferences', 'software-update-preferences', 'update-channel-040']
      .map(name => ['state/' + name + '.json', join(paths.updateDataRoot, 'state', name + '.json')])),
  }
  if (paths.config !== join(root, 'config/eduwork.jsonc')) throw Error('升级保护不支持自定义配置路径。')
  const pointer = join(history, 'current.json'), pending = join(history, 'restoring')
  directory(history)
  const id = entry(pointer) ? readMigrationJSON(pointer, 128) : undefined
  if (id !== undefined && !validId(id)) throw Error('升级记录校验失败。')
  const before = id && join(history, id)
  if (before && !directory(before)) throw Error('升级副本缺失。')
  const after = before && join(before, 'after')
  return { root, live, pending, history, pointer, id, before, after, key: digest([distribution, root, live]) }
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
  await sourceEntry(paths.userRoot, join(paths.home, '.eduwork-desktop-home.json'))
  await checkDesktopHomeOwner({ home: paths.home, distribution, shell: 'electron' })
  return locations(options)
}

function generation({ before, key, id }) {
  const receipt = readMigrationJSON(join(before, 'receipt.json'))
  if (receipt?.key !== key || !/^[0-9a-f]{64}$/.test(receipt.hash)
    || (receipt.parent != null && !validId(receipt.parent))
    || (receipt.parent !== undefined && generationId(key, receipt.parent, receipt.hash) !== id)) throw Error('升级记录校验失败。')
  return receipt
}

// Synchronous, before Chromium selects its profile. A ready generation still
// needs the desktop's normal owner and live storage version checks.
function phaseOf(state, receipt = state.before && generation(state)) {
  const { history, before, pending, after } = state
  if (!before) return directory(history) && readdirSync(history).length ? 'unknown' : 'none'
  if (directory(pending)) return 'restoring'
  if (directory(after)) {
    restoreReceipt(state, receipt, after)
    return 'restored'
  }
  if (!directory(join(before, 'data'))) throw Error('升级副本缺失。')
  for (const phase of ['started', 'ready']) {
    const path = join(before, phase), info = entry(path)
    if (!info) continue
    if (info.size !== 64 || readFileSync(path, 'utf8') !== receipt.hash) throw Error('升级记录校验失败。')
    return phase
  }
  return 'protected'
}

export function readUpgradeState(options) {
  return phaseOf(locations(options))
}

const isSchedule = target => target.toLowerCase() === join('dsh/storages/schedule.json')
const attachments = 'dsh/attachments'
async function inventory(root, locations) {
  const plan = copyPlan(root), marks = {}
  let withoutTasks
  for (const [name, path] of Object.entries(locations)) {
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

const inFolder = (live, folder) => Object.fromEntries(Object.keys(live).map(name => [name, join(folder, name)]))

async function original(state, interrupted = false, receipt = state.before && generation(state)) {
  const { before, live } = state
  if (!before) throw Error('升级副本缺失。')
  const backup = join(before, 'data')
  const saved = await inventory(backup, inFolder(live, backup))
  // A resumed swap may already have moved the attachment tree into place.
  // The move check below must then find its exact fingerprint in the live home.
  const ready = saved.marks[attachments]
  if (interrupted && !ready) saved.marks[attachments] = receipt.attachments
  if (digest(saved.marks) !== receipt.hash) throw Error('升级副本与当前数据目录不匹配或校验失败。')
  return { backup, ...saved, hash: receipt.hash, ready }
}

async function protectionPlan(options) {
  const state = await layout(options)
  const { root, live, before } = state
  if (directory(state.pending)) throw Error('恢复尚未完成，请先继续恢复。')
  const phase = phaseOf(state)
  const saved = before && phase !== 'restored' ? await original(state) : null
  if (saved && phase !== 'protected') return { saved }
  const current = await inventory(root, live)
  if (saved?.hash === current.hash) return { saved }
  if (!current.plan.files.length) return null
  for (const name of ['workspace', 'schedule']) {
    const path = join(live['dsh/storages'], name + '.json')
    if (!await exists(path)) continue
    const { unit, tables } = await json(path)
    if (saved && unit?.name === name && unit.version === 3) return { saved }
    const supported = unit?.version === 2 || (name === 'schedule' && unit?.version === 1)
    if (unit?.name !== name || !supported || !tables || typeof tables !== 'object' || Array.isArray(tables)) {
      throw Error('未找到可验证的旧版数据，不能将升级后的存储用作原始副本。')
    }
  }
  return { state, current, saved }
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
  // Publish a new generation only after verification. Prior archives retain
  // stable paths even when two successive upgrades have identical inputs.
  const { key, history, pointer } = state
  const { plan, hash, marks } = current
  const id = generationId(key, state.id, hash)
  const before = join(history, id)
  if (!await sourceEntry(history, before)) {
    await stageCopy(options, state, { source: state.root, target: before, plan,
      receipt: { key, hash, parent: state.id ?? null, attachments: marks[attachments] } })
  }
  const verified = await original({ ...state, before, id })
  if (verified.hash !== hash) throw Error('升级记录校验失败。')
  await offline(options)
  const temp = pointer + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify(id), { flag: 'wx', mode: 0o600, flush: true })
    await rename(temp, pointer)
  } finally { await rm(temp, { force: true }) }
  return { backup: verified.backup, bytes: copyBytes(plan), superseded: saved?.backup }
}

// Called at the last cancellable boundary, before Chromium or Host can write.
export async function beginUpgrade(options) {
  const state = await layout(options)
  const { before, pending, after, root, live } = state
  if (!before || await exists(pending) || await exists(after)) throw Error('请先完成升级保护或恢复。')
  const started = join(before, 'started')
  if (phaseOf(state) !== 'protected') throw Error('升级已开始，请检查升级状态。')
  const saved = await original(state)
  if ((await inventory(root, live)).hash !== saved.hash) throw Error('旧版数据已变化，请重新备份。')
  await offline(options)
  await writeFile(started, saved.hash, { flag: 'wx', mode: 0o600, flush: true })
  // Only this launch can acknowledge readiness, from desktopReady after Host startup.
  return async () => {
    const current = locations(options)
    if (current.before !== before || phaseOf(current) !== 'started') throw Error('升级状态已变化。')
    renameSync(started, join(before, 'ready'))
  }
}

async function stageCopy(options, { root, live }, { source, target, plan, receipt }) {
  const { distribution, freeSpace, onProgress } = options
  const { stage } = await stageVerifiedCopy({ source, target, plan, distribution, freeSpace, onProgress,
    folder: receipt.previous ? 'restore' : 'data' })
  try {
    await offline(options)
    if ((await inventory(root, live)).hash !== receipt.hash) throw Error('数据仍在被写入，已停止复制。')
    await writeFile(join(stage, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    await activateStage(stage, target)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

const tokenFor = (state, saved, hash) => digest([state.key, state.id, saved.hash, hash])

function restoreReceipt(state, saved, folder) {
  const receipt = readMigrationJSON(join(folder, 'receipt.json'))
  if (typeof receipt?.tasksHeld !== 'boolean' || receipt.hash !== digest(receipt.previous)
    || receipt.token !== tokenFor(state, saved, receipt.hash)) throw Error('中断恢复记录校验失败。')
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
  for (let id = state.id; id;) {
    const before = join(state.history, id), after = join(before, 'after')
    if (!directory(before)) throw Error('升级副本缺失。')
    const cycle = { ...state, id, before, after }
    const receipt = generation(cycle)
    const current = id === state.id
    const token = digest([state.id, id, receipt.hash])
    id = receipt.parent
    if (!current && (!directory(join(before, 'data')) || (selected && token !== selected))) continue
    const phase = phaseOf(cycle, receipt)
    const restored = phase === 'restored'
    if (current && !restored) {
      if (id) await original(cycle, false, receipt)
      continue
    }
    if ((!restored && phase !== 'protected') || !directory(join(before, 'data'))) continue
    const saved = await original(cycle, restored, receipt)
    if (restored && saved.ready) throw Error('副本内容已变化。')
    if (restored && saved.withoutTasks) continue
    await checkContents(saved.backup, state.live)
    candidates.push({ backup: saved.backup, bytes: copyBytes(saved.plan), token })
    if (token === selected) break
  }
  await offline(options)
  if (locations(options).id !== state.id || directory(state.pending)) throw Error('升级记录已变化，请重新确认。')
  return candidates
}

export const previewUpgradeCleanup = options => cleanupCandidates(options)

// The main process supplies shell.trashItem. Never accept a renderer path.
export async function cleanupUpgradeBackup(options) {
  const items = await cleanupCandidates(options, options.token)
  const selected = items.find(item => item.token === options.token)
  if (!selected) throw Error('可清理副本已变化，请重新确认。')
  await options.trash(selected.backup)
}

async function restorePlan(options) {
  const state = await layout(options)
  const { root, live, pending, after } = state
  if (after && await exists(after)) throw Error('旧版已恢复，请先确认并保留两份数据。')
  const interrupted = !!await exists(pending)
  const saved = await original(state, interrupted)
  const current = await inventory(root, live)
  const tasksHeld = !!saved.withoutTasks
  let receipt
  if (interrupted) {
    receipt = restoreReceipt(state, saved, pending)
    if (receipt.tasksHeld !== tasksHeld) throw Error('中断恢复记录校验失败。')
  } else {
    // Replaying pendingDelivery can duplicate a real-world side effect.
    receipt = { hash: current.hash, previous: current.marks, token: tokenFor(state, saved, current.hash), tasksHeld }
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
  const { root, live, pending, after } = state
  if (options.token !== preview.token) throw Error('数据已变化，请重新确认恢复范围。')
  const { previous, tasksHeld } = receipt
  if (!preview.interrupted) await stageCopy(options, state, { source: saved.backup, target: pending, ...saved, receipt })

  // A rename leaves each entry in exactly one of three states: untouched,
  // parked or restored. Validate the whole set before resuming any move.
  const archive = join(pending, 'data'), stage = join(pending, 'restore')
  const parked = await inventory(archive, inFolder(live, archive))
  const staged = await inventory(stage, inFolder(live, stage))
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
  if ((await inventory(root, live)).hash !== digest(saved.marks)
    || (await inventory(archive, inFolder(live, archive))).hash !== receipt.hash) throw Error('恢复结果校验失败。')
  await rename(pending, after)
  // Only the redundant data tree is eligible for cleanup, never its parent
  // (which owns the new archive) or the only copy of a quarantined task table.
  return { archived: join(after, 'data'), tasksHeld, superseded: tasksHeld ? undefined : saved.backup }
}
