// A shared surface; software and signed content retain separate transactions.
export function updateCoordinator({software,content,version,onRestart,onPolicy,beforeInstall=async()=>true,deferInstallResponse=false,migration}) {
  const jobs=new Set()
  let restarting=false, switching=false, closed=false
  const contentIdle=()=>!closed&&!restarting&&!switching&&!content.busy&&!content.state?.pending&&!content.state?.trial
  const background=promise=>{jobs.add(promise);promise.catch(()=>{}).finally(()=>jobs.delete(promise))}
  const merge=status=>{
    const {portableMigration: authorization, ...softwareStatus}=status.update ?? {}
    const migrationState=migration?.state(status.update)
    const base={...status,update:status.update && softwareStatus,contentUpdate:content.snapshot()}
    if(migrationState?.mode==='same-version')return {...base,portableMigration:migrationState}
    if(migrationState?.mode!=='upgrade'){
      const hint=migration?.hint?.(status.update)
      return hint?{...base,portableMigrationHint:hint}:base
    }
    const {mode,version:latestVersion,bytes,...progress}=migrationState
    return {...base,phase:progress.state,update:{...softwareStatus,...progress,latestVersion,totalBytes:bytes,
      migrationMode:mode,canSchedule:false,installOnNextStart:false,installOnQuit:false}}
  }
  const readSoftware=()=>software?software.action('status'):{shell:'electron',version,phase:'disabled',message:'未配置软件更新',update:{enabled:false,state:'disabled'}}
  const snapshot=async()=>merge(await readSoftware())
  return {
    async action(action) {
      if(action==='status')return snapshot()
      if(closed)throw Error('更新服务已关闭')
      if(action==='cancel-portable-migration') {
        if(!migration)throw Error('当前客户端未启用迁移')
        migration.cancel()
        return snapshot()
      }
      const sameVersion=action==='download-portable-migration'||action==='install-portable-migration'
      if(migration&&(sameVersion||['download-update','install-update','schedule-update'].includes(action))) {
        const {update}=await readSoftware()
        if(update?.busy||update?.state==='checking')throw Error('请等待软件更新处理完成后再试')
        const state=migration.state(update)
        if(state?.mode===(sameVersion?'same-version':'upgrade')) {
          if(action==='schedule-update')throw Error('此更新仅支持下载后立即重启安装')
          const operation=action.startsWith('download-')?'download':'install'
          background(migration.start(operation,update,contentIdle) ?? Promise.resolve())
          return snapshot()
        }
      }
      if(sameVersion)throw Error('当前版本没有可用的安装切换')
      if(migration?.busy) {
        if(action==='check-updates'||action==='check-updates-background')return snapshot()
        throw Error('正在准备迁移，请稍候')
      }
      if(action==='check-updates'||action==='check-updates-background') {
        if(software)await software.action(action==='check-updates-background' && !(await software.action('status')).update?.nativeUI ? 'check-updates' : action)
        if(!migration?.busy)background(content.check({retryFailed:action==='check-updates'}))
        return snapshot()
      }
      if(action==='download-content-update') {background(content.download());return snapshot()}
      if(action==='restart-content-update') {
        if(content.snapshot().state!=='ready')throw Error('尚无待生效的内容更新')
        if(!restarting){
          restarting=true
          setImmediate(()=>{Promise.resolve(onRestart()).finally(()=>{restarting=false}).catch(()=>{})})
        }
        return snapshot()
      }
      if(action==='use-stable-updates'||action==='use-development-updates') {
        if(switching||content.busy||content.state.pending)throw Error('请先完成当前内容更新再切换渠道')
        switching=true
        try {
          const policy=action==='use-development-updates'?'development':'stable'
          const result=software?await software.action(action):null
          if(result?.update?.policy&&result.update.policy!==policy)throw Error(result.update.error||'软件更新渠道未能切换')
          if(!software)await onPolicy?.(policy)
          if(result)migration?.state(result.update)
          await content.selectPolicy(policy)
          if(result?.update?.channelChecked)background(content.check({retryFailed:true}))
          return result?merge(result):snapshot()
        } finally {switching=false}
      }
      if(action==='download-update'&&content.snapshot().state==='available'&&!(await readSoftware()).update?.manualDownload)background(content.download())
      if(!software)throw Error('未配置软件更新')
      if(action==='install-update') {
        if(!await beforeInstall())return snapshot()
        if(deferInstallResponse) {
          background(Promise.resolve().then(()=>software.action(action)))
          return snapshot()
        }
      }
      const result=await software.action(action);return merge(result)
    },
    async close() {closed=true;await migration?.close();await content.close();await Promise.allSettled([...jobs]);await software?.close()},
  }
}
