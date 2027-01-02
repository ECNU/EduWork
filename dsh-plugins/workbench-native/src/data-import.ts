import React, { useEffect, useState } from 'react'
const h = React.createElement
const accent = 'var(--dsw-alias-state-business-primary, #3575ef)'
const primaryFg = 'var(--dsw-alias-label-primary-foreground, #fff)'
const border = 'var(--dsw-alias-border-l2, #ddd)'
const secondary = 'var(--dsw-alias-label-secondary, #777)'
const danger = 'var(--dsw-alias-state-error-primary, #a82332)'
const button = { padding: '8px 12px', border: `1px solid ${border}`, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'inherit', cursor: 'pointer', fontSize: 13, whiteSpace: 'nowrap' as const }
const primary = { ...button, background: accent, borderColor: accent, color: primaryFg }
const linkButton = { padding: '6px 4px', border: 0, background: 'transparent', color: accent, cursor: 'pointer', fontSize: 13, whiteSpace: 'nowrap' as const }
const disabledStyle = { opacity: 0.5, cursor: 'default' }
const note = { margin: '8px 0 0', color: secondary, fontSize: 12, lineHeight: 1.55 }
const statusDot = color => h('span', { 'aria-hidden': true, style: { width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0, display: 'inline-block' } })
const importProgressAnimation = '@keyframes eduwork-import-progress{from{transform:translateX(-100%)}to{transform:translateX(334%)}}[data-eduwork-import-indeterminate]{animation:eduwork-import-progress 1.4s linear infinite}@media(prefers-reduced-motion:reduce){[data-eduwork-import-indeterminate]{animation:none}}'

