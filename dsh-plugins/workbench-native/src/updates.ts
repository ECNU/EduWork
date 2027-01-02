import React, { useEffect, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { SameVersionMigration } from './portable-migration-upgrade'
const h = React.createElement
const accent='var(--dsw-alias-state-business-primary, #3575ef)'
const primaryFg='var(--dsw-alias-label-primary-foreground, #fff)'
const success='var(--dsw-alias-state-success-primary, #3f9b62)'
const danger='var(--dsw-alias-state-error-primary, #a82332)'
const border='var(--dsw-alias-border-l2, #ddd)'
const button={padding:'8px 12px',border:`1px solid ${border}`,borderRadius:8,background:'var(--dsw-alias-bg-layer-1, #fff)',color:'inherit',cursor:'pointer',fontSize:13,whiteSpace:'nowrap' as const}
const primary={...button,background:accent,borderColor:accent,color:primaryFg}
const disabledStyle={opacity:0.5,cursor:'default'}
const secondary='var(--dsw-alias-label-secondary, #777)'
const note={margin:'4px 0 0',color:secondary,fontSize:12,lineHeight:1.55}
const row={display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:16}
const statusDot=color=>h('span',{'aria-hidden':true,style:{width:6,height:6,borderRadius:'50%',background:color,flexShrink:0,display:'inline-block'}})
const progressAnimation='@keyframes eduwork-update-progress{from{transform:translateX(-100%)}to{transform:translateX(334%)}}[data-eduwork-update-indeterminate]{animation:eduwork-update-progress 1.4s linear infinite}@media(prefers-reduced-motion:reduce){[data-eduwork-update-indeterminate]{animation:none}}'

// A pending download or an error can coexist with another feed's available update.
const hasContentState=(c,state)=>c?.state===state||c?.components?.configuration?.state===state||c?.components?.skills?.state===state
// One native state and one poller serve the footer, modal and settings. Closing
// settings or the modal never stops a native download or loses its progress.
export function createUpdateController(service) {
 let view={status:null as any,open:false,statusError:'',error:'',working:'',stopping:null as string|null},timer:any,stopped=false,statusRequest:any,statusRevision=0
 let generation=0,runId=0
 const waits=new Set<()=>void>()
 const listeners=new Set<()=>void>()
 const publish=patch=>{
  if(stopped)return
  if('status' in patch)statusRevision++
  view={...view,...patch};listeners.forEach(fn=>fn())
 }
 const wait=delay=>{
  let settle=()=>{}
  const promise=new Promise<boolean>(resolve=>{
   if(stopped){resolve(false);return}
   const timeout=setTimeout(()=>finish(true),delay)
   const finish=elapsed=>{clearTimeout(timeout);waits.delete(settle);resolve(elapsed)}
   settle=()=>finish(false)
   waits.add(settle)
  })
  return {promise,settle}
 }
 const read=async()=>{
  if(stopped||view.stopping)return
  const revision=statusRevision
  let request=statusRequest
  if(!request){
   request=Promise.resolve().then(()=>service('status')).then(status=>({ok:true,status}),error=>({ok:false,error})).then(result=>{
    if(statusRequest!==request)return
    statusRequest=null
    if(result.ok){if(statusRevision===revision)publish({status:result.status,statusError:''});else if(view.statusError)publish({statusError:''})}
    else if(statusRevision===revision){
     const reason=result.error?.message
     publish({statusError:/^[\u4e00-\u9fff，。]{1,40}$/u.test(reason)?(/请(?:稍后)?重试。$/.test(reason)?reason:`无法读取更新状态：${reason}`):'暂时无法读取更新状态，请重试。'})
    }
   })
   statusRequest=request
  }
  const {promise,settle}=wait(10_000)
  const elapsed=await Promise.race([request,promise])
  settle()
  // A newer ready snapshot supersedes this deadline. A running operation
  // still needs to report a stuck progress stream so the panel can be closed.
  if(elapsed&&statusRequest===request&&(statusRevision===revision||activePoll()))publish({statusError:'获取更新状态超时（10 秒），请重试。'})
 }
 const activePoll=()=>!view.statusError&&(Boolean(view.status?.portableMigration?.busy)||[view.status?.update?.state,view.status?.contentUpdate?.state].some(state=>['checking','downloading','verifying','applying'].includes(state)))
 const poll=async()=>{
  const current=generation
  timer=undefined
  await read()
  if(!stopped&&current===generation&&!view.stopping&&view.status?.shell!=='web')timer=setTimeout(poll,activePoll()?350:2500)
 }
 // Host lifetime is independent of the updater snapshot. An install request
 // can still return ready, or enter applying before the user confirms.
 const unsubscribe=(window as any).eduworkDesktop?.onHostStopping?.(stopping=>{
  if(stopped||view.stopping===stopping)return
  generation++
  clearTimeout(timer)
  timer=undefined
  statusRequest=null
  waits.forEach(settle=>settle())
  publish({stopping,statusError:'',error:'',working:''})
  if(!stopping)void poll()
 })
 const run=async(action)=>{
  if(stopped||view.stopping)return
  const current=generation
  if(action==='cancel-portable-migration') {
   try {
    const status=await service(action)
    if(!stopped&&!view.stopping)publish({status,error:''})
   } catch(e) { if(!stopped&&!view.stopping)publish({error:e.message}) }
   return
  }
  if(stopped||view.working)return
  const token=++runId
  const started=Date.now(),working=action==='check-updates'?'checking':action==='download-update'&&view.status?.update?.manualDownload?'opening':action==='download-update'&&!view.status?.update?.migrationMode?'downloading':action.startsWith('use-')?'switching':action.includes('software-updates')?'settings':''
  const restarting=['install-update','install-portable-migration','restart-content-update'].includes(action)
  publish({error:'',working:restarting?'confirming':working})
  try {
   const status=await service(action)
   if(stopped||view.stopping||token!==runId)return
   publish({status})
   if(!stopped&&timer!==undefined&&activePoll()){clearTimeout(timer);timer=setTimeout(poll,350)}
   if(status.phase==='error'&&!status.update?.error)publish({error:status.message})
   return status
  } catch(e) {
   if(stopped||view.stopping||token!==runId)return
   const raw=(e?.message??String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u,'')
   if(e?.name==='TimeoutError'||raw==='The operation was aborted due to timeout')publish({error:'更新操作超时，请重试。'})
   else publish({error:/^(transport failure|failed to fetch|fetch failed|networkerror|load failed)/i.test(raw)?'暂时无法连接桌面服务，请重试。':raw})
  } finally{
   if(working&&current===generation)await wait(Math.max(0,450-(Date.now()-started))).promise
   if(current===generation){publish({working:''});void read()}
  }
 }
 void poll()
 const open=()=>{publish({open:true});if(!view.statusError&&!view.status?.portableMigration?.busy&&!['error','ready'].includes(view.status?.portableMigration?.state)&&view.status?.contentUpdate?.state!=='downloading'&&!hasContentState(view.status?.contentUpdate,'ready')&&!hasContentState(view.status?.contentUpdate,'error')&&(!view.status?.update||['idle','installed','up_to_date','current'].includes(view.status.update.state)))void run('check-updates')}
 const event=()=>open();window.addEventListener('eduwork:open-updates',event)
 const close=()=>{if(view.statusError||view.status?.update?.migrationMode||view.status?.update?.state!=='verifying')publish({open:false})}
 return {subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},getSnapshot:()=>view,run,open,close,retry:read,dispose:()=>{stopped=true;unsubscribe?.();clearTimeout(timer);waits.forEach(settle=>settle());window.removeEventListener('eduwork:open-updates',event)}}
}
export function useUpdates(controller){return useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot)}
const percent=s=>s?.downloadStage==='verifying'?(s.totalFiles>0?Math.min(100,Math.floor(s.checkedFiles/s.totalFiles*100)):0):s?.totalBytes>0?Math.min(100,Math.floor(s.downloadedBytes/s.totalBytes*100)):0
const size=n=>n<1048576?Math.ceil(Math.max(0,n||0)/1024)+' KB':(Math.max(0,n||0)/1048576).toFixed(1)+' MB'
function progressBar(label,progress) {
 const determinate=progress!==undefined
 return h('div',{role:'progressbar','aria-label':label,'aria-valuemin':0,'aria-valuemax':100,...(determinate?{'aria-valuenow':progress}:{}),style:{height:6,marginTop:10,overflow:'hidden',borderRadius:999,background:border}},
  h('div',{'data-eduwork-update-indeterminate':determinate?undefined:true,style:{width:determinate?`${progress}%`:'30%',height:'100%',borderRadius:999,background:accent,transition:determinate?'width .2s ease':undefined}}))
}
const contentTitle=c=>c.configuration?(c.skills?'配置与技能更新':'配置更新'):'技能更新'
const contentRevision=(label,revision)=>`${label} ${revision?`r${revision}`:'随软件内置'}`
function contentStatus(c,installed='') {
 if(!c?.enabled)return null
 // A feed's manifest revision identifies its package, not the installed component.
 const revision=c.latestRevision?` r${c.latestRevision}`:''
 const pkg=installed&&revision?`更新包${revision}`:''
 let message
 switch(c.state) {
  case 'available': message=`发现${installed?'更新包':'内容更新'}${revision}${c.totalBytes?` · ${size(c.totalBytes)}`:''}`;break
  case 'checking': message='正在检查内容更新…';break
  case 'downloading': message=`正在下载${pkg||'内容更新'}…`;break
  case 'ready': message=(pkg?pkg+' ':'')+'已下载并校验，下次启动生效。';break
  case 'requires_software': message=[pkg,installed&&c.message||'此内容更新需要先升级到兼容的软件版本。'].filter(Boolean).join(' · ');break
  case 'error': message=c.message||'内容更新失败';break
  default: message=installed?['已是最新版本',c.message].filter(Boolean).join(' · '):'当前内容已是最新版本'
 }
 return h('p',{role:c.state==='error'?'alert':'status',style:{...note,marginTop:8,overflowWrap:'anywhere',...(c.state==='error'?{color:danger}:{})}},
  installed?`${installed} · ${message}`:message)
}
function ContentPanel({controller,content:c,working,settings}) {
 if(!c?.enabled)return null
 const progress=percent(c)
 const {configuration,skills}=c.components??{}
 return h('div',{'data-eduwork-content-update':true,style:{marginTop:16,paddingTop:16,borderTop:`1px solid ${border}`}},
  !settings&&h('div',{style:{fontSize:14}},contentTitle(c)),
  c.components?h(React.Fragment,null,
   contentStatus(configuration,contentRevision('配置',configuration?.configurationRevision)),
   contentStatus(skills,contentRevision('技能',skills?.skillsRevision)))
  :h(React.Fragment,null,
   h('p',{style:note},[c.configuration&&contentRevision('配置',c.configurationRevision),c.skills&&contentRevision('技能',c.skillsRevision)].filter(Boolean).join(' · ')),
   contentStatus(c),
   c.message&&c.state==='current'&&h('p',{style:note},c.message)),
  c.state==='downloading'&&h(React.Fragment,null,
   h('div',{role:'progressbar','aria-label':'内容下载进度','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':progress,style:{height:6,marginTop:10,borderRadius:999,overflow:'hidden',background:border}},h('div',{style:{width:`${progress}%`,height:'100%',background:accent}})),
   h('p',{style:note},`${size(c.downloadedBytes)} / ${size(c.totalBytes)} · ${progress}%`)),
  ['available','ready'].includes(c.state)&&h('div',{style:{display:'flex',justifyContent:'flex-end',marginTop:10}},h('button',{type:'button',disabled:Boolean(working||c.restarting),style:{...primary,...(working||c.restarting?disabledStyle:{})},onClick:()=>controller.run(c.state==='available'?'download-content-update':'restart-content-update')},c.state==='available'?'下载内容更新':c.restarting?'正在准备重启…':'重启使内容生效')),
  c.state==='ready'&&h('p',{style:note},'可以继续使用；重启前请先完成正在运行的任务。'))
}
function migrationHint(hint, checking) {
 switch(hint) {
  case 'check': return checking?'正在检查是否有同版本安装器…':'请先点击「检查更新」，确认是否有同版本安装器。'
  case 'restart': return '刚完成更新。请退出并重新打开应用，再检查是否可以切换。'
  case 'offline': return '暂时无法确认安装器是否可用。请检查网络连接后重试「检查更新」。'
  case 'unavailable': return '当前渠道暂时没有可用的同版本安装器。'
 }
}
function PreviewConfirmation({cancel,confirm}) {
 const dialog=React.useRef<HTMLDialogElement>(null),dismiss=React.useRef<HTMLButtonElement>(null)
 const id=React.useId()
 React.useLayoutEffect(()=>{
  const panel=dialog.current
  const group=panel.closest('[data-eduwork-update-panel]')?.querySelector('[role="radiogroup"]')
  panel.showModal()
  dismiss.current?.focus({preventScroll:true})
  return ()=>{
   panel.close()
   group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({preventScroll:true})
  }
 },[])
 const key=e=>{
  // Keep Escape and Tab inside this prompt, including in the update overlay.
  if(e.key==='Escape'){e.preventDefault();e.stopPropagation();cancel();return}
  if(e.key!=='Tab')return
  e.stopPropagation()
  const buttons=e.currentTarget.querySelectorAll('button')
  const first=buttons[0],last=buttons[buttons.length-1]
  if(e.target===(e.shiftKey?first:last)){
   e.preventDefault()
   const target=e.shiftKey?last:first
   target.focus()
  }
 }
 return h('dialog',{ref:dialog,role:'alertdialog','aria-modal':true,'data-eduwork-preview-confirm':true,
  'aria-labelledby':id+'-title','aria-describedby':id+'-description',
  onCancel:e=>{e.preventDefault();e.stopPropagation();cancel()},onKeyDown:key,
  style:{boxSizing:'border-box',margin:'auto',width:'min(420px, calc(100vw - 32px))',padding:22,border:'1px solid '+border,
   background:'var(--dsw-alias-bg-layer-1, #fff)',color:'var(--dsw-alias-label-primary, #222)',borderRadius:16,boxShadow:'0 16px 60px #0003'}},
  h('style',null,'[data-eduwork-preview-confirm]::backdrop{background:rgba(0,0,0,.28)}'),
  h('div',{style:{...row,alignItems:'center'}},
   h('h2',{id:id+'-title',style:{fontSize:17,fontWeight:600,margin:0}},'切换到开发预览版？'),
   h('button',{type:'button','aria-label':'关闭',onClick:cancel,style:{...button,padding:'2px 7px',fontSize:18,border:0,background:'transparent'}},'×')),
  h('p',{id:id+'-description',style:{fontSize:14,lineHeight:1.7,margin:'12px 0 22px'}},'可以提前体验新功能，但可能遇到闪退或功能异常。已启用的配置和技能更新也会跟随切换。切回公测稳定版不会自动降级。'),
  h('div',{style:{display:'flex',justifyContent:'flex-end',gap:10,flexWrap:'wrap'}},
   h('button',{type:'button',style:button,ref:dismiss,onClick:cancel},'取消'),
   h('button',{type:'button',style:primary,onClick:confirm},'切换到开发预览版')))
}
export function UpdatePanel({controller, settings = false, header = false}) {
 const {status,statusError,error,working,stopping}=useUpdates(controller),s=status?.update,c=status?.contentUpdate,migration=status?.portableMigration
 const verifyingPackage=s?.state==='verifying',state=verifyingPackage?'verifying':working||s?.state||status?.phase
 const migrationReady=s?.migrationMode==='upgrade'&&s.state==='ready'
 const hint=settings&&!statusError&&!migration&&migrationHint(status?.portableMigrationHint,state==='checking')
 const busy=['checking','downloading','verifying','applying','switching','settings','opening','confirming'].includes(state)
 const enabled=status&&status.shell!=='web'&&(s?.enabled!==false||c?.enabled)
 const softwareEnabled=s?.userEnabled??s?.enabled
 const toggleLocked=Boolean(working||statusError||migration?.busy)||s?.busy||s?.installOnQuit||s?.installOnNextStart||['checking','downloading','verifying','applying'].includes(s?.state)||(s?.state==='ready'&&!migrationReady)
 const policy=s?.policy||c?.policy||'stable',locked=Boolean(statusError||migration?.busy)||busy||(state==='ready'&&!migrationReady)||s?.busy||['checking','downloading'].includes(c?.state)||hasContentState(c,'ready')
 const channels=[['stable','公测稳定版'],['development','开发预览版']].filter(([value])=>!s?.policies||s.policies.includes(value))
 const showChannels=Boolean((enabled||s?.canToggle)&&s&&channels.length>1)
 const channelGroup=React.useRef<HTMLDivElement>(null)
 // Keep keyboard focus with the acknowledged selection after the async write.
 // Never steal it back if the user has moved on to another control.
 useEffect(()=>{
  const group=channelGroup.current
  if(group?.contains(document.activeElement))
   group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({preventScroll:true})
 },[policy,working==='switching'])
 const [confirming,setConfirming]=React.useState(false)
 const canPreview=showChannels&&!locked&&policy==='stable'
 useEffect(()=>{if(!canPreview)setConfirming(false)},[canPreview])
 const applyPolicy=async value=>{
  if(locked||value===policy)return
  const result=await controller.run(value==='development'?'use-development-updates':'use-stable-updates')
  // A failed or refused write must not start a check against the previous channel.
  if(result&&!result.update?.channelChecked&&result.phase!=='error'&&(result.update?.policy||result.contentUpdate?.policy)===value)
   await controller.run('check-updates')
 }
 const setPolicy=value=>{
  if(locked||value===policy)return
  if(value==='development')setConfirming(true)
  else return applyPolicy(value)
 }
 // A Windows delta checks the installed files it reuses before it is ready.
 const verifying=state==='downloading'&&s?.downloadStage==='verifying'
 const progress=percent(s),determinate=verifying?s.totalFiles>0:state==='downloading'&&s?.downloadStage!=='extracting'&&s?.totalBytes>0
 const message=state==='available'?`发现新版本 ${s.latestVersion}`:verifyingPackage?'正在校验安装包…':verifying?'正在校验本机文件':state==='downloading'?`${s?.downloadStage==='extracting'?'正在准备安装':'正在下载'}${s?.latestVersion ? ` ${s.latestVersion}` : ''}`:state==='checking'?'正在检查更新…':state==='switching'?'正在切换更新渠道…':state==='applying'?'正在退出并安装更新…':state==='installed'?'更新已完成':state==='up_to_date'?'当前已是最新版本':null
 const alert=statusError||(!busy&&(error||s?.error))
 const showProgress=!statusError&&s?.enabled!==false&&['checking','downloading','verifying','applying'].includes(state)
 const checkDisabled=!statusError&&(locked||!enabled)
 const check=h('button',{type:'button',style:{...button,flexShrink:0,...(header?{minWidth:108,background:'transparent',fontWeight:500}:{}),...(checkDisabled?disabledStyle:{})},disabled:checkDisabled,onClick:statusError?controller.retry:()=>controller.run('check-updates')},statusError?'重试读取状态':state==='checking'?'检查中…':!softwareEnabled&&c?.enabled?'检查内容更新':'检查更新')
 if(stopping)return header?null:h('div',{'data-eduwork-update-panel':true},h('p',{role:'status',style:note},stopping==='install'?'正在退出并安装更新…':stopping==='restart'?'正在退出并重新启动…':'正在退出…'))
 if(working==='confirming'&&!header)return h('div',{'data-eduwork-update-panel':true},h('p',{role:'status',style:note},'正在准备重启…'))
 if(settings&&status?.shell==='web')return null
 if(header)return h('div',{'data-about-check':true,style:{textAlign:'center'}},check,
  !alert&&softwareEnabled&&state==='up_to_date'&&h('p',{role:'status',style:note},'已是最新版本'))
 const aboutSwitch=(label,checked,disabled,action,hint)=>h('label',{'data-update-row':true},
  h('span',null,label,hint&&h('p',{style:note},hint)),
  h('input',{type:'checkbox',role:'switch','aria-label':label,checked:Boolean(checked),disabled,onChange:e=>controller.run((e.target.checked?'enable-':'disable-')+action)}))
 const content=c?.enabled&&h(ContentPanel,{controller,content:c,working:working||migration?.busy,settings})
 const linux=s?.manualDownload||s?.appImage
 const channelHint=linux&&policy==='development'?'仅检查开发预览版，切换渠道不会降级。':policy==='development'?'接收开发预览版和版本号更高的公测稳定版。':'只接收公测稳定版，切换渠道不会降级。'
 const retryAction=!statusError&&state==='error'&&(s?.migrationMode==='upgrade'||(s?.failedOperation==='install'&&Boolean(s?.latestVersion)&&!s?.releaseNotesURL&&!s?.retryDownload))
 return h('div',{'data-eduwork-update-panel':true,'data-appimage-updates':s?.appImage||undefined},
  settings?h(React.Fragment,null,
   h('h4',{'data-update-title':true},'更新设置'),
   s?.canToggle?aboutSwitch('自动检查更新',softwareEnabled,toggleLocked,'software-updates',
    statusError?'暂时无法读取更新状态，请先重试。':!softwareEnabled?'已暂停软件更新，重新开启后沿用所选渠道。':toggleLocked?'更新处理中，暂时无法修改。':'')
    :status?.message&&h('p',{style:note},status.message),
   s?.enabled&&typeof s.automaticDownload==='boolean'&&aboutSwitch('自动下载，退出时安装',s.automaticDownload,locked||Boolean(working),'automatic-download','下载后提醒，退出应用时安装。'))
   :h(React.Fragment,null,
  h('div',{style:row},
   h('div',{style:{minWidth:0}},
    h('div',{style:{fontSize:14}},linux?'Linux 应用更新':s?.nativeUpdater?'macOS 应用更新':'自动更新'),
    h('p',{style:{...note,overflowWrap:'anywhere'}},status?.version?`当前版本 ${status.version}`:'读取当前版本…'),
    h('p',{style:note},!status?'正在读取更新状态…':s?.canToggle===false?status.message
     :softwareEnabled?'启动时在后台检查，发现新版本后提示。':c?.enabled?'软件更新已关闭，内容更新不受影响。':'软件更新已关闭。')),
   check),
  s?.canToggle&&h('label',{style:{display:'flex',gap:8,alignItems:'flex-start',marginTop:12,fontSize:13}},
   h('input',{type:'checkbox',checked:Boolean(softwareEnabled),disabled:toggleLocked,onChange:e=>controller.run(e.target.checked?'enable-software-updates':'disable-software-updates')}),
   h('span',null,'启用软件更新',h('p',{style:note},statusError?'恢复连接后才能修改此设置。':working==='settings'?'正在保存设置…':toggleLocked?'更新正在处理，完成后可修改此设置。':'关闭后停止软件更新检查；重新开启后沿用所选渠道。'))),
  s?.enabled&&typeof s.automaticDownload==='boolean'&&h('label',{style:{display:'flex',gap:8,alignItems:'flex-start',marginTop:12,fontSize:13}},
   h('input',{type:'checkbox',checked:s.automaticDownload,disabled:locked||Boolean(working),onChange:e=>controller.run(e.target.checked?'enable-automatic-download':'disable-automatic-download')}),
   h('span',null,'自动下载，退出时安装',h('p',{style:note},'下载完成后提醒；不会强制重启。关闭窗口不等于退出应用。')))),
  confirming&&canPreview&&h(PreviewConfirmation,{cancel:()=>setConfirming(false),confirm:()=>{
   setConfirming(false)
   void applyPolicy('development')
  }}),
  showChannels&&h(settings?'div':React.Fragment,settings?{'data-update-row':true}:null,
   settings&&h('span',null,'更新渠道'),
   h('div',{ref:channelGroup,role:'radiogroup','aria-label':'更新渠道',title:channelHint,style:settings?undefined:{display:'flex',gap:8,marginTop:12}},
    ...channels.map(([value,label],index)=>h('button',{
     key:value,type:'button',role:'radio','aria-checked':policy===value,'aria-disabled':locked,tabIndex:policy===value?0:-1,
     style:settings?undefined:{...(policy===value?primary:{...button,background:'transparent'}),cursor:locked?'default':'pointer',opacity:locked?0.7:1},onClick:()=>setPolicy(value),
     onKeyDown:e=>{if(locked||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))return;e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?1:1-index;e.currentTarget.parentElement.children[next].focus();void setPolicy(channels[next][0])},
    },label))),
   (!settings||linux)&&h('p',{style:{...note,marginTop:8}},channelHint)),
  s?.appImage&&softwareEnabled&&h('p',{style:{...note,marginTop:8}},'确认下载后，重启并更新会替换当前 AppImage。会话和设置保留在用户目录中。'),
  s?.manualDownload&&softwareEnabled&&h('p',{style:{...note,marginTop:8}},'请在 GitHub 下载新版 AppImage，赋予执行权限，退出旧版后运行新文件。会话和设置保存在用户目录中。'),
  !statusError&&message&&!(settings&&state==='up_to_date')&&s?.enabled!==false&&h('div',{style:{...row,alignItems:'center',marginTop:12}},
   h('span',{role:'status','aria-live':'polite',style:{fontSize:12,color:secondary}},message),
   state==='available'&&s&&h('button',{type:'button',style:{...primary,...(s.busy||migration?.busy?disabledStyle:{})},disabled:s.busy||migration?.busy,onClick:()=>controller.run('download-update')},s.manualDownload?'前往 GitHub 下载':'下载更新')),
  !statusError&&s?.migrationMode==='upgrade'&&h('p',{style:note},'此次更新会切换到标准安装版，保留原便携目录。若安装版已有数据，需要选择如何处理，数据不会自动合并。'),
  showProgress&&h('div',null,
   h('style',null,progressAnimation),
   progressBar(verifyingPackage?'安装包校验进度':verifying?'本机文件校验进度':state==='downloading'?'更新下载进度':'更新处理进度',determinate?progress:undefined),
   state==='downloading'&&h('div',{style:{...row,flexWrap:'wrap',gap:'4px 12px',marginTop:6,fontSize:12,color:secondary,fontVariantNumeric:'tabular-nums'}},
    h('span',{style:{minWidth:0,overflowWrap:'anywhere'}},verifying?'增量更新沿用的本机文件':s?.downloadStage==='extracting'?'正在解包并校验':s?.fileName||'正在下载发行包'),
    h('span',{style:{flexShrink:0}},verifying?(determinate?`已检查 ${s.checkedFiles} / ${s.totalFiles} 个 · ${progress}%`:'正在准备…'):determinate?`${size(s.downloadedBytes)} / ${size(s.totalBytes)} · ${progress}%`:s?.downloadStage==='extracting'?'请稍候…':'后台下载中…')),
   state==='downloading'&&h('p',{style:note},'下载期间可以继续对话，关闭此面板不影响下载。'),
   s?.cancellable&&h('div',{style:{display:'flex',justifyContent:'flex-end',marginTop:10}},
    h('button',{type:'button',style:button,onClick:()=>controller.run('cancel-portable-migration')},'取消下载'))),
  !statusError&&state==='ready'&&h('div',{style:{marginTop:12,padding:11,border:`1px solid ${border}`,borderRadius:10}},
   h('p',{role:'status',style:{margin:0,fontSize:12,display:'flex',alignItems:'center',gap:6}},statusDot(success),s.installOnQuit?`版本 ${s.latestVersion} 已下载并校验，将在退出应用时安装。`:s.installOnNextStart?`版本 ${s.latestVersion} 已校验，将在下次启动时安装。`:`版本 ${s.latestVersion} 已下载并校验。`),
   h('p',{style:{...note,marginTop:2}},'可继续使用当前版本。重启安装前，请先完成正在运行的任务。'),
   h('div',{style:{display:'flex',justifyContent:'flex-end',flexWrap:'wrap',gap:8,marginTop:12}},
    s.canSchedule!==false&&!s.installOnQuit&&!s.installOnNextStart&&h('button',{type:'button',style:button,onClick:()=>controller.run('schedule-update')},'下次启动时安装'),
    h('button',{type:'button',style:primary,onClick:()=>controller.run('install-update')},'立即重启更新'))),
  alert&&!retryAction&&h('div',{style:{display:'flex',alignItems:'center',gap:6,marginTop:12}},
   statusDot(danger),
   h('p',{role:'alert',style:{...note,margin:0,color:danger,overflowWrap:'anywhere'}},alert)),
  retryAction&&h('div',{style:{display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:'8px 12px',marginTop:12}},
   alert?h('div',{style:{display:'flex',alignItems:'center',gap:6,minWidth:0,flex:'1 1 200px'}},
    statusDot(danger),
    h('p',{role:'alert',style:{...note,margin:0,color:danger,overflowWrap:'anywhere'}},alert)):h('span',null),
   h('button',{type:'button',style:{...(s.failedOperation==='install'&&!s.retryDownload?primary:button),flexShrink:0},
    onClick:()=>controller.run(s.failedOperation==='install'&&!s.retryDownload?'install-update':'download-update')},s.failedOperation==='install'&&!s.retryDownload?'重试安装':'重新下载')),
  (alert||s?.state==='error'||migration?.state==='error'||hasContentState(c,'error'))&&status?.shell==='electron'&&h('p',{style:note},'如需反馈，请在「设置 → 关于」导出诊断包。'),
  hint&&h('div',{'data-update-row':true,'data-portable-migration-hint':true},
   h('div',null,'切换到标准安装版',h('p',{style:note},hint))),
  !statusError&&migration&&(settings||migration.state!=='available')&&h(React.Fragment,null,
   !showProgress&&['downloading','verifying','applying'].includes(migration.state)&&h('style',null,progressAnimation),
   h(SameVersionMigration,{migration,run:controller.run,locked:locked||toggleLocked,button,primary,disabledStyle,note,row,border,secondary,success,danger,statusDot,size,progressBar})),
  settings&&content?h('details',{key:c.state==='current'?'current':'pending',open:['available','downloading','ready','requires_software','error'].includes(c.state)||undefined},
   h('summary',{'data-content-summary':true},contentTitle(c),
    h('span',{'data-content-status':true},c.state==='current'?'已是最新版本':c.state==='error'?'检查失败':c.state==='ready'?'待重启':c.state==='available'?'有可用更新':'')),
   content):content,
  s?.releaseNotesURL&&h('a',{href:s.releaseNotesURL,target:'_blank',rel:'noopener noreferrer',style:{...button,display:'inline-block',marginTop:12}},'查看发行说明'))
}
export function UpdateFooter({controller,wide=true}) {
 const {status,open,statusError,working}=useUpdates(controller),s=status?.update,c=status?.contentUpdate
 const verifyingPackage=s?.state==='verifying',state=verifyingPackage?'verifying':working||s?.state
 const dialog=React.useRef<HTMLElement>(null)
 const visiblePanel=Boolean((status||statusError)&&status?.shell!=='web')
 const showDialog=visiblePanel&&open
 useEffect(()=>{
  if(!showDialog)return
  const panel=dialog.current
  const previous=document.activeElement as HTMLElement|null
  // Polling can replace a download action with a restart button while the panel is open.
  // Keep the initial focus away from restart, then resolve the current tab stops on each Tab.
  const controls=()=>Array.from(panel.querySelectorAll<HTMLElement>('button, input, a[href], [tabindex]'))
   .filter(el=>el.tabIndex>=0&&!el.matches(':disabled')&&el.getClientRects().length>0)
  if(panel){
   const initial=panel.querySelector<HTMLElement>('[data-update-close]:not(:disabled)')??panel
   initial.focus({preventScroll:true})
  }
  const key=(e:KeyboardEvent)=>{
   if(panel?.querySelector('dialog[data-eduwork-preview-confirm][open]'))return
   if(e.key==='Escape'){
    e.preventDefault()
    e.stopPropagation()
    controller.close()
    return
   }
   if(e.key!=='Tab'||!panel)return
   const items=controls()
   const index=items.indexOf(document.activeElement as HTMLElement)
   if(index<0||index===(e.shiftKey?0:items.length-1)){
    e.preventDefault()
    const target=(e.shiftKey?items.at(-1):items[0])??panel
    target.focus()
   }
  }
  window.addEventListener('keydown',key,true)
  return ()=>{
   window.removeEventListener('keydown',key,true)
   if(previous?.isConnected)previous.focus({preventScroll:true})
  }
 },[controller,showDialog])
 if(!visiblePanel)return null
 // Software update reminders live in the official Electron sidebar badge;
 // this footer entry only surfaces pending signed content updates and owns the modal.
 const contentVisible=Boolean(c?.enabled&&['available','downloading','ready','requires_software'].includes(c.state))
 const label=c?.state==='downloading'?`内容 ${percent(c)}%`:c?.state==='ready'?'内容待生效':'内容更新'
 const visible=wide&&contentVisible
 return h(React.Fragment,null,
  visible&&h('button',{type:'button','aria-label':'查看内容更新',title:contentTitle(c),onClick:e=>{e.currentTarget.focus({preventScroll:true});controller.open()},'data-eduwork-update-entry':true,'data-chatecnu-update-prompt':c?.state,style:{flex:'0 0 auto',alignSelf:'center',minWidth:42,height:28,margin:'4px 2px 4px 6px',border:`1px solid color-mix(in srgb, ${accent} 35%, transparent)`,borderRadius:999,padding:'0 10px',background:`color-mix(in srgb, ${accent} 12%, var(--dsw-alias-bg-layer-1, #fff))`,color:'var(--dsw-alias-label-primary, #222)',cursor:'pointer',fontSize:12,fontWeight:600,whiteSpace:'nowrap',fontFamily:'system-ui, sans-serif'}},label),
  open&&createPortal(h('div',{style:{position:'fixed',inset:0,zIndex:11000,display:'grid',placeItems:'center',background:'rgba(0,0,0,.28)',backdropFilter:'blur(3px)'},onMouseDown:e=>{if(e.target===e.currentTarget)controller.close()}},
   h('section',{ref:dialog,tabIndex:-1,role:'dialog','aria-modal':true,'aria-label':'更新',style:{boxSizing:'border-box',width:'min(480px, calc(100vw - 32px))',maxHeight:'calc(100vh - 48px)',overflowY:'auto',padding:24,border:`1px solid ${border}`,borderRadius:16,background:'var(--dsw-alias-bg-layer-1, #fff)',color:'var(--dsw-alias-label-primary, #222)',boxShadow:'0 20px 70px #0003'}},
    h('div',{style:{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:18}},h('h2',{style:{fontSize:20,margin:0}},'更新'),h('button',{type:'button','aria-label':'关闭更新面板','data-update-close':true,disabled:verifyingPackage&&!s?.migrationMode&&!statusError,onClick:controller.close,style:button},'×')),
    h(UpdatePanel,{controller}))),document.body))
}

