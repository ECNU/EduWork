// Exercise the actual shared update UI without touching a user installation.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root=fileURLToPath(new URL('../../..',import.meta.url)),runtime=process.env.EDUWORK_TEST_RUNTIME
assert.ok(runtime,'Set EDUWORK_TEST_RUNTIME')
const req=createRequire(join(runtime,'package.json')),ts=createRequire(join(process.env.EDUWORK_BUILD_TOOLS||join(root,'.cache/client-build-tools'),'package.json'))('typescript')
const {chromium}=req('playwright-core')
const transpile=async file=>ts.transpileModule(await readFile(new URL(`../src/${file}`,import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText
const migration=(await transpile('portable-migration-upgrade.ts')).replace(/^import React from ['"]react['"];?\n/m,'')
const component=(await transpile('updates.ts'))
 .replace(/import React, \{ useEffect, useSyncExternalStore \} from ['"]react['"];?/,'const {useEffect,useSyncExternalStore}=React;')
 .replace(/import \{ createPortal \} from ['"]react-dom['"];?/,'const {createPortal}=ReactDOM;')
assert.doesNotMatch(component,/from ['"]react/)
let policy='stable',state='up_to_date',downloaded=0,scheduled=false,shell='wails'
let content=null,softwareEnabled=true,nativeUI=false,nativeUpdater=false,automaticDownload=false
let nativeDetails={},canToggle=false,failPreviewSwitch=false
const actions=[]
const updateActions=()=>actions.filter(action=>action!=='status')
const server=createServer(async(request,response)=>{
 if(request.url==='/react.js'||request.url==='/react-dom.js') {
  response.setHeader('content-type','text/javascript');response.end(await readFile(join(runtime,'node_modules',request.url==='/react.js'?'react/umd/react.development.js':'react-dom/umd/react-dom.development.js')));return
 }
 if(request.url==='/component.js'){response.setHeader('content-type','text/javascript');response.end(component);return}
 if(request.url==='/portable-migration-upgrade'){response.setHeader('content-type','text/javascript');response.end(migration);return}
 if(request.url.startsWith('/api/')) {
  const action=request.url.slice(5);actions.push(action)
  if(failPreviewSwitch&&action==='use-development-updates'){
   response.writeHead(503,{'content-type':'text/plain; charset=utf-8'})
   response.end('预览渠道未保存');return
  }
  if(action.startsWith('use-')){policy=action==='use-development-updates'?'development':'stable';state='idle'}
  if(action==='check-updates'&&softwareEnabled)state='available'
  if(action==='download-content-update')content={...content,state:'downloading',downloadedBytes:512}
  if(action==='restart-content-update')content={...content,state:'current',configurationRevision:2,skillsRevision:3}
  if(action==='download-update'){state='downloading';downloaded=524288}
  if(action==='enable-automatic-download')automaticDownload=true
  if(action==='disable-automatic-download')automaticDownload=false
  if(action==='enable-software-updates'){softwareEnabled=true;state='up_to_date'}
  if(action==='disable-software-updates'){softwareEnabled=false;state='disabled'}
  if(action==='test-complete')state='ready'
  if(action==='schedule-update')scheduled=true
  if(action==='install-update')state='applying'
  response.setHeader('content-type','application/json');response.end(JSON.stringify({version:'0.3.5-dev.20260912.1',shell,phase:state,update:{nativeUI,nativeUpdater,...(canToggle?{canToggle:true,userEnabled:softwareEnabled}:{}),...(nativeUI||nativeUpdater?{automaticDownload,installOnQuit:automaticDownload&&state==='ready'}:{}),policies:['stable','development'],state,policy,enabled:softwareEnabled,latestVersion:'0.3.5',downloadedBytes:downloaded,totalBytes:1048576,installOnNextStart:scheduled,...nativeDetails},contentUpdate:content}));return
 }
 response.setHeader('content-type','text/html');response.end(`<html><meta charset="utf-8"><body style="font:14px system-ui;margin:40px;max-width:600px"><div id="root"></div><script src="/react.js"></script><script src="/react-dom.js"></script><script type="module">
 import {createUpdateController,UpdatePanel,UpdateFooter} from '/component.js'
 const controller=createUpdateController(async action=>{
  const response=await fetch('/api/'+action)
  if(!response.ok)throw new Error(await response.text())
  return response.json()
 })
 window.refreshStatus=controller.retry
 ReactDOM.createRoot(document.querySelector('#root')).render(React.createElement(React.Fragment,null,
  React.createElement(UpdatePanel,{controller,settings:location.search==='?about'}),React.createElement(UpdateFooter,{controller})))
 </script></body></html>`)
})
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));let browser
try {
 browser=await chromium.launch({channel:'msedge',headless:true})
 const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message))
 const url=`http://127.0.0.1:${server.address().port}`
 const evidence=join(root,'dist/update-layout-20260912');await mkdir(evidence,{recursive:true})
 await page.goto(url);await page.getByText('当前已是最新版本',{exact:true}).waitFor()
 assert.equal(await page.locator('select').count(),0)
 assert.equal(await page.getByText(/下载期间可以继续对话/).count(),0)
 const title=await page.getByText('自动更新',{exact:true}).boundingBox(),check=await page.getByRole('button',{name:'检查更新',exact:true}).boundingBox()
 assert.ok(check.x>title.x&&Math.abs(check.y-title.y)<2,'Check action belongs on the title row')
 await page.screenshot({path:join(evidence,'up-to-date.png')})
 const preview=page.getByRole('radio',{name:'开发预览版',exact:true})
 const confirm=page.getByRole('alertdialog',{name:'切换到开发预览版？',exact:true})
 const accept=confirm.getByRole('button',{name:'切换到开发预览版',exact:true})
 const cancel=confirm.getByRole('button',{name:'取消',exact:true})
 const waitForChannel=label=>page.waitForFunction(value=>{
  const active=document.querySelector('[role="radio"][aria-checked="true"]')
  return active?.textContent===value&&active.getAttribute('aria-disabled')==='false'
 },label)
 const verifyConfirmation=async()=>{
  await confirm.waitFor()
  assert.ok(await confirm.evaluate(el=>el.matches('dialog:modal')&&!!el.getAttribute('aria-labelledby')))
  assert.ok(await cancel.evaluate(el=>el===document.activeElement),'The safe choice must receive focus')
  await confirm.getByText('可以提前体验新功能，但可能遇到闪退或功能异常。已启用的配置和技能更新也会跟随切换。切回公测稳定版不会自动降级。',{exact:true}).waitFor()
 }
 // The About control and the footer share the same opt-in. Status polling
 // is allowed during confirmation, but must not write or trigger a check.
 await page.goto(url+'?about')
 await page.getByText('更新设置',{exact:true}).waitFor()
 for(const dismiss of [()=>cancel.click(),()=>confirm.getByRole('button',{name:/关闭/}).click(),()=>page.keyboard.press('Enter')]){
  await preview.click();await verifyConfirmation()
  await dismiss();await confirm.waitFor({state:'hidden'})
  await waitForChannel('公测稳定版')
  assert.deepEqual(updateActions(),[])
 }
 await preview.click();await verifyConfirmation()
 await page.screenshot({path:join(evidence,'about-preview-confirmation.png')})
 nativeDetails={busy:true}
 await page.evaluate(()=>window.refreshStatus())
 await page.waitForFunction(()=>document.querySelector('[role="radio"]')?.getAttribute('aria-disabled')==='true')
 if(await confirm.isVisible()){
  assert.equal(await accept.isDisabled(),true)
  await page.keyboard.press('Escape')
 }
 await confirm.waitFor({state:'hidden'})
 nativeDetails={};await page.evaluate(()=>window.refreshStatus())
 await waitForChannel('公测稳定版')
 assert.deepEqual(updateActions(),[])
 failPreviewSwitch=true
 await preview.click();await verifyConfirmation()
 await accept.click()
 await page.getByText('预览渠道未保存',{exact:true}).waitFor()
 await waitForChannel('公测稳定版')
 assert.deepEqual(updateActions(),['use-development-updates'])
 failPreviewSwitch=false
 const beforeSwitch=updateActions().length
 await preview.click();await verifyConfirmation()
 await accept.evaluate(button=>{button.click();button.click()})
 await waitForChannel('开发预览版')
 assert.equal(policy,'development')
 assert.deepEqual(updateActions().slice(beforeSwitch),['use-development-updates','check-updates'])
 await page.goto(url);await preview.waitFor()
 assert.equal(await preview.getAttribute('aria-checked'),'true')
 const beforeKeyboard=updateActions().length
 // The 0.2 button switch remains keyboard accessible and follows the global theme.
 await preview.focus();await page.keyboard.press('ArrowLeft')
 await waitForChannel('公测稳定版')
 assert.equal(await confirm.isVisible(),false)
 assert.deepEqual(updateActions().slice(beforeKeyboard),['use-stable-updates','check-updates'])
 await page.getByRole('radio',{name:'公测稳定版',exact:true}).focus()
 await page.keyboard.press('ArrowRight')
 await verifyConfirmation()
 assert.equal(policy,'stable')
 await accept.focus();await page.keyboard.press('Enter')
 await waitForChannel('开发预览版')
 assert.deepEqual(updateActions().slice(beforeKeyboard),['use-stable-updates','check-updates','use-development-updates','check-updates'])
 await page.evaluate(()=>document.documentElement.style.setProperty('--dsw-alias-state-business-primary','#3575ef'))
 assert.equal(await page.getByRole('radio',{name:'开发预览版',exact:true}).evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(53, 117, 239)')
 const pill=page.locator('[data-eduwork-update-entry]');assert.equal(await pill.innerText(),'软件更新')
 await pill.click();await page.getByRole('dialog',{name:'更新',exact:true}).getByRole('button',{name:'下载更新',exact:true}).click();await page.keyboard.press('Escape');await page.getByLabel('更新下载进度').waitFor()
 await page.waitForFunction(()=>document.querySelector('[aria-label="更新下载进度"]')?.getAttribute('aria-valuenow')==='50')
 assert.equal(await page.getByLabel('更新下载进度').getAttribute('aria-valuenow'),'50')
 assert.equal(await page.getByRole('radio',{name:'开发预览版',exact:true}).isDisabled(),true)
 await page.screenshot({path:join(evidence,'download-blue.png')})
 await page.evaluate(()=>document.documentElement.style.setProperty('--dsw-alias-state-business-primary','#9f2636'))
 assert.equal(await page.getByRole('radio',{name:'开发预览版',exact:true}).evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(159, 38, 54)')
 await page.screenshot({path:join(evidence,'download-red.png')})
 await page.reload();await page.getByLabel('更新下载进度').waitFor()
 assert.equal(await page.getByLabel('更新下载进度').getAttribute('aria-valuenow'),'50')
 await page.evaluate(()=>window.dispatchEvent(new Event('eduwork:open-updates')))
 const dialog=page.getByRole('dialog',{name:'更新',exact:true});await dialog.waitFor()
 assert.equal(await dialog.getByLabel('更新下载进度').getAttribute('aria-valuenow'),'50')
 await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'})
 assert.equal(await page.getByLabel('更新下载进度').getAttribute('aria-valuenow'),'50')
 await fetch(url+'/api/test-complete');await page.waitForFunction(()=>document.querySelector('[data-eduwork-update-entry]')?.textContent==='重启更新')
 assert.equal(await page.getByRole('radio',{name:'开发预览版',exact:true}).isDisabled(),true)
 await page.screenshot({path:join(evidence,'ready.png')})
 await page.getByRole('button',{name:'下次启动时安装',exact:true}).click()
 await page.getByText(/已校验，将在下次启动时安装/).waitFor();assert.equal(scheduled,true)
 assert.equal(await page.getByRole('button',{name:'下次启动时安装',exact:true}).count(),0)
 // Content-only updates use the same entry even when software updating is disabled.
 softwareEnabled=false;state='up_to_date';content={enabled:true,configuration:true,skills:true,policy:'development',state:'available',configurationRevision:1,skillsRevision:0,latestRevision:2,totalBytes:1024,downloadedBytes:0}
 await page.reload();await page.getByText('发现内容更新 r2 · 1 KB',{exact:true}).waitFor()
 await pill.click();await dialog.waitFor()
 await dialog.getByRole('button',{name:'下载内容更新',exact:true}).click()
 await dialog.getByLabel('内容下载进度').waitFor()
 assert.equal(await dialog.getByLabel('内容下载进度').getAttribute('aria-valuenow'),'50')
 await page.keyboard.press('Escape');await page.reload()
 await page.getByLabel('内容下载进度').waitFor()
 assert.equal(await page.getByLabel('内容下载进度').getAttribute('aria-valuenow'),'50')
 content={...content,state:'ready',downloadedBytes:1024}
 await page.getByText('已下载并校验，下次启动生效。',{exact:true}).waitFor()
 assert.equal(await pill.innerText(),'内容待生效')
 await pill.click();await dialog.waitFor();await page.screenshot({path:join(evidence,'content-ready.png')})
 await dialog.getByRole('button',{name:'重启使内容生效',exact:true}).click()
 await dialog.getByText('配置 r2 · 技能 r3',{exact:true}).waitFor()
 assert.ok(actions.includes('restart-content-update'))
 await page.keyboard.press('Escape')
 nativeUI=false;nativeUpdater=true;softwareEnabled=true;state='up_to_date';content={...content,state:'available',latestRevision:4}
 await page.reload();await page.getByText('macOS 应用更新',{exact:true}).waitFor()
 await page.getByText('配置与技能更新',{exact:true}).waitFor()
 await page.getByRole('button',{name:'下载内容更新',exact:true}).click()
 await page.getByLabel('内容下载进度').waitFor()
 content={...content,state:'current'};await page.reload()
 await page.getByRole('radio',{name:'公测稳定版',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('[role=radio][aria-checked=true]')?.textContent==='公测稳定版')
 // Native downloads stay inside the shared panel, with no second updater UI.
 await page.waitForFunction(()=>document.querySelector('[data-eduwork-update-entry]')?.textContent==='软件更新')
 await pill.click();await dialog.waitFor()
 assert.equal(await dialog.getByText(/^发现新版本 /).count(),1)
 await dialog.getByRole('button',{name:'下载更新',exact:true}).click()
 await dialog.getByLabel('更新下载进度').waitFor()
 assert.equal(await dialog.isVisible(),true)
 await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'})
 await page.screenshot({path:join(evidence,'mac-software-and-content.png')})
 nativeUI=false;nativeUpdater=true;state='up_to_date';await page.reload()
 const automatic=page.getByRole('checkbox',{name:/自动下载，退出时安装/})
 await automatic.click()
 await page.waitForFunction(()=>document.querySelector('input[type="checkbox"]')?.checked===true)
 await page.reload();await automatic.waitFor();assert.equal(await automatic.isChecked(),true)
 state='ready';await page.reload()
 await page.getByText(/将在退出应用时安装/).waitFor()
 assert.equal(await page.getByRole('button',{name:'下次启动时安装',exact:true}).count(),0)
 assert.equal(await automatic.isDisabled(),true)
 assert.equal(await pill.innerText(),'退出时更新')
 await page.screenshot({path:join(evidence,'mac-ready-on-quit.png')})
 // Unknown length and extraction must not claim that we are still connecting.
 state='downloading';nativeDetails={totalBytes:0,downloadStage:'downloading'};await page.reload()
 await page.getByText('后台下载中…',{exact:true}).waitFor()
 assert.equal(await page.getByLabel('更新下载进度').getAttribute('aria-valuenow'),null)
 nativeDetails={totalBytes:1048576,downloadStage:'extracting'};await page.reload()
 await page.getByText('正在解包并校验',{exact:true}).waitFor()
 assert.equal(await page.getByLabel('更新下载进度').getAttribute('aria-valuenow'),null)
 // A Windows delta reports its check of the installed files, not a finished download.
 nativeDetails={totalBytes:1048576,downloadStage:'verifying',checkedFiles:3,totalFiles:4};await page.reload()
 await page.getByText('正在校验本机文件',{exact:true}).waitFor()
 await page.getByText('已检查 3 / 4 个 · 75%',{exact:true}).waitFor()
 assert.equal(await page.getByLabel('本机文件校验进度').getAttribute('aria-valuenow'),'75')
 assert.equal(await pill.innerText(),'校验 75%')
 state='error';nativeDetails={releaseNotesURL:'https://example.org/notes',error:'此更新需要前往发行页面查看说明。'};await page.reload()
 await page.getByRole('link',{name:'查看发行说明'}).waitFor()
 assert.equal(await page.getByRole('link',{name:'查看发行说明'}).getAttribute('href'),'https://example.org/notes')
 assert.equal(await page.getByRole('button',{name:'下载更新',exact:true}).count(),0)
 // The actual React control works by keyboard; only the backend is synthetic.
 canToggle=true;softwareEnabled=true;nativeUI=false;nativeUpdater=false;state='up_to_date';scheduled=false;nativeDetails={};content=null
 await page.reload()
 const software=page.getByRole('checkbox',{name:'启用软件更新',exact:false})
 await software.waitFor();assert.equal(await software.isChecked(),true)
 await software.focus();await page.keyboard.press('Space')
 await page.getByText('软件更新已关闭。',{exact:true}).waitFor()
 await page.reload();await software.waitFor();assert.equal(await software.isChecked(),false)
 assert.equal(await page.getByRole('button',{name:'检查更新',exact:true}).isDisabled(),true)
 assert.equal(await page.getByRole('radiogroup',{name:'更新渠道'}).count(),1)
 content={enabled:true,state:'current',configuration:true,configurationRevision:8}
 await page.reload();await page.getByRole('button',{name:'检查内容更新'}).waitFor()
 assert.equal(await page.getByRole('button',{name:'检查内容更新'}).isEnabled(),true)
 await page.screenshot({path:join(evidence,'software-disabled-content-enabled.png')})
 await software.focus();await page.keyboard.press('Space')
 await page.getByText('当前已是最新版本',{exact:true}).waitFor()
 await page.waitForFunction(()=>!document.querySelector('input[type="checkbox"]').disabled)
 await page.screenshot({path:join(evidence,'software-enabled.png')})
 nativeDetails={busy:true};await page.reload();await software.waitFor();assert.equal(await software.isDisabled(),true)
 nativeDetails={installOnQuit:true};await page.reload();await software.waitFor();assert.equal(await software.isDisabled(),true)
 shell='wails';state='ready';nativeDetails={canSchedule:false};await page.reload()
 assert.equal(await page.getByRole('button',{name:'下次启动时安装',exact:true}).count(),0)
 assert.ok(actions.includes('disable-software-updates')&&actions.includes('enable-software-updates'))
 // Native Electron carrier: software reminders belong to the official
 // indicator/badge; the footer only carries configuration/Skills content.
 await page.close()
 shell='electron';softwareEnabled=true;state='available';nativeDetails={};canToggle=false;nativeUI=false;nativeUpdater=false;scheduled=false
 content={enabled:true,configuration:true,skills:true,policy:'stable',state:'available',configurationRevision:3,skillsRevision:4,latestRevision:6,totalBytes:2048,downloadedBytes:0}
 const desktop=await browser.newPage(),desktopErrors=[];desktop.on('pageerror',e=>desktopErrors.push(e.message))
 await desktop.addInitScript(()=>{window.dshDesktop={protocolVersion:1}})
 await desktop.goto(url)
 const desktopPill=desktop.locator('[data-eduwork-update-entry]')
 await desktopPill.waitFor()
 assert.equal(await desktopPill.innerText(),'内容更新')
 assert.equal(await desktopPill.getAttribute('aria-label'),'查看内容更新')
 assert.equal(await desktopPill.getAttribute('title'),'配置与技能更新')
 assert.equal(await desktopPill.getAttribute('data-chatecnu-update-prompt'),'available')
 const pillTheme=async (accent,bg,fg)=>desktopPill.evaluate((button,[accent,bg,fg])=>{
  document.documentElement.style.cssText='--dsw-alias-state-business-primary:'+accent+';--dsw-alias-bg-layer-1:'+bg+';--dsw-alias-label-primary:'+fg
  const style=getComputedStyle(button)
  const ctx=document.createElement('canvas').getContext('2d')
  const luminance=color=>{
   ctx.fillStyle=color;ctx.fillRect(0,0,1,1)
   const [r,g,b]=Array.from(ctx.getImageData(0,0,1,1).data,v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
   return 0.2126*r+0.7152*g+0.0722*b
  }
  const [low,high]=[luminance(style.backgroundColor),luminance(style.color)].sort((a,b)=>a-b)
  return {background:style.backgroundColor,contrast:(high+0.05)/(low+0.05)}
 },[accent,bg,fg])
 const light=await pillTheme('#3575ef','#fff','#222')
 const themed=await pillTheme('#9f2636','#fff','#222')
 const dark=await pillTheme('#7aaaff','#232324','#f5f5f5')
 assert.notEqual(light.background,themed.background)
 for(const entry of [light,themed,dark])assert.ok(entry.contrast>=4.5,'Footer content reminder must be readable')
 await desktopPill.click()
 const desktopDialog=desktop.getByRole('dialog',{name:'更新',exact:true});await desktopDialog.waitFor()
 assert.equal(await desktopDialog.getByText('自动更新',{exact:true}).count(),1)
 assert.equal(await desktopDialog.getByRole('button',{name:'下载内容更新',exact:true}).count(),1)
 await desktop.waitForFunction(()=>document.activeElement?.matches('[data-update-close]'))
 await desktop.keyboard.press('Shift+Tab')
 assert.equal(await desktop.evaluate(()=>document.activeElement?.textContent),'下载内容更新')
 await desktop.keyboard.press('Tab')
 assert.ok(await desktop.evaluate(()=>document.activeElement?.matches('[data-update-close]')))
 const nested=desktop.getByRole('alertdialog',{name:'切换到开发预览版？',exact:true})
 const prior=updateActions()
 await desktopDialog.getByRole('radio',{name:'开发预览版',exact:true}).click()
 await nested.waitFor()
 await desktop.keyboard.press('Escape');await nested.waitFor({state:'hidden'})
 assert.equal(await desktopDialog.isVisible(),true,'Escape dismisses only the nested confirmation')
 assert.equal(await desktopDialog.getByRole('radio',{name:'公测稳定版',exact:true}).getAttribute('aria-checked'),'true')
 assert.deepEqual(updateActions(),prior)
 await desktop.evaluate(()=>{window.dispatchEvent(new Event('eduwork:open-updates'));window.dispatchEvent(new Event('eduwork:open-updates'))})
 assert.equal(await desktop.getByRole('dialog').count(),1)
 await desktopDialog.getByRole('button',{name:'关闭更新面板'}).click();await desktopDialog.waitFor({state:'detached'})
 assert.equal(await desktop.evaluate(()=>document.activeElement?.getAttribute('data-eduwork-update-entry')),'true')
 await desktopPill.click();await desktopDialog.waitFor()
 await desktop.keyboard.press('Escape');await desktopDialog.waitFor({state:'detached'})
 assert.equal(await desktop.evaluate(()=>document.activeElement?.getAttribute('data-eduwork-update-entry')),'true')
 // During verification even Escape must respect the close guard. Here no
 // other control is focusable, so Tab stays on the dialog itself.
 content=null;state='verifying';nativeDetails={policies:['stable']}
 await desktop.reload()
 await desktop.getByLabel('安装包校验进度').waitFor()
 await desktop.evaluate(()=>window.dispatchEvent(new Event('eduwork:open-updates')))
 await desktopDialog.waitFor()
 assert.equal(await desktopDialog.getByRole('button',{name:'关闭更新面板'}).isDisabled(),true)
 for(const key of ['Tab','Shift+Tab','Escape']){
  await desktop.keyboard.press(key)
  assert.equal(await desktop.evaluate(()=>document.activeElement?.getAttribute('role')),'dialog')
 }
 await fetch(url+'/api/test-complete')
 await desktopDialog.getByRole('button',{name:'立即重启更新'}).waitFor()
 await desktop.keyboard.press('Tab')
 assert.ok(await desktop.evaluate(()=>document.activeElement?.matches('[data-update-close]')))
 await desktop.keyboard.press('Escape');await desktopDialog.waitFor({state:'detached'})
 state='available';nativeDetails={}
 // Software-only updates must not duplicate the official reminder in the footer.
 content=null
 await desktop.reload();await desktop.waitForTimeout(120)
 assert.equal(await desktopPill.count(),0)
 assert.equal(await desktop.getByRole('dialog').count(),0)
 // Content-ready and content-downloading remain content-specific footer entries.
 content={enabled:true,configuration:true,skills:true,policy:'stable',state:'ready',configurationRevision:5,skillsRevision:6,downloadedBytes:2048,totalBytes:2048}
 await desktop.reload();await desktopPill.waitFor()
 assert.equal(await desktopPill.innerText(),'内容待生效')
 await desktopPill.click();await desktopDialog.waitFor()
 assert.equal(await desktopDialog.getByRole('button',{name:'重启使内容生效',exact:true}).count(),1)
 await desktop.keyboard.press('Escape');await desktopDialog.waitFor({state:'detached'})
 content={enabled:true,configuration:true,skills:true,policy:'stable',state:'downloading',configurationRevision:5,skillsRevision:6,downloadedBytes:1024,totalBytes:2048}
 await desktop.reload();await desktopPill.waitFor()
 assert.equal(await desktopPill.innerText(),'内容 50%')
 // A failed source must not mask a usable update from the other source.
 const configuration={enabled:true,configuration:true,configurationRevision:12,state:'error',message:'配置签名校验失败'}
 const skills={enabled:true,skills:true,skillsRevision:1,state:'available',latestRevision:3,totalBytes:2048}
 content={enabled:true,configuration:true,skills:true,state:'available',components:{configuration,skills}}
 await desktop.goto(url+'?about')
 const split=desktop.locator('[data-eduwork-content-update]')
 await split.getByText('技能 r1 · 发现更新包 r3 · 2 KB',{exact:true}).waitFor()
 assert.equal(await split.getByRole('alert').innerText(),'配置 r12 · 配置签名校验失败')
 assert.equal(await split.getByRole('button').count(),1)
 assert.equal(await split.getByRole('button',{name:'下载内容更新',exact:true}).isEnabled(),true)
 skills.state=content.state='ready'
 await desktop.evaluate(()=>window.refreshStatus())
 await split.getByRole('button',{name:'重启使内容生效',exact:true}).waitFor()
 assert.equal(await split.getByRole('button').count(),1)
 assert.equal(await split.getByRole('alert').innerText(),'配置 r12 · 配置签名校验失败')
 assert.doesNotMatch(await split.innerText(),/undefined|NaN/)
 assert.deepEqual(desktopErrors,[])
 await desktop.close()
 assert.deepEqual(errors,[])
 await writeFile(join(evidence,'update-browser.json'),JSON.stringify({passed:true,sourceLayout:'0.2.0 / d8691cb UpdateSettings',channelSwitch:true,keyboardSwitch:true,previewConfirmation:true,themes:['blue','red'],persisted:true,focusTrap:true,footerContrast:[light,themed,dark],downloadProgress:50,progressAfterReloadAndModalClose:true,scheduleNextStart:true,channelLockedDuringDownload:true,contentOnlyFooter:true,actions:updateActions(),errors},null,2))
 console.log('Shared update UI acceptance passed')
} finally {await browser?.close();await new Promise(ok=>server.close(ok))}
