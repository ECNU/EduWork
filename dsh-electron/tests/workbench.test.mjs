import test from 'node:test'
import assert from 'node:assert/strict'
import { startNativeBridge } from '../src/native-vault.mjs'
test('workbench bridge allows only authenticated fixed actions and no renderer-owned paths', async () => {
  const calls=[]
  const bridge=await startNativeBridge({vault:{flush:async()=>{}},
    workbench:async action=>{calls.push(action);return {shell:'electron',phase:'ready',message:'synthetic'}},
    migrationNotice:async (action,target)=>{calls.push([action,target]);return {available:true,dismissed:false}}})
  const {baseURL,token}=bridge.bootstrap.nativeBridge
  const request=(endpoint,body,headers={})=>fetch(baseURL+'/v1/extensions/'+endpoint,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},body:JSON.stringify(body)})
  const call=(body,headers)=>request('workbench',body,headers)
  const notice=(body,headers)=>request('migration-notice',body,headers)
  try {
    assert.equal((await call({action:'status'},{origin:'https://example.org'})).status,403)
    assert.equal((await call({action:'status'},{authorization:'Bearer wrong'})).status,403)
    assert.equal((await call({action:'status',path:'unowned'})).status,400)
    assert.equal((await call({action:'execute'})).status,400)
    assert.equal((await call({action:'status'})).status,200)
    assert.equal((await call({action:'download-content-update'})).status,200)
    assert.equal((await call({action:'restart-content-update'})).status,200)
    assert.equal((await call({action:'download-portable-migration',url:'https://example.test/setup.exe'})).status,400)
    assert.equal((await call({action:'download-portable-migration'})).status,200)
    assert.equal((await call({action:'install-portable-migration'})).status,200)
    assert.equal((await notice({action:'migration-notice-status'},{authorization:'Bearer wrong'})).status,403)
    assert.equal((await notice({action:'migration-notice-status'})).status,200)
    assert.equal((await notice({action:'dismiss-migration-notice'})).status,200)
    for (const target of ['program', 'data', 'legacy']) assert.equal((await notice({action:'open-migration-directory',target})).status,200)
    assert.equal((await notice({action:'open-migration-directory',target:'C:/arbitrary'})).status,400)
    assert.equal((await notice({action:'open-migration-directory',target:'legacy',path:'arbitrary'})).status,400)
    assert.deepEqual(calls,['status','download-content-update','restart-content-update','download-portable-migration','install-portable-migration',
      ['migration-notice-status',undefined],['dismiss-migration-notice',undefined],...['program','data','legacy'].map(target=>['open-migration-directory',target])])
  } finally { await bridge.close() }
})
