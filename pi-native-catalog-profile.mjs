// Package/profile wiring only. Reads verified package resources; never writes a
// profile, selects a model, resolves credentials or creates a Pi runtime.
import { readFile, lstat, realpath, mkdir, writeFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { projectMagpieCatalog } from './pi-magpie-catalog.mjs'
import { mergePiCatalog } from './pi-catalog-sync.mjs'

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
async function requireNoPendingCatalogWrite(profileDir) {
  try { await lstat(path.join(profileDir,'.pi-models-pending.json')) }
  catch(error) { if(error.code==='ENOENT')return; fail('catalog_legacy_write_recovery_required') }
  fail('catalog_legacy_write_recovery_required')
}
function settingsFrom(raw) {
  let settings
  try { settings = JSON.parse(raw.replace(/^\uFEFF/,'')) } catch { fail('catalog_settings_invalid') }
  if (!object(settings) || settings.extensions !== undefined && (!Array.isArray(settings.extensions) || settings.extensions.some(v => typeof v !== 'string'))) fail('catalog_settings_invalid')
  return settings
}
export function renderNativeCatalogReference(binding) {
  nativeCatalogBindingFromSettings({[nativeCatalogSettingsKey]:binding})
  const json = JSON.stringify(binding)
  return `// windows-endpoint-native-catalog-v1 ${json}\nimport { activateNativeCatalog } from ${JSON.stringify(pathToFileURL(binding.resource).href)}\nexport default function(pi) { activateNativeCatalog(pi,${json}) }\n`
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
  await requireNoPendingCatalogWrite(profileDir)
  await checkAutomaticReferenceDirectory(profileDir)
  const settings=settingsFrom(settingsRaw),resource=await packageEntry(packageRoot,manifest)
  // Never override a user's negative resource filter with an inferred glob.
  if ((settings.extensions ?? []).some(v=>v.startsWith('-')&&!v.startsWith('-builtin:'))) fail('catalog_native_extension_filter_requires_review')
  const prior=nativeCatalogBindingFromSettings(settings)
  if (prior) fail('catalog_native_settings_binding_already_present')
  if ((settings.extensions ?? []).some(v=>[nativeCatalogPackage.entry,'pi-magpie-native-extension.mjs'].includes(path.basename(v)))) fail('catalog_native_duplicate_resource')
  const binding={schema:1,mode:'pi-in-process',providerId,intervalMs,resource,profileDir}
  return {file:path.join(profileDir,'extensions',nativeCatalogReferenceName),bytes:renderNativeCatalogReference(binding),binding}
}
// Prepare only a new task's private files before the official Pi CLI selects its model.
export async function prepareTaskPiCatalog({ profileDir, sharedConfigDir, packageRoot, manifest, providerId, catalog, settingsRaw, modelsRaw }) {
  const { models } = projectMagpieCatalog(catalog)
  checkProfile(profileDir)
  checkProfile(sharedConfigDir)
  checkProvider(modelsRaw, providerId)
  if (equalPath(profileDir, sharedConfigDir)) fail('catalog_task_profile_must_be_private')
  await requireNoPendingCatalogWrite(profileDir)

  const selected = await nativePiCatalogHostOptions({ config:{piConfigDir:sharedConfigDir}, packageRoot, manifest, requestedProviderId:providerId })
  const settings = settingsFrom(settingsRaw)
  const sourceSettings = settingsFrom(await readFile(path.join(sharedConfigDir,'settings.json'),'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return '{}'
  }))
  const configured = nativeCatalogBindingFromSettings(sourceSettings)
  const sharedBinding = configured ?? await referenceBinding(sharedConfigDir)
  if (!sharedBinding || sharedBinding.providerId !== selected.piNativeCatalog.providerId) fail('catalog_native_binding_required')
  const binding = { ...sharedBinding, profileDir, taskPrivate:true }
  const reference = path.join(profileDir,'extensions',nativeCatalogReferenceName)
  let plan
  if (configured) {
    if (await lstat(reference).catch(error => { if (error.code !== 'ENOENT') throw error })) fail('catalog_native_duplicate_resource')
    if (settings.extensions?.filter(ext => equalPath(ext,binding.resource)).length !== 1) fail('catalog_native_resource_not_loaded')
    plan = { file:path.join(profileDir,'settings.json'), bytes:JSON.stringify({ ...settings, [nativeCatalogSettingsKey]:binding },null,2)+'\n' }
  } else {
    await checkAutomaticReferenceDirectory(profileDir)
    if (nativeCatalogBindingFromSettings(settings)) fail('catalog_native_duplicate_resource')
    if ((settings.extensions ?? []).some(ext => ext.startsWith('-')&&!ext.startsWith('-builtin:'))) fail('catalog_native_extension_filter_requires_review')
    plan = { file:reference, bytes:renderNativeCatalogReference(binding) }
  }
  const document = JSON.parse(modelsRaw.replace(/^\uFEFF/, ''))
  const next = mergePiCatalog(document, providerId, models)
  const provider = next.providers[providerId]
  // The existing Magpie file hook belongs to the shared profile. Pi changes
  // PI_CODING_AGENT_DIR for this task, so bind the hook to the original file.
  if (provider.apiKey === '!cat "${PI_CODING_AGENT_DIR}/private/magpie.key"') {
    const credentialFile = path.join(sharedConfigDir, 'private', 'magpie.key').split(path.sep).join('/')
    provider.apiKey = `!cat -- '${credentialFile.replaceAll("'", "'\\''")}'`
  }
  return {
    modelsPath: path.join(profileDir, 'models.json'),
    modelsAfter: JSON.stringify(next, null, 2) + '\n',
    ...plan,
  }
}

