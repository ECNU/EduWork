import { constants, createReadStream } from 'node:fs'
import { readdir, lstat, realpath, mkdir, copyFile, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, dirname, basename } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { findSessionCandidates, inspectSession, loadImportFormats, prepareImportCatalogs, sourceVersion } from './import-inspection.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const inside = (root, path) => { const r = relative(root, path); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) }
async function exists(path) { try { return await lstat(path) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
async function hashFile(path) { const h = createHash('sha256'); for await (const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex') }
const ignored = new Set(['node_modules', '.git', '.venv', '__pycache__'])
const systemAliases = process.platform === 'darwin' ? new Map([['/var', '/private/var'], ['/tmp', '/private/tmp']]) : new Map()
async function noLinks(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    if ((await exists(current))?.isSymbolicLink()
      && (!systemAliases.has(current) || await realpath(current) !== systemAliases.get(current)))
      throw Error(`导入路径不能通过目录链接：${current}`)
    if (dirname(current) === current) break
  }
}
async function saveLedger(path, value) {
  await noLinks(path)
  const temporary = `${path}.${randomUUID()}.tmp`
  try { await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' }); await rename(temporary, path) }
  finally { await rm(temporary, { force: true }) }
}

// Directory links are never followed; an imported tree cannot redirect writes
// out of the current data directory or read files outside the selected source.
async function copyTree(source, target, options) {
  const { mappings, warnings, progress, exclude } = options
  if (source === exclude) return
  // For existing logs only repair referenced files. Paths still come from the checked tree.
  if (options.repair && !options.repair.includes(target.replaceAll('\\', '/'))) return
  const item = await exists(source)
  if (!item) return
  if (item.isSymbolicLink()) { warnings.push(`未复制目录链接：${source}`); return }
  if ((await exists(target))?.isSymbolicLink()) throw Error(`目标位置是目录链接：${target}`)
  if (item.isDirectory()) {
    await mkdir(target, { recursive: true })
    for (const row of await readdir(source)) if (!ignored.has(row)) await copyTree(join(source, row), join(target, row), options)
  } else if (item.isFile()) {
    const old = await exists(target)
    if (old) {
      if (options.repair) return
      if (old.isFile() && await hashFile(source) === await hashFile(target)) return
      const alternate = `${target}.import-${(await hashFile(source)).slice(0, 12)}`
      mappings.unshift([source, alternate]); warnings.push(`同名文件保留为：${alternate}`)
      return copyTree(source, alternate, options)
    }
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target, constants.COPYFILE_EXCL)
    progress()
  }
}

// Match DSH session-log-export's content fields. Never interpret tool arguments
// or arbitrary extension payloads as requests to read local files.
function attachmentBlocks(events) {
  const blocks = []
  const add = content => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if ((block?.type === 'image' || block?.type === 'file') && block.attachment) blocks.push(block)
    }
  }
  for (const { type, data } of events) {
    if (type === 'user/message' || type === 'tool/ptc-dispatch') add(data.content)
    if (['system/message', 'developer/message', 'tool/result', 'team/message/queued', 'assistant/message'].includes(type)) add(data.message?.content)
    if (type === 'agent/inbox/spliced') for (const message of data.inserted ?? []) add(message.content)
    if (type === 'compaction/summary') { add(data.summary); add(data.rawOutput) }
    if (type === 'assistant/message' || type === 'assistant/attempt') for (const record of data.stream ?? []) {
      if (record.type === 'chunk' && record.chunk?.type === 'block-end') add([record.chunk.block])
    }
  }
  return blocks
}

export async function openImportStore(root, compression = 'zstd') {
  const [{ Context }, jsonlModule] = await Promise.all([import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-session-persistence-jsonl')])
  const Jsonl = jsonlModule.default ?? jsonlModule
  const ctx = new Context()
  try { await ctx.plugin(Jsonl, { root, compression }); return { persistence: ctx.sessionPersistence, close: () => ctx.fiber.dispose() } }
  catch (error) { await ctx.fiber.dispose(); throw error }
}

export async function findImportHomes(programRoot, targetHome) {
  const root = await realpath(programRoot), target = await realpath(targetHome)
  if (inside(root, target) || inside(target, root)) throw Error('请选择另一份旧客户端的程序根目录，不能导入当前客户端自身。')
  const data = join(root, 'data'); await noLinks(data)
  const rows = await readdir(data, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') throw Error('没有找到 data 目录，请选择包含程序和 data 的旧客户端根目录。'); throw e })
  const homes = []
  for (const row of rows) {
    if (!row.isDirectory() || row.isSymbolicLink()) continue
    const home = row.name === 'dsh' ? join(data, 'dsh') : /-(electron|wails)$/.test(row.name) ? join(data, row.name, 'dsh') : null
    if (home && (await exists(home))?.isDirectory() && !(await lstat(home)).isSymbolicLink() && (await exists(join(home, 'sessions')))?.isDirectory()) homes.push(home)
  }
  if (!homes.length) throw Error('此目录中没有找到可导入的会话数据。支持 ChatECNU Work 0.2 及 EduWork 的程序根目录。')
  // Read all homes, newest shell first. A source log already contained in a
  // newer imported log is skipped, so retained migration snapshots do not
  // create duplicate conversations.
  homes.sort((a, b) => Number(b.includes('-electron')) - Number(a.includes('-electron')) || Number(b.includes('-wails')) - Number(a.includes('-wails')))
  return { root, homes }
}

function remap(value, mappings) {
  if (typeof value === 'string') {
    for (const [from, to] of mappings) for (const [a, b] of [[from, to], [from.replaceAll('\\', '/'), to.replaceAll('\\', '/')]]) value = value.split(a).join(b)
    return value
  }
  if (Array.isArray(value)) return value.map(row => remap(row, mappings))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v, mappings)]))
  return value
}
const localChild = (event, inherited) => event.type === 'subagent/catalog' && event.seq >= inherited && event.data.mode !== 'external'
const prefix = (a, b) => a.length <= b.length && a.every((row, i) => JSON.stringify(row) === JSON.stringify(b[i]))
const inventoryKey = ({ groups, unknown }) => JSON.stringify([
  ...groups.flat().map(row => row.path), ...unknown.map(row => row.path),
].sort())

