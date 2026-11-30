// Package/profile wiring only. Reads verified package resources; never writes a
// profile, selects a model, resolves credentials or creates a Pi runtime.
import { readFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const nativeCatalogSettingsKey = 'windowsEndpointPiCatalog'
export const nativeCatalogReferenceName = 'windows-endpoint-magpie.js'
export const nativeCatalogPackage = Object.freeze({ schema:1, mode:'pi-in-process', piVersion:'1.4.0',
  entry:'pi-magpie-native-profile-entry.mjs', settingsKey:nativeCatalogSettingsKey, legacyFileSync:false,
  bindingVersion:1,profileReference:'extensions/windows-endpoint-magpie.js' })
export const nativeCatalogResources = Object.freeze([
  'pi-magpie-native-profile-entry.mjs', 'pi-magpie-native-extension.mjs',
  'pi-native-catalog-profile.mjs', 'pi-magpie-catalog.mjs', 'pi-catalog-sync.mjs',
])
const fail = code => { throw Object.assign(new Error(code), {code}) }
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const validProvider = v => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(v)
const equalPath = (a,b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b)
function settingsFrom(raw) {
  let settings
  try { settings = JSON.parse(raw.replace(/^\uFEFF/,'')) } catch { fail('catalog_settings_invalid') }
  if (!object(settings) || settings.extensions !== undefined && (!Array.isArray(settings.extensions) || settings.extensions.some(v => typeof v !== 'string'))) fail('catalog_settings_invalid')
  return settings
}
export function renderNativeCatalogReference(binding) {
  validateNativeCatalogBinding(binding)
  const json = JSON.stringify(binding)
  return `// windows-endpoint-native-catalog-v1 ${json}\nimport { parseArgs } from '@earendil-works/pi-coding-agent'\nimport { activateNativeCatalog, prepareNativeCatalog } from ${JSON.stringify(pathToFileURL(binding.resource).href)}\nconst prepared = await prepareNativeCatalog(${json}, parseArgs(process.argv.slice(2)))\nexport default function(pi) { activateNativeCatalog(pi, prepared) }\n`
}
async function checkAutomaticReferenceDirectory(profileDir) {
  const directory=path.join(profileDir,'extensions')
  try {
    const stat=await lstat(directory)
    if(!stat.isDirectory()||stat.isSymbolicLink())fail('catalog_native_reference_unsafe')
  }catch(error){if(error.code==='ENOENT')return;throw error}
  // Official smart discovery treats a root index/manifest as the directory's
  // explicit entry list. A sibling reference would then not be auto-discovered.
  for(const name of ['index.ts','index.js','package.json']) {
    try{await lstat(path.join(directory,name))}catch(error){if(error.code==='ENOENT')continue;throw error}
    fail('catalog_native_extension_root_requires_review')
  }
}
async function referenceBinding(profileDir) {
  let raw
  try {
    const file=path.join(profileDir,'extensions',nativeCatalogReferenceName),stat=await lstat(file)
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>16384)fail('catalog_native_reference_unsafe')
    raw = await readFile(file,'utf8')
  }
  catch (error) { if (error.code === 'ENOENT') return null; fail('catalog_native_reference_unreadable') }
  await checkAutomaticReferenceDirectory(profileDir)
  let binding
  try { binding = JSON.parse(raw.split('\n',1)[0].slice('// windows-endpoint-native-catalog-v1 '.length)) }
  catch { fail('catalog_native_reference_conflict') }
  try{if(renderNativeCatalogReference(binding)!==raw)throw Error('mismatch')}
  catch{fail('catalog_native_reference_conflict')}
  return binding
}
export async function prepareNativePiCatalogReference({profileDir,packageRoot,manifest,settingsRaw,modelsRaw,providerId,intervalMs=60000}) {
  checkProfile(profileDir); checkProvider(modelsRaw,providerId)
  await checkAutomaticReferenceDirectory(profileDir)
  const settings=settingsFrom(settingsRaw),resource=await packageEntry(packageRoot,manifest)
  // Never override a user's negative resource filter with an inferred glob.
  if ((settings.extensions ?? []).some(v=>v.startsWith('-')&&!v.startsWith('-builtin:'))) fail('catalog_native_extension_filter_requires_review')
  if ((settings.extensions ?? []).some(v=>path.basename(v)==='pi-magpie-native-extension.mjs')) fail('catalog_native_duplicate_resource')
  const binding={schema:1,mode:'pi-in-process',providerId,intervalMs,resource,profileDir}
  return {file:path.join(profileDir,'extensions',nativeCatalogReferenceName),bytes:renderNativeCatalogReference(binding),binding}
}
function validateNativeCatalogBinding(value, resource) {
  if (!object(value) || value.schema !== 1 || value.mode !== 'pi-in-process' || !validProvider(value.providerId)
    || !Number.isSafeInteger(value.intervalMs) || value.intervalMs <= 0 || value.intervalMs > 2147483647
    || typeof value.resource !== 'string' || !path.isAbsolute(value.resource)
    || value.profileDir!==undefined && (typeof value.profileDir!=='string'||!path.isAbsolute(value.profileDir))
    || resource && !equalPath(resource,value.resource)) fail('catalog_native_binding_invalid')
  return value
}
async function packageEntry(packageRoot, manifest) {
  if (!path.isAbsolute(packageRoot) || !object(manifest) || !object(manifest.native_pi_catalog)
    || Object.entries(nativeCatalogPackage).some(([k,v]) => manifest.native_pi_catalog[k] !== v)
    || !Array.isArray(manifest.files)) fail('catalog_native_package_unsupported')
  // Caller verifies the selected candidate/manifest and directory provenance
  // with the existing installation verifier before passing this package root.
  for (const name of nativeCatalogResources) {
    const entries = manifest.files.filter(v => v.path === name)
    if (entries.length !== 1) fail('catalog_native_resource_missing')
    let data
    try { data = await readFile(path.join(packageRoot,name)) } catch { fail('catalog_native_resource_missing') }
    if (entries[0].size !== data.length || entries[0].sha256 !== createHash('sha256').update(data).digest('hex')) fail('catalog_native_resource_changed')
  }
  return path.join(packageRoot,nativeCatalogPackage.entry)
}
function checkProfile(profileDir) {
  if (typeof profileDir !== 'string' || !path.isAbsolute(profileDir)) fail('catalog_selected_profile_required')
}
function checkProvider(modelsRaw, providerId) {
  let document
  try { document = JSON.parse(modelsRaw.replace(/^\uFEFF/,'')) } catch { fail('catalog_existing_provider_required') }
  const provider = document?.providers?.[providerId]
  if (!validProvider(providerId) || !object(provider) || !Array.isArray(provider.models)) fail('catalog_existing_provider_required')
}