export function nativeCatalogBindingFromSettings(settings, { resource } = {}) {
  const value = settings[nativeCatalogSettingsKey]
  if (value === undefined) return null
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

// Stage inside the owner's existing STOPPED profile transaction. Return exact
// before/after bytes for its conflict check; do not apply this during `run`.
// Stale/different package bindings require an explicit reviewed owner migration.
export async function prepareNativePiCatalogProfile({ profileDir, packageRoot, manifest, settingsRaw, modelsRaw, providerId, intervalMs=60000 }) {
  checkProfile(profileDir); checkProvider(modelsRaw,providerId)
  await requireNoPendingCatalogWrite(profileDir)
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2147483647) fail('catalog_interval_invalid')
  const resource = await packageEntry(packageRoot,manifest), settings = settingsFrom(settingsRaw)
  const binding = {schema:1,mode:'pi-in-process',providerId,intervalMs,resource}
  const old = nativeCatalogBindingFromSettings(settings)
  if (old && (old.providerId !== providerId || old.intervalMs !== intervalMs || !equalPath(old.resource,resource))) fail('catalog_native_binding_conflict')
  const extensions = settings.extensions ?? []
  for (const ext of extensions) {
    if (['pi-magpie-native-extension.mjs',nativeCatalogPackage.entry].includes(path.basename(ext)) && !equalPath(ext,resource)) fail('catalog_native_duplicate_resource')
  }
  const matches = extensions.filter(ext => equalPath(ext,resource))
  if (matches.length > 1) fail('catalog_native_duplicate_resource')
  const next = {...settings,extensions:matches.length ? extensions : [...extensions,resource],[nativeCatalogSettingsKey]:binding}
  return {settingsPath:path.join(profileDir,'settings.json'),settingsBefore:settingsRaw,
    settingsAfter:old && matches.length ? settingsRaw : JSON.stringify(next,null,2)+'\n',
    resource,requiresStoppedHost:true,piCatalogBinding:null}
}

// Read-only preflight for deploy run -> runForeground. An unprepared legacy
// profile is compatible when no catalog opt-in was requested; opt-in cannot
// silently fall back to the retired file writer. No configuration is repaired.
export async function nativePiCatalogHostOptions({ config, packageRoot, manifest, requestedProviderId=null }) {
  checkProfile(config.piConfigDir)
  if(requestedProviderId!==null)await requireNoPendingCatalogWrite(config.piConfigDir)
  let raw
  try { raw = await readFile(path.join(config.piConfigDir,'settings.json'),'utf8') }
  catch (error) { if (error.code !== 'ENOENT') fail('catalog_settings_unreadable'); raw = '{}' }
  const settings = settingsFrom(raw), configured = nativeCatalogBindingFromSettings(settings), reference = await referenceBinding(config.piConfigDir)
  if (configured && reference) fail('catalog_native_duplicate_resource')
  const binding = configured ?? reference
  if (!binding) {
    if (requestedProviderId !== null) fail('catalog_native_profile_not_prepared')
    return {piCatalogBinding:null,piCatalogMode:'disabled',piNativeCatalog:null}
  }
  await requireNoPendingCatalogWrite(config.piConfigDir)
  if (requestedProviderId !== null && requestedProviderId !== binding.providerId) fail('catalog_native_provider_conflict')
  if(binding.profileDir!==undefined&&!equalPath(binding.profileDir,config.piConfigDir))fail('catalog_native_profile_conflict')
  const resource = await packageEntry(packageRoot,manifest)
  nativeCatalogBindingFromSettings({[nativeCatalogSettingsKey]:binding},{resource})
  if (configured && settings.extensions?.filter(v => equalPath(v,resource)).length !== 1) fail('catalog_native_resource_not_loaded')
  if (reference && (settings.extensions ?? []).some(v=>v.startsWith('-')&&!v.startsWith('-builtin:'))) fail('catalog_native_extension_filter_requires_review')
  let modelsRaw
  try { modelsRaw = await readFile(path.join(config.piConfigDir,'models.json'),'utf8') } catch { fail('catalog_existing_provider_required') }
  checkProvider(modelsRaw,binding.providerId)
  return {piCatalogBinding:null,piCatalogMode:'native',piCatalogProviderId:binding.providerId,
    piNativeCatalog:{profileDir:config.piConfigDir,providerId:binding.providerId,resource}}
}