// Snapshot ownership at preview. Starting a registry on the source would
// upgrade it in place, so use DSH's table schemas without opening it for write.
async function workspaceIndex(home, registry) {
  const file = join(home, 'storages', 'workspace.json')
  await noLinks(file)
  if (!await exists(file)) return
  const { unit, tables, global } = JSON.parse(await readFile(file, 'utf8'))
  if (!unit || unit.version < 2 || (!registry && unit.version === 2)) return
  if (unit.version >= 3 && !registry?.environments) throw Error('请使用支持多目录工作区的版本导入此客户端的数据。')
  const { workspaceDomainSpec } = await import('@deepseek-ai/dsh-workspace')
  if (unit.version !== workspaceDomainSpec.version && !workspaceDomainSpec.compatibleVersions?.includes(unit.version)) throw Error('当前版本无法识别来源工作区，请先更新客户端。')
  const { archivedSessionIds, pinnedSessionIds } = workspaceDomainSpec.global.schema.parse(global ?? workspaceDomainSpec.global.initial)
  const schemas = workspaceDomainSpec.tables, owners = new Map(), environments = new Map()
  for (const [id, row] of Object.entries(tables.workspaces)) {
    const ws = schemas.workspaces.valueSchema.parse(row)
    const resources = ws.defaultEnvironmentId === undefined ? [{ kind: 'dir', path: ws.path }]
      : schemas.environments.valueSchema.parse(tables.environments[ws.defaultEnvironmentId]).resources
    const project = { id, key: 'workspace/' + digest(JSON.stringify([home, id])), title: ws.title, resources }
    if (ws.defaultEnvironmentId !== undefined) {
      if (environments.has(ws.defaultEnvironmentId)) throw Error('多个工作区引用了同一个环境，请先在原客户端核对。')
      environments.set(ws.defaultEnvironmentId, project)
    }
    for (const sid of ws.sessionIds) {
      if (owners.has(sid)) throw Error('同一会话属于多个工作区，请先在原客户端核对。')
      owners.set(sid, { owner: project, order: owners.size })
    }
  }
  return { owners, environments, archived: new Set(archivedSessionIds), pins: new Map(pinnedSessionIds.map((id, index) => [id, index])) }
}