// Read-only preflight for the selected profile's automatic reference.
export async function nativePiCatalogHostOptions({ config, packageRoot, manifest, requestedProviderId=null }) {
  checkProfile(config.piConfigDir)
  const binding = await referenceBinding(config.piConfigDir)
  if (!binding) {
    if (requestedProviderId !== null) fail('catalog_native_profile_not_prepared')
    return {piCatalogMode:'disabled',piNativeCatalog:null}
  }
  let raw
  try { raw = await readFile(path.join(config.piConfigDir,'settings.json'),'utf8') }
  catch (error) { if (error.code !== 'ENOENT') fail('catalog_settings_unreadable'); raw = '{}' }
  const settings = settingsFrom(raw)
  if (requestedProviderId !== null && requestedProviderId !== binding.providerId) fail('catalog_native_provider_conflict')
  if (binding.profileDir !== undefined && !equalPath(binding.profileDir,config.piConfigDir)) fail('catalog_native_profile_conflict')
  const resource = await packageEntry(packageRoot,manifest)
  validateNativeCatalogBinding(binding,resource)
  if ((settings.extensions ?? []).some(v=>v.startsWith('-')&&!v.startsWith('-builtin:'))) fail('catalog_native_extension_filter_requires_review')
  let modelsRaw
  try { modelsRaw = await readFile(path.join(config.piConfigDir,'models.json'),'utf8') } catch { fail('catalog_existing_provider_required') }
  checkProvider(modelsRaw,binding.providerId)
  return {piCatalogMode:'native',piCatalogProviderId:binding.providerId,
    piNativeCatalog:{profileDir:config.piConfigDir,providerId:binding.providerId,resource}}
}