export function DataImportPanel({ service, embedded = false }) {
 const [job,setJob]=useState(null as any),[error,setError]=useState(''),[choosing,setChoosing]=useState(false)
 const [legacyDir,setLegacyDir]=useState('')
 useEffect(()=>{
  if(!service.migration)return
  let active=true
  void service.migration().then(receipt=>{
   if(active && receipt?.available && receipt.legacyExists && receipt.legacyDir)setLegacyDir(receipt.legacyDir)
  },()=>{})
  return ()=>{active=false}
 },[service])
 // A receipt covers just one original Windows directory. Do not infer a match from the folder name.
 const comparable=(path:string)=>path.replaceAll('/','\\').replace(/\\+$/,'').toLowerCase()
 const migrated=Boolean(legacyDir && job?.source && comparable(job.source)===comparable(legacyDir))
 const activeJob = job?.state === 'scanning' || job?.state === 'running'
 useEffect(()=>{let active=true;void service.status().then(next=>{if(active)setJob(next)},e=>{if(active)setError(e.message)});return()=>{active=false}},[service])
 useEffect(()=>{if(!activeJob)return;let active=true,timer;const poll=async()=>{try{const next=await service.status();if(active)setJob(next)}catch(e){if(active)setError(e.message)}finally{if(active)timer=setTimeout(poll,800)}};timer=setTimeout(poll,800);return()=>{active=false;clearTimeout(timer)}},[service,activeJob])
 const start=async()=>{setError('');setChoosing(true);try{const path=await service.pickDirectory();if(path)setJob(await service.preview(path))}catch(e){setError(e.message)}finally{setChoosing(false)}}
 const confirm=async()=>{setError('');setChoosing(true);try{setJob(await service.start(job.id))}catch(e){setError(e.message)}finally{setChoosing(false)}}
 const cancel=async()=>{setError('');try{setJob(await service.cancel())}catch(e){setError(e.message)}}
 const scanning=job?.state==='scanning',running=job?.state==='running',ready=job?.state==='ready',busy=choosing||scanning||running
 const total=scanning?job?.found:job?.total,done=(scanning?job?.scanned:job?.completed)||0
 const progress=total>0?Math.min(100,Math.floor(done/total*100)):undefined
 const confirmDisabled=busy||!job?.total
 return h('section',{'data-eduwork-data-import':true,style:embedded?{padding:'4px 2px 0'}:{padding:'16px 0',borderBottom:`1px solid ${border}`}},
  h('div',{style:{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:16,flexWrap:'wrap'}},
   h('div',{style:{minWidth:0,flex:'1 1 260px'}},
    !embedded&&h('div',{style:{fontSize:14}},'导入历史数据'),
    h('div',{style:{...note,margin:'4px 0 0'}},
     h('div',null,'请先退出旧客户端，选择包含程序和 data 文件夹的旧目录。'),
     h('div',null,'先检查会话、工作区和附件，确认后再导入。'),
     h('div',null,'重复内容会跳过，同名冲突的会话会保留为副本。'))),
   !(scanning||running)&&h('button',{type:'button',disabled:busy,style:{...(ready?linkButton:button),flexShrink:0,...(busy?disabledStyle:{})},onClick:start},ready?'重新选择':choosing?'正在处理…':'选择旧客户端目录并检查')),
  ready&&migrated&&h('p',{role:'status',style:{...note,padding:'8px 10px',borderRadius:8,color:'inherit',background:'color-mix(in srgb, currentColor 6%, transparent)'}},
   '切换到安装版时已从这个目录迁入数据。如果旧版没有新增内容，无需再次导入。'),
  ready&&h('div',{style:{display:'flex',gap:8,flexWrap:'wrap',marginTop:12}},
   h('button',{type:'button',disabled:confirmDisabled,style:{...primary,...(confirmDisabled?disabledStyle:{})},onClick:confirm},`导入 ${job.total} 个可读会话`),
   h('button',{type:'button',disabled:busy,style:{...button,...(busy?disabledStyle:{})},onClick:cancel},'取消')),
  (scanning||running)&&h('div',{style:{marginTop:12}},
   progress===undefined&&h('style',null,importProgressAnimation),
   h('div',{role:'progressbar','aria-label':scanning?'兼容性检查进度':'数据导入进度','aria-valuemin':0,'aria-valuemax':100,...(progress!==undefined?{'aria-valuenow':progress}:{}),style:{height:6,overflow:'hidden',borderRadius:999,background:border}},
    h('div',{'data-eduwork-import-indeterminate':progress===undefined?true:undefined,style:{width:progress!==undefined?`${progress}%`:'30%',height:'100%',borderRadius:999,background:accent,transition:progress!==undefined?'width .2s ease':undefined}})),
   h('p',{style:{...note,marginTop:6,fontVariantNumeric:'tabular-nums'}},progress!==undefined?`${scanning?'已检查':'已导入'} ${done} / ${total} · ${progress}%`:scanning?'正在扫描目录…':'正在准备导入…')),
  job?.targetFormat>0&&h('p',{style:note},`来源客户端：${job.sourceVersion||'未标注'}；发现会话格式：${job.formats.map(v=>`v${v}`).join('、')||'未识别'}；本机支持至 v${job.targetFormat}。兼容性以会话格式为准。`),
  job?.message&&(job.state==='error'?h('div',{style:{display:'flex',alignItems:'center',gap:6,marginTop:8}},statusDot(danger),h('p',{role:'alert',style:{margin:0,fontSize:13,lineHeight:1.55,overflowWrap:'anywhere',color:danger}},job.message)):h('p',{role:'status',style:{margin:'8px 0 0',fontSize:13,lineHeight:1.55,overflowWrap:'anywhere'}},job.message)),
  error&&h('div',{style:{display:'flex',alignItems:'center',gap:6,marginTop:8}},statusDot(danger),h('p',{role:'alert',style:{margin:0,fontSize:12,lineHeight:1.55,color:danger,overflowWrap:'anywhere'}},error)),
  job?.issues?.length>0&&h('details',{open:ready,style:{marginTop:10}},h('summary',{style:{cursor:'pointer',fontSize:13}},`无法导入（${job.issues.length} 项）`),h('ul',{style:{margin:'6px 0 0',paddingLeft:18}},...job.issues.map((row,i)=>h('li',{key:i,style:{fontSize:12,lineHeight:1.55,overflowWrap:'anywhere'}},`${row.path}：${row.reason}`)))),
  job?.warnings?.length>0&&h('details',{style:{marginTop:8}},h('summary',{style:{cursor:'pointer',fontSize:13}},`导入说明（${job.warnings.length} 项）`),h('ul',{style:{margin:'6px 0 0',paddingLeft:18}},...job.warnings.map((text,i)=>h('li',{key:i,style:{fontSize:12,lineHeight:1.55,overflowWrap:'anywhere'}},text)))),
  job?.state==='complete'&&h('p',{style:note},'导入记录已保存。完成当前任务后重新打开客户端，即可查看导入的会话。'),
  h('p',{style:note},'已有数据、模型配置和登录信息不变。跨机时，程序目录之外的项目文件需要另外复制。'))
}