export class DataImporter {
  constructor({ home, persistence, openStore = openImportStore, loadFormats = loadImportFormats, registry }) {
    Object.assign(this, { home, persistence, openStore, loadFormats, registry })
  }
  empty() { return { id: '', state: 'idle', message: '', total: 0, completed: 0, imported: 0, skipped: 0, conflicts: 0, files: 0, warnings: [], report: '', source: '', sourceVersion: '', targetFormat: 0, formats: [], scanned: 0, found: 0, excluded: 0, olderCopies: 0, issues: [], failed: 0 } }
  status() { return structuredClone(this.job ?? this.empty()) }
  async close() { await this.running; await this.cleanup() }
  async cleanup() {
    const staging = this.prepared?.staging
    this.prepared = null
    if (staging && dirname(staging) === join(await realpath(this.home), 'imports')) await rm(staging, { recursive: true, force: true })
  }
  async cancel() {
    if (['running', 'scanning'].includes(this.job?.state)) throw Error('正在处理数据，请等待完成。')
    await this.cleanup(); this.job = null; return this.status()
  }
  preview(source) {
    if (['running', 'scanning'].includes(this.job?.state)) throw Error('已有数据检查或导入正在进行，请等待完成。')
    this.job = { ...this.empty(), id: randomUUID(), state: 'scanning', message: '正在检查数据版本与完整性…', source }
    this.running = this.prepare(source).catch(async error => { this.job.state = 'error'; this.job.message = error.message; await this.cleanup() })
    return this.status()
  }
  async prepare(source) {
    await this.cleanup()
    const job = this.job, home = await realpath(this.home), { root, homes } = await findImportHomes(source, home)
    for (const path of ['imports', 'attachments', 'imported-workspaces']) await noLinks(join(home, path))
    const reportRoot = join(home, 'imports'); await mkdir(reportRoot, { recursive: true })
    const staging = join(reportRoot, `.staging-${job.id}`), records = [], formats = await this.loadFormats()
    this.prepared = { root, homes, staging, records }
    job.sourceVersion = await sourceVersion(root); job.targetFormat = formats.currentVersion
    const inventories = []
    let legacyDescriptors = 0
    for (const sourceHome of homes) {
      await noLinks(join(sourceHome, 'sessions'))
      inventories.push({ sourceHome, ...await findSessionCandidates(sourceHome) })
    }
    job.found = inventories.reduce((sum, row) => sum + row.groups.length + row.unknown.length, 0)
    const issue = (path, category, reason) => { job.excluded++; job.scanned++; job.issues.push({ path: relative(root, path), category, reason }) }
    for (const { sourceHome, groups, unknown } of inventories) {
      const workspaces = await workspaceIndex(sourceHome, this.registry)
      const catalogs = await prepareImportCatalogs(groups, formats, noLinks, () => {
        job.message = '正在检查旧会话及子会话关系…'
      })
      for (const row of unknown) issue(row.path, 'unsupported', row.reason)
      for (const group of groups) {
        const candidate = group[0]
        if (!job.formats.includes(candidate.version)) job.formats.push(candidate.version)
        job.olderCopies += group.filter(row => row.version < candidate.version).length
        job.message = `正在检查会话 ${job.scanned + 1} / ${job.found}`
        let store, write
        try {
          await noLinks(candidate.path)
          if (group[1]?.version === candidate.version) throw Error('同一代会话存在多份编码文件，无法确定应使用哪份；请先在来源客户端整理')
          if (catalogs.errors.has(candidate.path)) throw catalogs.errors.get(candidate.path)
          const artifact = await inspectSession(candidate, catalogs.forSession(candidate))
          const staged = join(staging, String(job.scanned))
          store = await this.openStore(staged)
          write = await store.persistence.create(artifact.header, { inheritedEventCount: artifact.inheritedEventCount })
          await write.append(artifact.events); await write.flush(); await write.close(); write = null
          legacyDescriptors += artifact.legacyDescriptors
          records.push({ staged, header: artifact.header, sourceHome, workspaces, ...workspaces?.owners.get(artifact.header.id),
            media: attachmentBlocks(artifact.events) })
          job.total++; job.scanned++
        } catch (error) { issue(candidate.path, error.category ?? 'invalid', error.message) }
        finally { await write?.close(); await store?.close() }
      }
      if (inventoryKey({ groups, unknown }) !== inventoryKey(await findSessionCandidates(sourceHome)))
        throw Error('检查期间来源会话目录发生变化，请退出旧客户端再重试')
      await catalogs.validate()
    }
    job.formats.sort((a,b) => a-b)
    if (legacyDescriptors) job.warnings.push(`已兼容 ${legacyDescriptors} 份旧子代理描述 v2；正文与原有配置保留，来源文件未修改。`)
    job.state = 'ready'
    job.message = `检查完成：${job.total} 个会话可导入，${job.excluded} 项无法导入。${job.olderCopies ? `另有 ${job.olderCopies} 份旧代文件，按最新代处理。` : ''}`
    job.report = join(reportRoot, `${job.id}.json`)
    await writeFile(job.report, JSON.stringify(job, null, 2), 'utf8')
  }
  start(source) {
    if (this.job?.state !== 'ready' || source !== this.job.id || !this.prepared) throw Error('请先检查来源目录，再确认导入。')
    if (!this.job.total) throw Error('没有可导入的会话，请查看检查结果。')
    this.job.state = 'running'; this.job.message = '正在合并已检查的会话…'
    this.running = this.run().catch(error => { this.job.state = 'error'; this.job.message = error.message }).finally(() => this.cleanup())
    return this.status()
  }
  async readStaged(record) {
    const store = await this.openStore(record.staged)
    let log
    try {
      log = await store.persistence.open(record.header.id, 'read')
      const { header, inheritedEventCount } = log, { events } = await log.read()
      if (!record.key) {
        const json = JSON.stringify({ header, events })
        record.key = header.id + ':' + digest(json)
        record.legacyPaths = json.includes('attachments')
      }
      return { header, inheritedEventCount, events }
    } finally { await log?.close(); await store.close() }
  }

