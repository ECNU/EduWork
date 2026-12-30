import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertNoLinks, copyPlan, copyVerified, exists, requireSpace, sourceEntry } from './migration-files.mjs'
import { checkDesktopHomeOwner } from '../../dsh-host/product-profile.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const json = async path => JSON.parse(await readFile(path, 'utf8'))

// The desktop owns the lifecycle. A drained request queue is not proof that
// the old Host, scheduled tasks and Chromium storage have all stopped.
async function offline({ isOffline }) {
  if (await isOffline?.() !== true) throw Error('请先完全退出旧版和新版客户端。')
}

async function layout(options) {
  await offline(options)
  const { paths, distribution } = options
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
  await assertNoLinks(history)
  await sourceEntry(root, join(paths.home, '.eduwork-desktop-home.json'))
  await checkDesktopHomeOwner({ home: paths.home, distribution, shell: 'electron' })
  const pending = join(history, 'restoring'), after = join(history, 'after')
  if (await exists(after)) throw Error('旧版已恢复，请先确认并保留两份数据。')
  return { root, live, history, pending, after, before: join(history, 'before'), key: digest([distribution, root, live]) }
}

const schedule = join('dsh/storages/schedule.json')
async function inventory(root, locations) {
  const plan = copyPlan(root), marks = {}
  let withoutTasks
  for (const [name, path] of Object.entries(locations)) {
    marks[name] = null
    if (!await sourceEntry(root, path)) continue
    const start = plan.files.length, dir = plan.directories.length
    await plan.addTree(path, name)
    const entries = plan.files.slice(start).map(({ target, bytes, sha256 }) => [target, bytes, sha256])
    const fingerprint = files => digest([plan.directories.slice(dir), files])
    marks[name] = fingerprint(entries)
    if (name === 'dsh/storages' && entries.some(([target]) => target === schedule)) {
      withoutTasks = fingerprint(entries.filter(([target]) => target !== schedule))
    }
  }
  return { plan, marks, withoutTasks, hash: digest(marks), bytes: plan.files.reduce((sum, file) => sum + file.bytes, 0) }
}

const inFolder = (live, folder) => Object.fromEntries(Object.keys(live).map(name => [name, join(folder, name)]))

async function original({ before, key, live }) {
  await sourceEntry(before, join(before, 'receipt.json'))
  const receipt = await json(join(before, 'receipt.json'))
  const backup = join(before, 'data')
  const saved = await inventory(backup, inFolder(live, backup))
  if (receipt.key !== key || saved.hash !== receipt.hash) throw Error('升级副本与当前数据目录不匹配或校验失败。')
  return { backup, ...saved }
}

export async function protectUpgrade(options) {
  const state = await layout(options)
  const { root, live, before, key } = state
  if (await exists(state.pending)) throw Error('恢复尚未完成，请先继续恢复。')
  if (!await exists(before)) {
    const { plan, hash, bytes } = await inventory(root, live)
    if (!plan.files.length) return null
    for (const name of ['workspace', 'schedule']) {
      const path = join(live['dsh/storages'], name + '.json')
      if (!await exists(path)) continue
      const { unit, tables } = await json(path)
      const supported = unit?.version === 2 || (name === 'schedule' && unit?.version === 1)
      if (unit?.name !== name || !supported || !tables || typeof tables !== 'object' || Array.isArray(tables)) {
        throw Error('未找到可验证的旧版数据，不能将升级后的存储用作原始副本。')
      }
    }
    await stageCopy(options, state, { source: root, target: before, plan, bytes, receipt: { key, hash } })
  }
  const { backup, bytes } = await original(state)
  return { backup, bytes }
}

async function stageCopy(options, { root, history, live }, { source, target, plan, bytes, receipt }) {
  await mkdir(history, { recursive: true, mode: 0o700 })
  await requireSpace(history, bytes, options.freeSpace)
  const stage = await mkdtemp(join(history, 'copy-'))
  try {
    await copyVerified(source, join(stage, receipt.previous ? 'restore' : 'data'), plan, options.onProgress)
    await offline(options)
    if ((await inventory(root, live)).hash !== receipt.hash) throw Error('数据仍在被写入，已停止复制。')
    await writeFile(join(stage, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    await rename(stage, target)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

const tokenFor = (state, saved, hash) => digest([state.key, saved.hash, hash])

async function restorePlan(options) {
  const state = await layout(options)
  const { root, live, pending } = state
  const saved = await original(state)
  const current = await inventory(root, live)
  const interrupted = !!await exists(pending)
  let receipt
  if (interrupted) {
    const path = join(pending, 'receipt.json')
    await sourceEntry(pending, path)
    receipt = await json(path)
    if (typeof receipt.tasksHeld !== 'boolean' || receipt.hash !== digest(receipt.previous) || receipt.token !== tokenFor(state, saved, receipt.hash)) {
      throw Error('中断恢复记录校验失败。')
    }
  } else {
    // Replaying pendingDelivery can duplicate a real-world side effect.
    receipt = { hash: current.hash, previous: current.marks, token: tokenFor(state, saved, current.hash),
      tasksHeld: !!saved.withoutTasks && options.tasksReviewed !== true }
  }
  const preview = { token: receipt.token, taskReview: !!saved.withoutTasks, interrupted }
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
  if (tasksHeld) {
    saved.plan.files = saved.plan.files.filter(file => file.target !== schedule)
    saved.marks['dsh/storages'] = saved.withoutTasks
  }
  if (!preview.interrupted) await stageCopy(options, state, { source: saved.backup, target: pending, ...saved, receipt })

  // A rename leaves each entry in exactly one of three states: untouched,
  // parked or restored. Validate the whole set before resuming any move.
  const archive = join(pending, 'data'), stage = join(pending, 'restore')
  const parked = await inventory(archive, inFolder(live, archive))
  const staged = await inventory(stage, inFolder(live, stage))
  const moves = []
  for (const [name, path] of Object.entries(live)) {
    const active = current.marks[name], held = parked.marks[name], ready = staged.marks[name]
    const prior = previous[name], desired = saved.marks[name]
    if (active === desired && held === prior && ready === null) continue
    if (ready !== desired || !((active === prior && held === null) || (active === null && held === prior))) {
      throw Error('恢复期间数据已变化，请保留原目录和两份副本。')
    }
    if (active) moves.push([path, join(archive, name)])
    if (ready) moves.push([join(stage, name), path])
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
  return { archived: join(after, 'data'), tasksHeld }
}
