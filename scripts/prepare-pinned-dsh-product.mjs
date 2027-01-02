// Add release metadata and optional edition extensions without changing npm packages.
import assert from 'node:assert/strict'
import { cp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parse } from '../dsh-host/vendor/jsonc-parser/parser.js'
import { parseUserConfig } from '../dsh-host/user-config.mjs'
import { documentConfiguration } from '../dsh-host/configuration-documentation.mjs'
import { readPublisherBootstrap } from '../dsh-host/publisher-bootstrap.mjs'
import { desktopVersion } from './desktop-build-plan.mjs'
import { editionPluginPeers, isDsh030NpmDesktop, isDsh030Runtime, isDsh040NpmDesktop, hasDsh040ProductHost } from '../dsh-host/dsh-compatibility.mjs'
import { loadDistributionBundleLayers, mergeDistributionConfigPatches } from './distribution-config-patches.mjs'
import { pinnedDistribution } from './pinned-distribution.mjs'
import { copyDshBundledSkills, resolveDshSkillChild } from './lib/dsh-skills.mjs'
import { verifyPublishedPackageFiles } from './published-package-inputs.mjs'
import { editionClientExternals } from './lib/edition-client.mjs'

const { values } = parseArgs({ options: Object.fromEntries(['product','edition','version','publisher-descriptors','channel','runtime-lock','dsh030-compiler'].map(key=>[key,{type:'string'}])) })
for(const key of ['product','version']) if(!values[key]) throw Error('Missing --'+key)
const release=desktopVersion(values.version), stable=!release.prerelease
if(values.channel && values.channel!==release.channel) throw Error('Version does not match the explicit source build channel')
const product=resolve(values.product)
const read=async file=>JSON.parse(await readFile(file,'utf8'))
const save=async(file,value)=>writeFile(file,JSON.stringify(value,null,2)+'\n')
const identity=await read(join(product,'assembly.json'))
assert.equal(identity.pluginMode,'npm')
assert.ok(identity.publishedPackageFiles, 'Missing published package byte receipt')
const recipe=await read(new URL('../config/desktop-build.json',import.meta.url))
const runtimeLock=await read(values['runtime-lock']??new URL('../'+recipe.sourceLock,import.meta.url))
assert.equal(identity.dshVersion,runtimeLock.packageVersion)
assert.equal(identity.dshCommit,runtimeLock.commit)
assert.notEqual(identity.sourceAlpha,true,'Prepare each source Alpha only once')
const preview040 = /^0\.4\./.test(identity.dshVersion)
if(preview040){
  // Reject incomplete trial assemblies before changing configuration or copying files.
  assert(!values.edition && /-dev\./.test(values.version) && hasDsh040ProductHost(identity),
    'Expected a locked public 0.4 dev product')
  assert.equal(runtimeLock.runtime.npm.packageLockSHA256,identity.packageLockSHA256)
  const remote='@eduwork/dsh-remote-access'
  assert(identity.externalPackages.some(pkg=>pkg.name===remote) && identity.bundles?.includes(remote)
    && !identity.excludedOptionalBundles?.includes(remote),'The 0.4 desktop preview requires remote access')
}
const resources=join(product,'resources/desktop')
const generic=preview040 ? (await import('./dsh040/source-composition.mjs')).sourceDistribution040()
  : pinnedDistribution(await read(new URL('../config/distributions/generic.json',import.meta.url)))