  async matchSession(row, ledger, existing, seenInRoot) {
    const { id } = row.header
    const { header, events, inheritedEventCount } = await this.readStaged(row)
    const scopedKey = id + ':' + digest(JSON.stringify([row.sourceHome, row.key]))
    if (ledger[scopedKey]) row.key = scopedKey
    const saved = ledger[row.key]
    const known = saved === id ? existing : saved && await this.persistence.stat(saved)
    if (!known && !existing) return
    // Keep the original receipt if this home needs a separate copy of an
    // otherwise identical child under a different parent.
    if (known) row.scopedKey = scopedKey
    const targetId = known ? saved : id
    // Two homes can hold snapshots of one project, or distinct projects
    // sharing both a directory and a session id. Compare the original ids
    // before consulting a registry that may have remapped them on import.
    const previousOwner = seenInRoot.get(targetId)
    if (row.owner && previousOwner !== undefined) {
      if (previousOwner !== row.owner.id) return
    } else if (row.owner && this.registry.resolveBySession) {
      const local = this.registry.resolveBySession(targetId)
      if (local ? local.id !== (ledger[row.owner.key] ?? row.owner.id) : !known) return
    }
    const children = events.filter(event => localChild(event, inheritedEventCount))
    let current
    try {
      if (!known || children.length) current = await this.persistence.open(known ? saved : id, 'read')
      const target = current && (await current.read()).events
      if (!known && (header.origin !== current.header.origin
        || inheritedEventCount !== current.inheritedEventCount || !prefix(events, target))) return
      const matched = (known ?? current).header
      row.refs = [[header.parentSession, matched.parentSession]]
      row.cwd = matched.cwd
      for (const event of children) row.refs.push([event.data.childId, target[event.seq]?.data?.childId])
      return known ? saved : id
    } finally { await current?.close() }
  }

  // DSH can remove a log before it succeeds in removing its registry entries.
  registered(id) {
    const r = this.registry
    return r?.resolveBySession?.(id) || r?.pinnedSessionIds?.includes(id) || r?.archivedSessionIds?.includes(id)
  }