async function taskDirectory(dir) {
  checkProfile(dir)
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink() || !equalPath(dir, await realpath(dir))) fail('catalog_task_profile_unsafe')
  return path.resolve(dir)
}

async function taskFile(file) {
  const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('catalog_task_file_unsafe')
  return readFile(file, 'utf8')
}

async function publishTaskFile(file, bytes) {
  const temp = path.join(path.dirname(file), `.pi-catalog-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, bytes, {flag:'wx',mode:0o600})
    await rename(temp, file)
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

export async function publishTaskPiModels(profileDir, providerId, models) {
  await taskDirectory(profileDir)
  const file = path.join(profileDir, 'models.json')
  const raw = await taskFile(file)
  if (!raw) fail('catalog_existing_provider_required')
  const document = JSON.parse(raw.replace(/^\uFEFF/, ''))
  const next = mergePiCatalog(document, providerId, models)
  const bytes = JSON.stringify(next, null, 2) + '\n'
  if (bytes !== raw) await publishTaskFile(file, bytes)
}

async function runTaskPiCatalog(args, input) {
  const options = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i+1]
    if (!['--config-dir','--task-config-dir','--provider'].includes(key) || !value || options.has(key)) fail('catalog_task_arguments_invalid')
    options.set(key,value)
  }
  if (options.size !== 3) fail('catalog_task_arguments_invalid')
  const sharedConfigDir = await taskDirectory(options.get('--config-dir'))
  const profileDir = await taskDirectory(options.get('--task-config-dir'))
  if (equalPath(profileDir,sharedConfigDir) || [profileDir,sharedConfigDir].some((dir,i) => {
    const relative = path.relative(dir,[sharedConfigDir,profileDir][i])
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  })) fail('catalog_task_profile_must_be_private')

  const providerId = options.get('--provider')
  const packageRoot = path.dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(await readFile(path.join(packageRoot,'candidate.json'),'utf8'))
  const extensions = path.join(profileDir,'extensions')
  await mkdir(extensions).catch(error => { if (error.code !== 'EEXIST') throw error })
  await taskDirectory(extensions)
  const settingsRaw = await taskFile(path.join(profileDir,'settings.json')) ?? '{}'
  const modelsRaw = await taskFile(path.join(profileDir,'models.json'))
  if (!modelsRaw) fail('catalog_existing_provider_required')
  const chunks = []
  for await (const chunk of input) chunks.push(chunk)
  const catalog = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const plan = await prepareTaskPiCatalog({ profileDir, sharedConfigDir, packageRoot, manifest, providerId, catalog, settingsRaw, modelsRaw })
  await taskFile(plan.file)
  await publishTaskFile(plan.modelsPath,plan.modelsAfter)
  await publishTaskFile(plan.file,plan.bytes)
  return {state:'ready'}
}

if (process.argv[1] && equalPath(process.argv[1],fileURLToPath(import.meta.url))) {
  runTaskPiCatalog(process.argv.slice(2),process.stdin)
    .then(result => { process.stdout.write(JSON.stringify(result)+'\n') })
    .catch(error => {
      const code = /^catalog_[a-z_]+$/.test(error.message) ? error.message : 'catalog_task_prepare_failed'
      process.stderr.write(JSON.stringify({error:code})+'\n')
      process.exitCode = 2
    })
}
