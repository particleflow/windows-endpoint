import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { nativeCatalogResources, nativeCatalogPackage,
  prepareNativePiCatalogReference, nativePiCatalogHostOptions } from './pi-native-catalog-profile.mjs'

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pi-native-wiring-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const profileDir=path.join(root,'existing profile'),packageRoot=path.join(root,'selected package 空格')
  await fs.mkdir(profileDir);await fs.mkdir(packageRoot)
  const files=[]
  for(const name of nativeCatalogResources) {
    const data=await fs.readFile(fileURLToPath(new URL(name,import.meta.url)))
    await fs.writeFile(path.join(packageRoot,name),data)
    files.push({path:name,size:data.length,sha256:createHash('sha256').update(data).digest('hex')})
  }
  const manifest={native_pi_catalog:nativeCatalogPackage,files}
  const settings={defaultProvider:'approved',defaultModel:'keep-selected',packages:['npm:@tintinweb/pi-subagents@0.22.0'],extensions:['./user-extension.ts'],user:{keep:true}}
  const settingsRaw='\uFEFF'+JSON.stringify(settings,null,3)+'\n'
  const modelsRaw=JSON.stringify({providers:{approved:{models:[{id:'keep-selected',custom:true}],modelOverrides:{'keep-selected':{maxTokens:333}}}}})
  await fs.writeFile(path.join(profileDir,'settings.json'),settingsRaw)
  await fs.writeFile(path.join(profileDir,'models.json'),modelsRaw)
  return {profileDir,packageRoot,manifest,settingsRaw,settings,modelsRaw,providerId:'approved'}
}
test('unprepared old profile stays compatible; opt-in and changed package fail with fixed diagnostics',async t=>{
  const f=await fixture(t)
  assert.deepEqual(await nativePiCatalogHostOptions({config:{piConfigDir:f.profileDir},...f}),{piCatalogMode:'disabled',piNativeCatalog:null})
  await assert.rejects(nativePiCatalogHostOptions({config:{piConfigDir:f.profileDir},...f,requestedProviderId:'approved'}),/profile_not_prepared/)
  await fs.appendFile(path.join(f.packageRoot,nativeCatalogPackage.entry),'\n// changed\n')
  await assert.rejects(prepareNativePiCatalogReference(f),/resource_changed/)
  assert.equal(await fs.readFile(path.join(f.profileDir,'settings.json'),'utf8'),f.settingsRaw)
})