  // A child may sort before its parent. Resolve both directions within one
  // source home before writing any log, without retaining the event corpus.
  async *planImports(records, ledger) {
    const seenInRoot = new Map()
    for (const batch of Map.groupBy(records, row => row.sourceHome).values()) {
      const ids = new Map(batch.map(row => [row.header.id, row.header.id]))
      const prior = new Set(Object.keys(ledger).map(key => key.slice(0, key.lastIndexOf(':'))))
      const copy = async row => {
        if (row.scopedKey) row.key = row.scopedKey
        let id = 'session-import-' + row.key.split(':').at(-1).slice(0, 32)
        // A log without a committed receipt may be incomplete.
        while (ids.has(id) || this.registered(id) || await this.persistence.stat(id)) id += '-' + randomUUID().slice(0, 8)
        ids.set(row.header.id, id)
        row.skip = false
        this.job.conflicts++
      }
      for (const row of batch) {
        const { id } = row.header
        try {
          const existing = await this.persistence.stat(id)
          const occupied = existing || this.registered(id)
          if (!occupied && !prior.has(id)) continue
          const match = await this.matchSession(row, ledger, existing, seenInRoot)
          if (match) { ids.set(id, match); row.skip = true }
          else if (occupied) await copy(row)
        } catch (error) { row.error = error; ids.delete(id) }
      }
      // A new copy can invalidate an otherwise matching parent or child.
      let changed
      do {
        changed = false
        for (const row of batch) {
          if (row.skip && row.refs.some(([from, to]) => (ids.get(from) ?? from) !== to)) {
            await copy(row)
            changed = true
          }
        }
      } while (changed)
      // DSH prepends each attached session. Pin order is independent of project order.
      for (const row of batch.sort((a, b) => (b.order ?? -1) - (a.order ?? -1))) {
        yield { row, ids }
        const resolved = ids.get(row.header.id)
        if (!row.error && resolved && row.owner) seenInRoot.set(resolved, row.owner.id)
      }
    }
  }

