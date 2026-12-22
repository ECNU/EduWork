import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {packages} from '../scripts/packages/catalog.mjs'
import {candidate} from '../scripts/dsh030/check.mjs'
import {pinnedDshDirectory,pinnedDshContract} from '../scripts/pinned-dsh-contract.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
const runtime=process.env.EDUWORK_TEST_RUNTIME

test('published product plugins retain required DSH peers even when disabled by default', {skip:!runtime}, async()=>{
  const require=createRequire(join(runtime,'package.json'))
  const {satisfies}=require('semver')
  const read=async path=>JSON.parse(await readFile(path,'utf8'))
  const dependencies=await read(join(pinnedDshDirectory,'source-probe/package-lock.json'))
  const host=await read(join(runtime,'.chatecnu-dsh-npm-install-lock.json'))
  const extras=await read(join(pinnedDshDirectory,'desktop-extras.json'))
  for(const name of Object.keys(dependencies.packages[''].dependencies).filter(name=>name.startsWith('@eduwork/'))){
    const manifest=dependencies.packages['node_modules/'+name]
    for(const [peer,range] of Object.entries(manifest.peerDependencies??{})){
      if(!peer.startsWith('@deepseek-ai/')||manifest.peerDependenciesMeta?.[peer]?.optional)continue
      const supplied=dependencies.packages[`node_modules/${name}/node_modules/${peer}`]
        ??host.packages['node_modules/'+peer]??dependencies.packages['node_modules/'+peer]??extras.find(pkg=>pkg.name===peer)
      assert.ok(supplied,`${name} is missing required DSH provider ${peer}`)
      assert.ok(satisfies(supplied.version,range),`${name} rejects locked ${peer}@${supplied.version}`)
    }
  }
})
test('independent plugins accept every declared peer supplied by the selected Host', {skip:!runtime}, async()=>{
  const require=createRequire(join(runtime,'package.json'))
  const {satisfies}=require('semver')
  const desktop=JSON.parse(await readFile(join(pinnedDshDirectory,'source-probe/package-lock.json'),'utf8'))
  const development=JSON.parse(await readFile(join(candidate,'LOCK.json'),'utf8'))
  let checked=0
  for(const {directory,name:plugin} of packages){
    let manifest=JSON.parse(await readFile(join(root,directory,'package.json'),'utf8'))
    // A package targeting the development Host must leave the desktop with
    // a pinned npm package. Check its optional peers too when supplied here.
    const target=manifest.engines?.dsh
    if(target!==undefined&&!satisfies(pinnedDshContract.packageVersion,target)){
      assert.ok(satisfies(development.packageVersion,target),plugin+' rejects both Hosts')
      assert.equal(manifest.name,plugin)
      manifest=desktop.packages['node_modules/'+plugin]
      assert.ok(manifest?.integrity,plugin+' has no locked desktop package')
      assert.equal(manifest.version,desktop.packages[''].dependencies[plugin])
      assert.ok(!manifest.engines?.dsh||satisfies(pinnedDshContract.packageVersion,manifest.engines.dsh))
    }
    for(const [name,range] of Object.entries(manifest.peerDependencies??{})){
      const hostPackage=await readFile(join(runtime,'node_modules',name,'package.json'),'utf8').then(JSON.parse).catch(error=>{
        if(error.code==='ENOENT')return undefined
        throw error
      })
      // Packages not shipped by the Runtime (e.g. optional Codex/ACP providers)
      // are qualified with their product assembly, rather than invented here.
      if(!hostPackage)continue
      assert.ok(satisfies(hostPackage.version,range),`${plugin} rejects Host ${name}@${hostPackage.version}: ${range}`)
      checked++
    }
  }
  assert.ok(checked>30,'Expected an installed Host with actual shared dependencies')
})
