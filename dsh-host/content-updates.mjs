import { readFile, writeFile, mkdir, rename, readdir, lstat, rm } from 'node:fs/promises'
import { join, dirname, relative, isAbsolute, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { loadUserConfig } from './user-config.mjs'
import { contentFeed, verifiedManifest, validateBundle, incompatible, fetchContent, digest, CONTENT_LIMIT } from './content-update-protocol.mjs'
import { ConfigurationFile } from './configuration-file.mjs'
import { configurationDocumentationOptions } from './configuration-documentation.mjs'
import { redactDiagnostic } from './diagnostics.mjs'

function checkCalendarRevisions(previous, incoming) {
  const oldYears = previous.academicCalendars, newYears = incoming.academicCalendars
  if (!oldYears && !newYears) return
  if (!newYears) throw Error('配置快照遗漏了已发布的校历')
  if (previous.components.configuration === incoming.components.configuration && !isDeepStrictEqual(oldYears, newYears)) {
    throw Error('修改校历后须增加配置修订号')
  }
  for (const dataset of newYears) {
    const prior = oldYears?.find(year => year.academicYear === dataset.academicYear)
    if (prior && (dataset.revision < prior.revision || dataset.revision === prior.revision && !isDeepStrictEqual(dataset, prior))) {
      throw Error('校历数据变更须增加该学年的修订号')
    }
  }
}

async function readJSON(path, fallback) { try { return JSON.parse(await readFile(path,'utf8')) } catch(error) { if(error.code==='ENOENT')return fallback;throw error } }
async function atomic(path,value) {
  await mkdir(dirname(path),{recursive:true})
  const temporary=path+'.'+randomUUID()+'.tmp'
  await writeFile(temporary,JSON.stringify(value,null,2)+'\n',{flag:'wx'})
  try { await rename(temporary,path) } finally { await rm(temporary,{force:true}) }
}
async function safeDirectory(path) { await mkdir(path,{recursive:true});if((await lstat(path)).isSymbolicLink())throw Error('内容缓存目录不能是符号链接') }
const reference = value => typeof value==='string' && /^[1-9]\d*-[a-f0-9]{64}$/.test(value)
const fileErrors = new Set(['EACCES','EPERM','EBUSY','EROFS','ENOSPC','EDQUOT','EIO','EMFILE','ENFILE','EDUWORK_CONTENT_IO'])
export function isContentFileError(error) {
  for(let depth=0;error&&depth<8;depth++,error=error.cause)if(fileErrors.has(error.code))return true
  return false
}
function contentFileError(error) {
  if(error.code==='EDUWORK_CONTENT_IO')return error
  return Object.assign(new Error(`无法读写配置或更新文件。请检查目录写入权限、文件占用和磁盘空间，恢复后重试。\n${error.message}`,{cause:error}),{code:'EDUWORK_CONTENT_IO'})
}

/** Name the network failure: "fetch failed" alone tells a user nothing. */
export function networkErrorMessage(error) {
  const code=error?.name==='TimeoutError'?'TIMEOUT':String(error?.cause?.code??'')
  if(error?.message!=='fetch failed'&&error?.name!=='TimeoutError')return error?.message??String(error)
  const reason=/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|TLS|SSL/i.test(code)?'配置服务的 HTTPS 证书校验失败，可能是网络代理或安全软件替换了证书'
    :['ENOTFOUND','EAI_AGAIN'].includes(code)?'无法解析配置服务地址（DNS），请检查网络或 DNS 设置'
    :['TIMEOUT','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT'].includes(code)?'连接配置服务超时，请检查网络或代理设置'
    :['ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','UND_ERR_SOCKET'].includes(code)?'与配置服务的连接被拒绝或中断，可能被防火墙、安全软件或代理拦截'
    :'暂时无法连接配置服务，请检查网络后重试'
  return reason+(code?`（${code}）`:'')
}
export function contentCapabilities(identity) {
  const plugins=Object.keys(identity.localPlugins??{}),packages=Object.keys(identity.managedPackages??{})
  return [...plugins.map(name=>'plugin:'+name),...packages.map(name=>'package:'+name)]
}

function offlineContent(bytes) {
  if(bytes.length>24*1024*1024)throw Error('离线内容包过大')
  const value=JSON.parse(bytes.toString('utf8'))
  if(value?.schemaVersion!==1||typeof value.bundle!=='string'||Object.keys(value).some(k=>!['schemaVersion','manifest','bundle'].includes(k)))throw Error('离线内容包格式无效')
  const bundle=Buffer.from(value.bundle,'base64')
  if(bundle.toString('base64')!==value.bundle)throw Error('离线内容包编码无效')
  return {manifest:value.manifest,bundle}
}

function requestSignal(controller,timeout,signal) {
  return AbortSignal.any([controller.signal,AbortSignal.timeout(timeout),...(signal?[signal]:[])])
}

/** Signed, opt-in publisher content. No installation hooks, npm or binary changes. */
export class ContentUpdates {
  constructor({root,product,configPath,version,distribution,identity,policy='stable',fetchImpl=fetch,dataRoot=join(root,'data'),skillsManifestPath=join(root,'RELEASE-MANIFEST.json'),configurationDefaults={}}) {
    Object.assign(this,{root,product,configPath,version,distribution,identity,policy,fetchImpl,dataRoot,skillsManifestPath,configurationDefaults})
    this.environment={version,dshVersion:identity.dshVersion,capabilities:contentCapabilities(identity)}
    this.state={schemaVersion:1,active:{},pending:null,trial:null,rejected:[],highest:0}
    this.view={enabled:false,state:'disabled',policy,configurationRevision:0,skillsRevision:0,downloadedBytes:0,totalBytes:0,message:'未配置内容更新源'}
  }
  async init({publisher}={}) {
    if(!['stable','development'].includes(this.policy))throw Error('内容更新渠道无效')
    this.configurationFile=await new ConfigurationFile(this.configPath,this.dataRoot,await configurationDocumentationOptions(this.product,{defaults:this.configurationDefaults})).open()
    const source=publisher?.source ?? loadUserConfig(this.configPath).contentUpdates
    if(!source?.skillsBaseURL)return this.initSource(source)
    await this.initSource(contentFeed(source,'configuration'))
    const skills=new ContentUpdates(this)
    skills.environment=this.environment
    const manager=new IndependentContentUpdates(this,skills,source)
    try { await skills.initSource(contentFeed(source,'skills')) }
    catch(error) { manager.skillsUnavailable(error) }
    return manager
  }
  async initSource(source) {
    this.source=source
    if(!this.source||!this.source.configuration&&!this.source.skills)return this
    const identity=[this.distribution,source.publisher,source.baseURL,source.publicKey]
    // Preserve installed configuration state, but never use an older
    // single-feed journal as a standalone Skills journal.
    if(source.component==='skills')identity.push('skills')
    const scope=this.scope=digest(JSON.stringify(identity))
    // Installed revisions survive channel changes; changing feeds never downgrades.
    this.store=join(this.dataRoot,'content-updates',scope)
    await safeDirectory(this.store)
    this.statePath=join(this.store,'state.json')
    try {
      const saved=await readJSON(this.statePath)
      if(saved!==undefined) {
        if(!saved||saved.schemaVersion!==1||!Number.isSafeInteger(saved.highest)||saved.highest<0||!Array.isArray(saved.rejected)||!saved.active||Object.keys(saved.active).some(k=>!['configuration','skills'].includes(k))||Object.values(saved.active).some(v=>!reference(v))||saved.pending&&!reference(saved.pending)||saved.trial&&!reference(saved.trial)||saved.retryable&&!reference(saved.retryable)||saved.trialPhase&&!['applying','starting'].includes(saved.trialPhase))throw Error('内容更新状态文件无效')
        this.state=saved
      }
    } catch(error) {
      // A temporarily unreadable journal must not erase its revision floor.
      if(isContentFileError(error))throw contentFileError(error)
      if(source.component==='skills')throw Error('技能更新状态文件无效',{cause:error})
      this.view.message=error.message;this.state={schemaVersion:1,active:{},pending:null,trial:null,rejected:[],highest:0}
    }
    // Only a trial that reached Host startup is a failed health check. An
    // interrupted file transaction can be retried after the environment recovers.
    // Old journals lack a phase; retain their rejection until an explicit retry.
    if(this.state.trial) {
      if(this.state.trialPhase==='applying')await this.postponePending()
      else await this.rejectTrial('上次内容更新未完成启动，已恢复之前的内容')
    }
    this.view={...this.view,enabled:true,configuration:this.source.configuration,skills:this.source.skills,configurationRevision:this.source.bundled.configuration??0,skillsRevision:this.source.bundled.skills??0,state:'current',message:this.view.message==='未配置内容更新源'?'':this.view.message}
    return this
  }
  snapshot() {
    const result={...this.view}
    if(this.source?.component==='skills'&&result.message)result.message=result.message.replaceAll('配置服务','技能更新服务')
    return result
  }
  async save() { await atomic(this.statePath,this.state) }
  async cachedManifest(key,{floor=false}={}) {
    if(!reference(key))throw Error('内容缓存标识无效')
    const directory=join(this.store,key)
    if((await lstat(directory)).isSymbolicLink())throw Error('内容缓存不能是符号链接')
    const envelope=await readJSON(join(directory,'manifest.json'))
    // An active or deferred pre-split configuration can have a joint
    // snapshot. Read the latter only to enforce its signed revision floor.
    // Offers, offline imports and pending snapshots still require one component.
    const previous=this.source.component==='configuration'&&(floor||key===this.state.active.configuration)
    const manifest=verifiedManifest(envelope,previous?{...this.source,component:undefined}:this.source)
    if(key!==`${manifest.revision}-${manifest.bundle.sha256}`)throw Error('内容缓存身份不一致')
    return manifest
  }
  // Revision floors only need the signed manifest. An older revision may target
  // a runtime this client no longer has; that must not block its replacement.
  async cachedRevision(key,name){return (await this.cachedManifest(key)).components[name]}
  async cached(key) {
    const manifest=await this.cachedManifest(key),directory=join(this.store,key)
    const reason=incompatible(manifest.requires,this.environment);if(reason)throw Error(reason)
    const bundlePath=join(directory,'bundle.json'),info=await lstat(bundlePath)
    if(!info.isFile()||info.isSymbolicLink()||info.size>CONTENT_LIMIT)throw Error('内容缓存文件无效')
    const bytes=await readFile(bundlePath)
    if(bytes.length>CONTENT_LIMIT)throw Error('内容缓存过大')
    return {directory,manifest,bundle:validateBundle(bytes,manifest,this.environment)}
  }
  async unchangedBundledSkills() {
    const manifest=await readJSON(this.skillsManifestPath,null)
    if(!manifest?.files)throw Error('缺少内置 Skills 校验清单，不能启用在线 Skills')
    const skillsPath=relative(this.root,join(this.product,'skills'))
    if(isAbsolute(skillsPath)||skillsPath==='..'||skillsPath.startsWith('..'+sep))throw Error('内置 Skills 必须位于应用目录内')
    const prefix=skillsPath.split(sep).join('/')+'/',expected=new Map(manifest.files.filter(f=>f.path.startsWith(prefix)).map(f=>[f.path.slice(prefix.length),f.sha256]))
    if(!expected.size)throw Error('内置 Skills 校验清单为空')
    const walk=async(folder,relative='')=>{
      for(const entry of await readdir(folder,{withFileTypes:true})) {
        const name=relative+entry.name,path=join(folder,entry.name)
        if(entry.isSymbolicLink())throw Error('内置 Skills 存在本地修改，请先保存为个人 Skill')
        if(entry.isDirectory())await walk(path,name+'/')
        else if(!entry.isFile()||expected.get(name)!==digest(await readFile(path)))throw Error('内置 Skills 存在本地修改，请先保存为个人 Skill')
        else expected.delete(name)
      }
    }
    await walk(join(this.product,'skills'))
    if(expected.size)throw Error('内置 Skills 存在本地修改，请先保存为个人 Skill')
  }
  async materialize(key, includeConfiguration, includeSkills) {
    const {directory,manifest,bundle}=await this.cached(key)
    const result={}
    if(includeConfiguration&&bundle.configuration) {
      // Validate the signed defaults, then write through the single-file
      // transaction only after all selected components have been verified.
      loadUserConfig(this.configPath,{overlay:bundle.configuration})
      result.configurationDefaults=bundle.configuration;result.configurationRevision=manifest.components.configuration
      if (manifest.academicCalendars) {
        result.academicCalendarsFile = join(directory, 'academic-calendars.json')
        await atomic(result.academicCalendarsFile, manifest.academicCalendars)
      }
    }
    if(includeSkills&&bundle.skills) {
      await this.unchangedBundledSkills()
      const skillRoot=join(directory,'skills')
      // Recreate from authenticated bytes so a modified cache is never trusted.
      if(await lstat(skillRoot).catch(()=>null)) {
        if((await lstat(skillRoot)).isSymbolicLink())throw Error('Skills 缓存不能是符号链接')
        await rm(skillRoot,{recursive:true,force:true})
      }
      await mkdir(skillRoot)
      for(const file of bundle.skills.files) {
        const target=join(skillRoot,...file.path.split('/'))
        await mkdir(dirname(target),{recursive:true});await writeFile(target,Buffer.from(file.data,'base64'),{flag:'wx'})
      }
      result.skillRoot=skillRoot;result.skillsRevision=manifest.components.skills
    }
    return result
  }
  async receiptedManifest(key) {
    const {manifest}=await this.cached(key)
    const receipt=this.state.calendarReceipt
    const calendarDigest=manifest.academicCalendars?digest(Buffer.from(JSON.stringify(manifest.academicCalendars))):null
    if(manifest.revision!==this.state.highest||receipt?.key!==key||receipt.digest!==calendarDigest)return null
    return manifest
  }
  // Older desktops checked safeStorage inside both content trials. The shell
  // now checks it first. Re-enter the normal trial once, never commit here.
  async recoverCredentialTrial() {
    const {rejection,rejected,retryable,active}=this.state
    if(rejection?.reason!=='System credential encryption is unavailable'||'latestReason' in rejection||retryable)return
    const {key}=rejection
    if(!reference(key)||!rejected.includes(key)||this.state.calendarReceipt?.key!==key)return
    try {
      const manifest=await this.receiptedManifest(key)
      if(manifest?.channel!==this.policy)return
      for(const [name,revision] of Object.entries(manifest.components)) {
        if(revision<(this.source.bundled[name]??0))return
        if(active[name]&&revision<await this.cachedRevision(active[name],name))return
      }
      const defaults=this.configurationFile?.state.defaults
      if(defaults?.scope===this.scope&&manifest.components.configuration<defaults.revision)return
    } catch(error) {
      if(isContentFileError(error))throw contentFileError(error)
      return
    }
    this.state.pending=key
    this.state.rejected=rejected.filter(value=>value!==key)
  }
  // Older journals dropped the disabled component from active. Only infer
  // a missing component when the signed snapshot agrees with the active one.
  async deferredTrial(incoming) {
    if(this.source.component)return null
    const {active,deferred,calendarReceipt:receipt,rejected,retryable}=this.state
    const key=receipt?.key
    if(!reference(key)||retryable||rejected.includes(key)||deferred===null)return null
    const components=['configuration','skills']
    const name=deferred===undefined
      ? components.find(n=>!active[n])
      : deferred.key===key?deferred.name:null
    if(!components.includes(name)||!this.source[name]||active[name]===key)return null
    const other=name==='skills'?'configuration':'skills'
    if(deferred===undefined&&!active[other])return null
    try {
      const manifest=await this.receiptedManifest(key)
      if(!manifest)return null
      // Never activate another channel's cached offer offline. Online, both
      // channels may independently sign the same snapshot.
      if(incoming ? !isDeepStrictEqual(incoming,{...manifest,channel:this.policy}) : manifest.channel!==this.policy)return null
      // A cancelled pending download can also leave a receipt. A legacy
      // recovery must never advance the other component from such a receipt.
      if(deferred===undefined && manifest.components[other]!==await this.cachedRevision(active[other],other))return null
      const revision=manifest.components[name]
      if(revision<=(this.source.bundled[name]??0))return null
      if(active[name]&&revision<=await this.cachedRevision(active[name],name))return null
      const defaults=this.configurationFile.state.defaults
      if(name==='configuration'&&defaults?.scope===this.scope&&revision<defaults.revision)return null
      return key
    } catch(error) {
      if(isContentFileError(error))throw contentFileError(error)
      return null
    }
  }
  async prepare() {
    if(!this.source||!this.view.enabled)return {}
    // A successful local fallback is not a successful update check.
    const previousCheck = ['error','requires_software','available'].includes(this.view.state)?this.view.state:'current'
    if(this.view.state==='ready'&&this.state.pending)this.view.message=''
    const selected={...this.state.active}
    for(const name of Object.keys(selected))if(!this.source[name])delete selected[name]
    // A newer whole-application package supersedes older cached components.
    for(const key of new Set(Object.values(selected))) {
      try {
        const {manifest}=await this.cached(key)
        for(const name of Object.keys(selected))if(selected[name]===key&&manifest.components[name]<=(this.source.bundled[name]??0))delete selected[name]
      } catch(error) {
        if(isContentFileError(error))throw contentFileError(error)
        for(const name of Object.keys(selected))if(selected[name]===key)delete selected[name]
        if(!this.state.pending&&previousCheck==='current')this.view.message='缓存内容不可用，已恢复软件内置内容'
      }
    }
    if(!this.state.pending)await this.recoverCredentialTrial()
    if(!this.state.pending)this.state.pending=await this.deferredTrial()
    if(this.state.pending) {
      try {
        const pending=await this.cached(this.state.pending)
        if(this.policy==='stable'&&pending.manifest.channel!=='stable') {
          // Keep the cached bytes and revision floor; this is a channel change,
          // not a failed health check and not permission to roll content back.
          this.state.pending=null;this.state.trial=null;this.state.trialPhase=null
          // Keep a previous trial's floor but never infer a cancelled legacy offer.
          this.state.deferred??=null
          await this.save()
          return this.prepare()
        }
        if(Object.entries(pending.manifest.components).some(([name,revision])=>revision<(this.source.bundled[name]??0)))throw Error('软件内置内容已更新，已取消旧的待生效内容')
        this.deferred=null
        for(const name of Object.keys(pending.manifest.components)) {
          if(!this.source[name]) {
            this.deferred={name,key:this.state.pending}
            continue
          }
          const activeRevision=selected[name]?await this.cachedRevision(selected[name],name):this.source.bundled[name]??0
          if(pending.manifest.components[name]>activeRevision)selected[name]=this.state.pending
        }
        this.state.trial=this.state.pending;this.state.trialPhase='applying';await this.save()
      } catch(error) {
        if(isContentFileError(error)) {await this.postponePending();throw contentFileError(error)}
        await this.rejectPending(error.message);return this.prepare()
      }
    }
    try {
      let result={}
      for(const key of new Set(Object.values(selected)))result={...result,...await this.materialize(key,selected.configuration===key,selected.skills===key)}
      if(result.configurationDefaults) {
        const conflicts=await this.configurationFile.apply({scope:this.scope,key:selected.configuration,patch:result.configurationDefaults,
          revision:result.configurationRevision,
          legacy:!this.configurationFile.state.defaults&&selected.configuration===this.state.active.configuration})
        this.view.configurationConflicts=conflicts
        if(conflicts.length)this.view.message=`已保留 ${conflicts.length} 项本地配置修改：${conflicts.join('、')}`
        delete result.configurationDefaults
      }
      const local=this.configurationFile?.state.defaults
      if(!result.configurationRevision&&this.source.configuration&&local?.scope===this.scope&&local.revision>(this.source.bundled.configuration??0))result.configurationRevision=local.revision
      if(this.state.trial) {this.state.trialPhase='starting';await this.save()}
      this.selected=selected
      Object.assign(this.view,{configurationRevision:result.configurationRevision??this.source.bundled.configuration??0,skillsRevision:result.skillsRevision??this.source.bundled.skills??0,state:this.state.trial?'current':previousCheck})
      return result
    } catch(error) {
      if(isContentFileError(error)) {
        if(this.state.trial)await this.postponePending()
        throw contentFileError(error)
      }
      if(this.state.trial) {await this.rejectTrial(error.message);return this.prepare()}
      // Cached content can outlive its client compatibility range.
      this.view={...this.view,state:'error',message:'已使用内置内容：'+error.message};return {}
    }
  }
  async ready() {
    if(this.state.trial) {
      const active={...this.selected}
      const disabled=['configuration','skills'].find(name=>!this.source[name])
      // Retain the last active revision floor, without loading a disabled component.
      if(disabled&&this.state.active[disabled])active[disabled]=this.state.active[disabled]
      const committed={...this.state,active,deferred:this.deferred,trial:null,trialPhase:null,pending:null,retryable:null}
      await atomic(this.statePath,committed)
      this.state=committed;this.view.state='current'
    }
    if(!this.configurationFile)return
    await this.configurationFile.commit()
    try { await this.configurationFile.cleanupLegacy() }
    catch { this.view.message='配置已生效；部分旧配置暂未清理，下次启动重试' }
  }
  async rejectPending(reason,cause=reason) {
    await this.configurationFile?.rollback()
    if(this.state.pending) {
      this.state.rejected=[...new Set([...this.state.rejected,this.state.pending])].slice(-100)
      // Preserve the first diagnostic, but surface the latest attempt. Its
      // presence also distinguishes a real rejection from a legacy one.
      const key=this.state.pending,latestReason=redactDiagnostic(String(cause??'')).slice(0,2000)
      const first=this.state.rejection
      this.state.rejection={key,reason:first?.key===key?first.reason:latestReason,latestReason}
    }
    this.state.pending=null;this.state.trial=null;this.state.trialPhase=null;this.state.retryable=null;await this.save()
    this.view={...this.view,state:'error',message:reason}
  }
  async rejectTrial(reason,cause) {await this.rejectPending(reason,cause)}
  rejectedError(key) {
    const failure=this.state.rejection
    const reason=failure?.key===key&&(failure.latestReason??failure.reason)
    const label=failure?.latestReason===undefined?'首次失败原因':'最近失败原因'
    return Error('此内容版本未通过启动检查，可在修正本机问题后手动重试，或等待发行方提供修正版本'+(reason?`。${label}：${reason}`:''))
  }
  async postponePending() {
    // Persist the classification before rollback: even if rollback cannot write,
    // a later launch must not reclassify the same I/O failure as bad content.
    this.state.retryable=this.state.pending??this.state.trial
    this.state.trialPhase='applying';await this.save()
    await this.configurationFile?.rollback()
    this.state.pending=null;this.state.trial=null;this.state.trialPhase=null;await this.save()
  }
  async rollback(error) {
    if(!this.state.trial)return false
    if(isContentFileError(error)) {await this.postponePending();return false}
    await this.rejectTrial('新版内容未通过启动检查，已回退',error?.message);return true
  }
  async canRepair(key,manifest,{repair=false,retryFailed=false}={}) {
    // Enforce the highest accepted revision. Explicit user recovery may
    // retry its exact rejected identity (including legacy journals), never a
    // different bundle at the same revision or an older revision.
    if(manifest.revision!==this.state.highest)return false
    if(this.state.rejected.includes(key))return retryFailed
    if(this.state.retryable===key)return true
    if((repair||retryFailed)&&this.source.configuration&&this.state.active.configuration===key&&!this.selected?.configuration)return true
    if((repair||retryFailed)&&this.source.component==='skills'&&this.state.active.skills===key&&!this.selected?.skills)return true
    return this.state.calendarReceipt?.key===key && await this.deferredTrial(manifest)===key
  }
  async check({repair=false,retryFailed=false,signal,onUnavailable}={}) {
    if(!this.view.enabled||this.busy||this.state.pending)return this.snapshot()
    this.busy=true;this.abort=new AbortController();this.view={...this.view,state:'checking',message:''}
    try {
      const bytes=await fetchContent(`${this.source.baseURL}/${this.policy}/latest.json`,100000,{fetchImpl:this.fetchImpl,signal:requestSignal(this.abort,20000,signal),onUnavailable})
      const envelope=JSON.parse(bytes.toString('utf8')),manifest=verifiedManifest(envelope,this.source,this.policy)
      const key=`${manifest.revision}-${manifest.bundle.sha256}`
      const restore=await this.canRepair(key,manifest,{repair,retryFailed})
      if(this.state.rejected.includes(key)&&!restore)throw this.rejectedError(key)
      const current=!restore&&(manifest.revision<=this.state.highest||Object.entries(manifest.components).every(([name,revision])=>!this.source[name]||revision<=this.view[name+'Revision']))
      const reason=incompatible(manifest.requires,this.environment)
      this.offer=current?null:{key,envelope,manifest,retryFailed}
      const conflicts=this.view.configurationConflicts??[]
      this.view={...this.view,state:current?'current':reason?'requires_software':'available',latestRevision:manifest.revision,totalBytes:manifest.bundle.bytes,downloadedBytes:0,message:reason??(conflicts.length?`已保留 ${conflicts.length} 项本地配置修改：${conflicts.join('、')}`:'')}
    } catch(error) {this.view={...this.view,state:'error',message:networkErrorMessage(error)}}
    finally {this.busy=false}
    return this.snapshot()
  }
  async download({signal,onUnavailable}={}) {
    if(this.busy||this.view.state!=='available'||!this.offer)return this.snapshot()
    this.busy=true;this.abort=new AbortController();this.view={...this.view,state:'downloading',message:'',downloadedBytes:0}
    const {envelope,manifest,retryFailed}=this.offer
    try {
      const bytes=await fetchContent(manifest.bundle.url,manifest.bundle.bytes,{fetchImpl:this.fetchImpl,signal:requestSignal(this.abort,60000,signal),onUnavailable,onProgress:n=>{this.view.downloadedBytes=n}})
      await this.installContent(envelope,bytes,{retryFailed})
    } catch(error) {this.view={...this.view,state:'error',message:networkErrorMessage(error)}}
    finally {this.busy=false}
    return this.snapshot()
  }
  async importOffline(bytes,options) {
    return this.installOffline(offlineContent(bytes),options)
  }
  async installOffline({manifest,bundle},{retryFailed=false}={}) {
    if(!this.view.enabled||this.busy||this.state.pending)throw Error('请先完成当前内容更新')
    this.busy=true
    try { await this.installContent(manifest,bundle,{retryFailed});return this.snapshot() }
    finally { this.busy=false }
  }
  async installContent(envelope,bytes,{retryFailed=false}={}) {
    const manifest=verifiedManifest(envelope,this.source,this.policy),key=`${manifest.revision}-${manifest.bundle.sha256}`
    const repair=await this.canRepair(key,manifest,{repair:true,retryFailed})
    const calendarDigest = manifest.academicCalendars ? digest(Buffer.from(JSON.stringify(manifest.academicCalendars))) : null
    if (repair && this.state.calendarReceipt?.key === key && this.state.calendarReceipt.digest !== calendarDigest) throw Error('已接收修订的校历内容不能替换')
    if(this.state.rejected.includes(key)&&!repair)throw this.rejectedError(key)
    if(manifest.revision<=this.state.highest&&!repair)throw Error('内容修订号必须高于已接收的版本')
    const reason=incompatible(manifest.requires,this.environment);if(reason)throw Error(reason)
    const temporary=join(this.store,'.stage-'+randomUUID())
    try {
      const bundle=validateBundle(bytes,manifest,this.environment)
      if(bundle.skills && this.source.skills)await this.unchangedBundledSkills()
      for(const [name,revision] of Object.entries(manifest.components)) {
        if(revision<this.view[name+'Revision'])throw Error('内容组件修订号不能倒退')
        // A disabled component can have a newer signed revision waiting
        // than its last active revision. Neither floor may be lowered.
        const floors=new Set([this.state.active[name]])
        if(this.state.deferred?.name===name)floors.add(this.state.deferred.key)
        for(const prior of floors) {
          if(!reference(prior)||(repair&&prior===key))continue
          const previous = await this.cachedManifest(prior,{floor:true})
          if (name === 'configuration') checkCalendarRevisions(previous, manifest)
          if (previous.components[name] > revision) throw Error('内容组件修订号不能倒退')
        }
      }
      await mkdir(temporary)
      await writeFile(join(temporary,'bundle.json'),bytes,{flag:'wx'})
      await writeFile(join(temporary,'manifest.json'),JSON.stringify(envelope),{flag:'wx'})
      if(bundle.configuration)loadUserConfig(this.configPath,{overlay:bundle.configuration})
      const target=join(this.store,key)
      if(await lstat(target).catch(()=>null)) {
        if(repair&&Object.values(this.selected??{}).includes(key)) {
          // Retrying one component must not remove the running Host's
          // materialized Skills or calendars from the shared directory.
          const current=await this.cached(key)
          if(!isDeepStrictEqual(manifest,{...current.manifest,channel:this.policy}))throw Error('已接收修订的清单不能替换')
          if(current.manifest.channel!==manifest.channel)await atomic(join(target,'manifest.json'),envelope)
        } else if(repair) {
          if((await lstat(target)).isSymbolicLink())throw Error('内容缓存不能是符号链接')
          const damaged=join(this.store,'.damaged-'+randomUUID())
          await rename(target,damaged)
          try { await rename(temporary,target) }
          catch(error) { await rename(damaged,target);throw error }
          await rm(damaged,{recursive:true,force:true})
        } else await this.cached(key)
      }
      else await rename(temporary,target)
      this.state.pending=key;this.state.highest=manifest.revision;this.state.retryable=null
      this.state.calendarReceipt = { key, digest: calendarDigest }
      this.state.rejected=this.state.rejected.filter(value=>value!==key);await this.save()
      this.view={...this.view,state:'ready',message:'已下载并校验，下次启动生效'}
    } finally {await rm(temporary,{recursive:true,force:true})}
  }
  async close() {this.abort?.abort()}
  async selectPolicy(policy) {
    if(!['stable','development'].includes(policy))throw Error('内容更新渠道无效')
    if(this.busy||this.state.pending)throw Error('请先完成当前内容更新再切换渠道')
    if(policy===this.policy)return
    this.policy=policy;this.offer=null
    this.view={...this.view,policy,state:this.view.enabled?'current':'disabled',message:''}
  }
}

// Independent journals share one settings surface. Only the configuration
// feed owns the JSONC transaction, its backup and legacy cleanup.
class IndependentContentUpdates {
  constructor(configuration,skills,source) {
    this.configurationFeed=configuration
    this.skillsFeed=skills
    this.configurationFile=configuration.configurationFile
    this.environment=configuration.environment
    this.source=source
  }
  get policy() {return this.configurationFeed.policy}
  get busy() {return Boolean(this.configurationFeed.busy||this.skillsFeed.busy)}
  get state() {
    const a=this.configurationFeed.state,b=this.skillsBlocked?{}:this.skillsFeed.state
    return {pending:a.pending||b.pending,trial:a.trial||b.trial}
  }
  snapshot() {
    const configuration=this.configurationFeed.snapshot(),skills=this.skillsFeed.snapshot()
    const active=[configuration,skills].filter(view=>view.enabled)
    const state=['downloading','checking','available','ready','error','requires_software','current']
      .find(name=>active.some(view=>view.state===name))??'disabled'
    const transfers=active.filter(view=>['downloading','ready','available'].includes(view.state))
    return {enabled:active.length>0,policy:this.policy,state,
      configuration:configuration.enabled,skills:skills.enabled,
      configurationRevision:configuration.configurationRevision,skillsRevision:skills.skillsRevision,
      configurationConflicts:configuration.configurationConflicts,
      components:{configuration,skills},
      downloadedBytes:transfers.reduce((n,v)=>n+v.downloadedBytes,0),
      totalBytes:transfers.reduce((n,v)=>n+v.totalBytes,0),
      message:active.map(v=>v.message).filter(Boolean).join(' · ')}
  }
  // A damaged or inaccessible optional Skills store must not make the
  // configuration bootstrap unavailable, nor be mistaken for a fresh store.
  skillsUnavailable(error) {
    this.skillsBlocked=true
    const skills=this.skillsFeed
    skills.view={...skills.view,enabled:true,skills:true,state:'error',
      message:'技能更新暂不可用：'+redactDiagnostic(error.message)}
  }
  async prepareSkills({firstDownload=false,cancelled=()=>false}={}) {
    const skills=this.skillsFeed
    if(this.skillsBlocked||!skills.view.enabled||cancelled())return {}
    try {
      const prepared=await skills.prepare()
      // Try once on enrollment, without making Skills a startup dependency.
      if(!firstDownload||skills.state.highest||cancelled())return prepared
      const signal=AbortSignal.timeout(6000)
      const offer=await skills.check({signal})
      if(offer.state!=='available'||cancelled())return prepared
      const downloaded=await skills.download({signal})
      if(downloaded.state!=='ready'||cancelled())return prepared
      return await skills.prepare()
    } catch(error) {
      this.skillsUnavailable(error)
      return {}
    }
  }
  async prepare() {
    return {...await this.configurationFeed.prepare(),...await this.prepareSkills()}
  }
  async ready() {
    await this.configurationFeed.ready()
    if(!this.skillsBlocked) {
      try { await this.skillsFeed.ready() }
      catch(error) { this.skillsUnavailable(error) }
    }
  }
  async rollback(error) {
    // A failed shared Host launch invalidates only trials that participated.
    const results=await Promise.allSettled([this.configurationFeed.rollback(error),!this.skillsBlocked&&this.skillsFeed.rollback(error)])
    const failure=results.find(result=>result.status==='rejected')
    if(failure)throw failure.reason
    return results.some(result=>result.value)
  }
  async check(options) {
    if(!this.busy)await Promise.all([this.configurationFeed.check(options),
      !this.skillsBlocked&&this.skillsFeed.check(options)])
    return this.snapshot()
  }
  async download() {
    if(!this.busy)await Promise.all([this.configurationFeed.download(),
      !this.skillsBlocked&&this.skillsFeed.download()])
    return this.snapshot()
  }
  async importOffline(bytes,options) {
    if(this.busy)throw Error('请先完成当前内容更新')
    const value=offlineContent(bytes)
    // Select the destination only after authenticating the signed envelope.
    // The receiving feed also validates the bytes and its own revision floor.
    let feed=this.configurationFeed
    try { verifiedManifest(value.manifest,feed.source,this.policy) }
    catch(error) {
      if(this.skillsBlocked||!this.skillsFeed.view.enabled)throw error
      verifiedManifest(value.manifest,this.skillsFeed.source,this.policy)
      feed=this.skillsFeed
    }
    await feed.installOffline(value,options)
    return this.snapshot()
  }
  async selectPolicy(policy) {
    if(this.busy||this.state.pending)throw Error('请先完成当前内容更新再切换渠道')
    await Promise.all([this.configurationFeed.selectPolicy(policy),!this.skillsBlocked&&this.skillsFeed.selectPolicy(policy)])
    if(this.skillsBlocked)this.skillsFeed.view.policy=policy
  }
  async close() {
    await Promise.all([this.configurationFeed.close(),this.skillsFeed.close()])
  }
}