  async run() {
    const job = this.job, home = await realpath(this.home)
    const { root, homes, records } = this.prepared
    for (const path of ['imports', 'attachments', 'imported-workspaces']) await noLinks(join(home, path))
    const reportRoot = join(home, 'imports'); await mkdir(reportRoot, { recursive: true })
    if ((await lstat(reportRoot)).isSymbolicLink()) throw Error('导入目录不能是链接。')
    const ledgerPath = join(reportRoot, 'sessions.json')
    await noLinks(ledgerPath)
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8').catch(e => { if (e.code === 'ENOENT') return '{}'; throw e }))
    const workspaceCopies = new Map()
    const progress = () => { job.files++; job.message = `正在复制文件… ${job.files} 个` }
    const stores = new Map(), verified = new Set()
    const importMedia = async ({ sourceHome, media }) => {
      if (!media.length) return
      const { Context } = await import('@deepseek-ai/cordis')
      const { LocalAttachmentStore, commitPreparedImageFile } = await import('@deepseek-ai/dsh-attachment-local')
      for (const dshHome of [sourceHome, home]) {
        if (!stores.has(dshHome)) stores.set(dshHome, new LocalAttachmentStore(new Context(), { dshHome }))
      }
      const src = stores.get(sourceHome), dst = stores.get(home)
      await noLinks(join(dst.root, 'tmp'))
      for (const { type, attachment: ref } of media) {
        const key = JSON.stringify([type, ref])
        if (verified.has(key)) continue
        const path = store => type === 'image' ? store.imageHostPath(ref) : store.fileHostPath(ref)
        const target = path(dst)
        await noLinks(target)
        if (await exists(target)) {
          if (type === 'image') await dst.readImage(ref)
          else for await (const _ of dst.readFileStream(ref)) { /* DSH verifies the digest at EOF. */ }
        } else {
          await noLinks(path(src))
          if (type === 'image') {
            // Re-encoding an already normalized image can change its ID.
            await commitPreparedImageFile(dst.root, await src.readImage(ref))
          } else {
            const hash = ref.attachmentId.slice('sha256:'.length)
            await noLinks(join(dst.root, 'file-objects', hash.slice(0, 2), hash))
            await dst.saveFileStream({ name: ref.name, data: src.readFileStream(ref) })
          }
          progress()
        }
        verified.add(key)
      }
    }
    const directory = async (original, mappings) => {
      let path = typeof original === 'string' && original ? original : join(root, 'restored-workspace')
      if (isAbsolute(path)) {
        await noLinks(path)
        path = await realpath(path).catch(error => { if (error.code === 'ENOENT') return path; throw error })
      }
      const internal = inside(root, resolve(path)) && !homes.some(h => inside(h, resolve(path)))
      const missing = !isAbsolute(path) || !(await exists(path))?.isDirectory()
      let dest = path
      if (internal || missing) {
        dest = internal ? join(home, 'imported-workspaces', digest(root).slice(0, 16), digest(path).slice(0, 12), basename(path))
          : join(home, 'imported-workspaces', digest(path).slice(0, 16))
        await noLinks(dest)
        if (!workspaceCopies.has(path)) {
          const copies = []
          if (missing) job.warnings.push(`原工作区不在此机器上：${path}。会话已导入，项目文件需另外复制。`)
          else await copyTree(path, dest, { mappings: copies, warnings: job.warnings, progress })
          await mkdir(dest, { recursive: true })
          workspaceCopies.set(path, copies)
        }
        mappings.push(...workspaceCopies.get(path), [path, dest])
      }
      if (typeof original === 'string' && original && original !== path) mappings.push([original, dest])
      return dest
    }
    const { registry } = this
    const projectFor = async (project, staged, mappings) => {
      const resources = []
      for (const resource of project.resources) resources.push({ kind: 'dir', path: await directory(resource.path, mappings) })
      const mapped = ledger[project.key] && registry.get(ledger[project.key])
      if (mapped) return mapped
      const sameId = registry.get(project.id)
      if (sameId && JSON.stringify(registry.environments.get(sameId.defaultEnvironmentId)?.resources) === JSON.stringify(resources)) {
        ledger[project.key] = sameId.id
        return sameId
      }
      // create(main) reuses the first match. Each staged session has its
      // own directory, so we can create an independent workspace before
      // assigning its real, possibly shared, ordered resources.
      const workspace = await registry.create(staged, project.title)
      try { await registry.environments.setResources(workspace.defaultEnvironmentId, resources) }
      catch (error) { await registry.delete(workspace.id); throw error }
      ledger[project.key] = workspace.id
      return workspace
    }
    const pins = []
    const register = async ({ header, owner, workspaces, skip, sourceHome, key }, id, cwd) => {
      // A receipt alone cannot distinguish an interrupted import from a later
      // detach. Persist outstanding work with the log receipt, never infer it.
      const indexed = workspaces && registry?.environments
      const projectId = indexed && owner ? ledger[owner.key] ?? owner.id : undefined
      const pending = 'pending/' + digest(JSON.stringify([owner?.key ?? sourceHome, key, id, projectId]))
      if (!skip) {
        if (registry) ledger[pending] = 'register'
        await saveLedger(ledgerPath, ledger)
      }
      const stage = ledger[pending]
      if (!registry || (stage !== 'register' && stage !== 'pin')) return
      try {
        const project = projectId && registry.get(projectId)
        const attached = skip && (registry.resolveBySession ? registry.resolveBySession(id) : registry.list().some(p => p.sessionIds.includes(id)))
        if ((projectId && !project) || (stage === 'pin' && !attached)) {
          delete ledger[pending]
          return
        }
        if (!attached) {
          // Archive before exposing membership to history search.
          if (workspaces?.archived.has(header.id)) await registry.archiveSession(id)
          if (project) await project.attachSession(id)
          else if (!indexed && cwd) await (await registry.create(cwd)).attachSession(id)
        }
        const order = workspaces?.pins.get(header.id)
        if (order !== undefined) {
          ledger[pending] = 'pin'
          pins.push({ id, pending, order })
        } else delete ledger[pending]
      } catch (error) { job.warnings.push(`会话 ${id} 已保存，工作区登记未完成：${error.message}`) }
    }
    try {
      for await (const { row, ids } of this.planImports(records, ledger)) {
        const { staged, header, sourceHome, workspaces, owner } = row
        const id = ids.get(header.id)
        let write
        try {
          job.message = `正在合并会话 ${job.completed + 1} / ${job.total}`
          if (row.error) throw row.error
          // Older imports can have a valid session receipt but no readable media.
          await importMedia(row)
          const mappings = [], sourceKey = digest(sourceHome).slice(0, 16)
          const source = join(sourceHome, 'attachments'), attachments = join(home, 'attachments', 'imports', sourceKey)
          if (!workspaceCopies.has(sourceHome) && (!row.skip || row.legacyPaths)) {
            await noLinks(attachments)
            const exclude = join(source, 'v1')
            const options = { mappings, warnings: job.warnings, progress, exclude }
            if (row.skip) {
              // The original selection may have used another spelling of the source path.
              const saved = await this.persistence.open(id, 'read')
              try { options.repair = JSON.stringify((await saved.read()).events).replaceAll('\\\\', '/') }
              finally { await saved.close() }
            }
            await copyTree(source, attachments, options)
            mappings.push([exclude, join(home, 'attachments', 'v1')], [source, attachments])
            // Historical logs can use the selected spelling (e.g. a Windows short path).
            if (resolve(job.source) !== root) mappings.push(...mappings.map(([from, to]) => [resolve(job.source, relative(root, from)), to]))
            if (!row.skip) workspaceCopies.set(sourceHome, mappings.slice())
          } else if (!row.skip) mappings.push(...workspaceCopies.get(sourceHome))
          if (row.skip) {
            ledger[row.key] = id; job.skipped++
            await register(row, id, row.cwd)
            continue
          }
          const parent = header.parentSession
          if (parent && !ids.has(parent) && (this.registered(parent) || await this.persistence.stat(parent))) {
            throw Error('来源父会话缺失且标识与当前会话冲突，请补齐父会话后重试。')
          }
          const read = await this.readStaged(row), { events } = read
          const cwd = await directory(header.cwd, mappings)
          // A recorded environment takes precedence over session membership.
          // Rewrite only its typed reference, never matching text in messages.
          const bindings = new Map()
          const bind = async project => {
            if (!bindings.has(project)) bindings.set(project, await projectFor(project, staged, mappings))
            return bindings.get(project)
          }
          const rebound = events.slice()
          for (const [i, event] of events.entries()) {
            if (localChild(event, read.inheritedEventCount) && ids.has(event.data.childId)) {
              rebound[i] = { ...event, data: { ...event.data, childId: ids.get(event.data.childId) } }
            }
            if (!workspaces || !registry.environments || event.type !== 'environment/change') continue
            const project = workspaces.environments.get(event.data.id)
            if (project) rebound[i] = { ...event, data: { ...event.data, id: (await bind(project)).defaultEnvironmentId } }
            else if (registry.environments.get(event.data.id)) throw Error('来源环境缺失且标识与当前环境冲突，请先在原客户端核对。')
          }
          if (owner && registry.environments) await bind(owner)
          const mapped = remap(rebound, mappings.sort((a, b) => b[0].length - a[0].length))
          const target = { ...read.header, id, cwd }
          if (ids.has(parent)) target.parentSession = ids.get(parent)
          write = await this.persistence.create(target, { inheritedEventCount: read.inheritedEventCount })
          await write.append(mapped); await write.flush(); await write.close(); write = null
          ledger[row.key] = id; job.imported++
          await register(row, id, cwd)
        } catch (error) { job.warnings.push(`会话 ${header.id} 未导入：${error.message}`) }
        finally { await write?.close(); job.completed++ }
      }
      for (const { id, pending } of pins.sort((a, b) => b.order - a.order)) {
        try { await registry.pinSession(id); delete ledger[pending] }
        catch (error) { job.warnings.push(`会话 ${id} 未能置顶：${error.message}`) }
      }
      const failed = job.total - job.imported - job.skipped
      job.failed = failed
      await saveLedger(ledgerPath, ledger)
      job.state = failed === job.total && failed > 0 ? 'error' : 'complete'; job.message = `${failed || job.excluded ? '导入结束（有未导入项）' : '导入完成'}：新增 ${job.imported} 个会话，跳过 ${job.skipped} 个重复会话，保留 ${job.conflicts} 个冲突副本。${job.excluded} 项检查未通过，${failed} 个会话合并失败。`
      job.report = join(reportRoot, `${job.id}.json`)
      await writeFile(job.report, JSON.stringify({ ...job, source: root }, null, 2), 'utf8')
    } finally {
      for (const store of stores.values()) await store.ctx.fiber.dispose()
      await this.cleanup()
    }
  }
}