generic.packages=generic.packages.map(name=>name==='@shlv/dsh-literature'?'@eduwork/dsh-literature':name)
const pluginNames=[...new Set(generic.plugins.map(plugin=>plugin.name.replace(/\/search-auto$/, ''))) ]
if(values.edition){
  const edition=resolve(values.edition), distribution=await read(join(edition,'edition/distribution.json'))
  assert.deepEqual([...(identity.excludedOptionalBundles??[])].sort(), [...(distribution.excludedOptionalBundles??[])].sort(),
    'Edition optional bundle selection differs from assembly; pass --edition during source product assembly')
  const require=createRequire(join(product,'d/package.json'))
  const runtime=await read(join(product,'d/package.json'))
  let composition=await read(join(product,'composition.json'))
  const entries=[]
  for(const plugin of distribution.plugins){
    const destination=join(product,'d/node_modules',plugin.name)
    assert.ok(!identity.externalPackages.some(item=>item.name===plugin.name), `Edition cannot overwrite a published package: ${plugin.name}`)
    const source=join(edition,plugin.source)
    const manifest=await read(join(source,'package.json'))
    assert.equal(manifest.name,plugin.name,'Edition package name must match its declared entry')
    manifest.peerDependencies=editionPluginPeers(manifest,identity)
    await cp(source,destination,{recursive:true})
    manifest.private=true
    await save(join(destination,'package.json'),manifest)
    runtime.dependencies[plugin.name]=manifest.version
    entries.push({id:plugin.id,name:plugin.name,config:plugin.config??{}})
    if(manifest.dsh?.client && await access(join(destination,'src/client.ts')).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error})) {
      assert(values['dsh030-compiler'], 'Edition client builds require the pinned desktop compiler')
      const {build}=createRequire(join(resolve(values['dsh030-compiler']),'package.json'))('esbuild')
      await build({absWorkingDir:destination,entryPoints:['src/client.ts'],outfile:'lib/client.js',bundle:true,platform:'browser',format:'cjs',target:'es2022',minify:true,
      nodePaths:[join(product,'d/node_modules')],external:editionClientExternals(manifest),
      banner:{js:`window.__ModuleLoader__.load({id:${JSON.stringify(plugin.name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;`},footer:{js:'return module.exports;}});'}})
    }
  }
  const boot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
  const lowerLayers=await loadDistributionBundleLayers(join(product,'d'),identity.bundles,boot)
  composition=mergeDistributionConfigPatches([...composition,{insert:entries}],
    [...distribution.patches??[],{id:'eduwork-brand-settings',config:distribution.brand}],boot.composeEntries,lowerLayers)
  // Retired edition tools stay disabled above saved activation preferences,
  // including on the official profile reload. Keep this separate from defaults.
  const retired=distribution.retiredPluginIds??[]
  assert.ok(Array.isArray(retired)&&retired.every(id=>typeof id==='string'&&/^[a-z][a-z0-9-]*$/.test(id)))
  if(retired.length){
    const policyFile=join(product,'d/node_modules/@deepseek-ai/dsh-desktop-host/lib/distribution-policy.patch.json')
    const enforced=await read(policyFile)
    await save(policyFile,[...enforced,...new Set(retired).values()].map(row=>typeof row==='string'?{id:row,disabled:true}:row))
  }
  Object.assign(identity,{distribution:distribution.id,brand:distribution.brand,capabilities:distribution.capabilities,
    editionCommit:execFileSync('git',['rev-parse','HEAD'],{cwd:edition,encoding:'utf8',windowsHide:true}).trim(),sourcePackages:[...identity.sourcePackages,...entries.map(entry=>entry.name)]})
  const skillRoot=join(product,'skills')
  for(const skill of distribution.skills??[]){
    if(skill.replace!==true) continue
    assert.equal(generic.skills.filter(coreSkill=>coreSkill.name===skill.name).length,1,
      `Skill replacement must select one core skill: ${skill.name}`)
    await rm(resolveDshSkillChild(skillRoot,skill.name),{recursive:true,force:true})
  }
  await copyDshBundledSkills({repository:edition,packageRoot:join(product,'d/node_modules'),skillRoot,skills:distribution.skills??[]})
  for(const resource of distribution.resources){
    assert.equal(resource.root,'edition')
    await mkdir(resolve(product,'resources',resource.target,'..'),{recursive:true})
    await cp(join(edition,resource.source),join(product,'resources',resource.target),{recursive:true})
  }
  pluginNames.push(...entries.map(entry=>entry.name))
  await save(join(product,'d/package.json'),runtime)
  await save(join(product,'composition.json'),composition)
}
const configuration=parse(await readFile(join(resources,'eduwork.jsonc'),'utf8'))
// Generic products have user-owned configuration and no publisher descriptor.
const policy=await read(join(resources,'configuration-policy.json')).catch(error=>{
  if(error.code!=='ENOENT') throw error
  return {schemaVersion:1,ownership:'user'}
})
assert.equal(policy.schemaVersion,1)
assert.ok(['user','publisher'].includes(policy.ownership),'Unknown configuration ownership')
if(policy.ownership==='publisher'){
  if(!values['publisher-descriptors']) throw Error('Publisher Alpha needs explicit compatible configuration descriptors')
  for(const name of ['publisher-bootstrap.json','publisher-bootstrap.darwin.json'])
    await cp(join(resolve(values['publisher-descriptors']),name),join(resources,name))
}
function noCredentials(value){if(!value||typeof value!=='object')return;for(const[key,item]of Object.entries(value)){
  if(/^(?:apiKey|accessToken|refreshToken|idToken|clientSecret|password|secret|token)$/i.test(key)) throw Error('Credential field in alpha template: '+key)
  noCredentials(item)
}}
noCredentials(configuration)
// Release channels select versions; the user's desktop setting controls updates.
configuration.updates={...configuration.updates,defaultPolicy:release.channel,...(policy.ownership==='user'?{provider:'github',repository:'ECNU/EduWork'}:{})}
const body=documentConfiguration(JSON.stringify(configuration,null,2)+'\n')
parseUserConfig(join(resources,'eduwork.jsonc'),body)
await writeFile(join(resources,'eduwork.jsonc'),body)
// Preserve trusted publisher sources for both software and signed configuration.
for(const platform of ['win32','darwin']) await readPublisherBootstrap({ownership:policy.ownership,product,platform})
identity.localPlugins={};identity.managedPackages={}
for(const name of pluginNames) identity.localPlugins[name]={version:(await read(join(product,'d/node_modules',name,'package.json'))).version,source:true}
for(const name of generic.packages) identity.managedPackages[name]={version:(await read(join(product,'d/node_modules',name,'package.json'))).version,source:identity.sourcePackages.includes(name)}
await verifyPublishedPackageFiles(identity.publishedPackageFiles,join(product,'d/node_modules'))
Object.assign(identity,{version:values.version,qualification:'Locked npm plugins with product and edition extensions; component receipts retained',automaticUpdates:release.automaticUpdates,
  sourceAlpha:!stable,sourceRelease:stable,releaseChannel:stable?'stable':'development',published:false})
if(isDsh030Runtime(identity)) assert(isDsh030NpmDesktop(identity),'Invalid prepared npm product identity')
if(preview040) assert(isDsh040NpmDesktop(identity),'Invalid prepared 0.4 preview identity')
await save(join(product,'assembly.json'),identity)
console.log(JSON.stringify({distribution:identity.distribution,version:identity.version,dshVersion:identity.dshVersion,sourceAlpha:!stable,automaticUpdates:release.automaticUpdates}))
