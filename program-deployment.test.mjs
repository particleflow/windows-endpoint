import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PassThrough } from 'node:stream'
import { programDeployment, programDeploymentMain, runSelectedProgram, prepareProfileSwitch, archiveProfileSwitch, commitProfileSwitch, reconcileProfileSwitch, createOwnerAdmissionReader, reconcileProfileSwitchWithOwner } from './program-deployment.mjs'
import { verifyCandidate, verifyRecordedCandidate, profileForProducer, programProfileHash } from './candidate.mjs'
import { digest } from './endpoint.mjs'
import { StateStore, EndpointLifecycle, acquireLeases } from './lifecycle.mjs'
import { captureSessionContinuation } from './session-continuation.mjs'
import { ForegroundHost, runForeground } from './host.mjs'
import { nativeInstalledFixture } from './test-support/installed-fixture.mjs'
import { attemptEvidence } from './host-recovery.mjs'
import { programPackage } from './test-support/program-package.mjs'
import { createHash, randomUUID } from 'node:crypto'

async function fixture(t, { runtimeRequest = false } = {}) {
  const f = await nativeInstalledFixture(t), root = path.join(f.base, 'host')
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  const configFile = path.join(root, 'config/endpoint.json')
  await fs.writeFile(configFile, JSON.stringify(f.config))
  if (runtimeRequest) await fs.writeFile(path.join(root, 'config/runtime.json'), JSON.stringify({ schema: 2, mode: 'existing-installations', transfer: 'disabled' }))
  const a = await programPackage(path.join(f.base, 'package a'), 'a', { native: true })
  const b = await programPackage(path.join(f.base, 'package b'), 'b', { native: true })
  const manager = await programDeployment(root, { prepare: true })
  const originalFiles = [configFile, f.config.connector.enrollmentFile, path.join(f.config.piConfigDir, 'auth.json'), ...(runtimeRequest ? [path.join(root, 'config/runtime.json')] : [])]
  const originals = await Promise.all(originalFiles.map(p => fs.readFile(p)))
  return { ...f, root, a, b, manager, originalFiles, originals }
}
const apply = (f, pkg, mode = 'install') => programDeploymentMain([mode, '--root', f.root, '--source', pkg.directory, '--manifest-sha256', pkg.hash])

async function crossVersion(t, { external = false, arbitrary = false } = {}) {
  const f = await fixture(t)
  const hash = await (async () => {
    const producer = arbitrary ? 'f'.repeat(40) : '3a75aa92b9ac7f7312ad3caaa4c85aa6a5ad4d1e'
    for (const [name, content] of [
      ['dependencies.json', JSON.stringify(await fs.readFile(path.join(f.a.directory,'dependencies.json'),'utf8').then(JSON.parse).then(d => { d.components.transfer.revision = producer; return d }))],
      ['host.mjs', 'export async function runForeground({recoveryError}) { if (recoveryError) throw recoveryError; return 0 }\n'],
    ]) {
      const file = path.join(f.a.directory,name)
      await fs.writeFile(file,content)
      Object.assign(f.a.manifest.files.find(item => item.path === name),{size:Buffer.byteLength(content),sha256:await digest(file)})
    }
    Object.assign(f.a.manifest,{producer_commit:producer,source_commit:arbitrary ? '2'.repeat(40) : '461324d100ed134e2ae1b9755608d258984aeffc'})
    const file = path.join(f.a.directory,'candidate.json')
    await fs.writeFile(file,JSON.stringify(f.a.manifest))
    return digest(file)
  })()
  f.a.hash = hash
  const { packages, control } = f.manager.layout
  const oldDir = path.join(packages,hash)
  const record = {hash,profile:profileForProducer(f.a.manifest.producer_commit)}
  await f.manager.initialize()
  await fs.cp(f.a.directory,oldDir,{recursive:true})
  const state = {schema:1,owner:f.config.deviceId,packages:[record],current:hash,previous:null,pending:null}
  const selector = path.join(control,'deployment.json')
  await fs.writeFile(selector,JSON.stringify(state))
  const ref = pkg => path.join(packages,pkg.hash,'transfer')
  const originalRoot = external ? path.join(f.root,'external transfer') : ref(f.a)
  if (external) await fs.mkdir(originalRoot)
  const config = { ...f.config, transfer:{nasOrigin:'http://127.0.0.1:9',pluginRoot:originalRoot} }
  const original = JSON.stringify(config,null,3).replace('"pluginRoot"','"plugin\\u0052oot"').replaceAll('\n','\r\n')+'\r\n\t'
  const configFile = f.originalFiles[0], ledger = f.manager.lifecycleStore.file
  const ledgerRaw = JSON.stringify({schema:1,identity:config.deviceId,phase:'stopped',restarts:[],attention:null})+'  \n'
  await fs.writeFile(configFile,original)
  await fs.writeFile(ledger,ledgerRaw)
  return { ...f, config, oldDir, record, state, selector, ref, originalRoot, original, configFile, ledger, ledgerRaw }
}

const readObject = async file => JSON.parse(await fs.readFile(file,'utf8'))
const crossCli = (f, action, args = []) => promisify(execFile)(process.execPath,
  [fileURLToPath(new URL('./endpoint.mjs',import.meta.url)), 'deploy', action, '--root', f.root, ...args])
async function crossUpdate(f, pkg, source = pkg.directory) {
  const { stdout, stderr } = await crossCli(f,'update',['--source',source,'--manifest-sha256',pkg.hash])
  assert.equal(stderr,'')
  const result = JSON.parse(stdout)
  assert.equal(stdout,JSON.stringify(result,null,2)+'\n')
  return result
}

test('B3 T1 cross-version update selects and changes only the reference value', async t => {
  const f = await crossVersion(t)
  assert.deepEqual(await crossUpdate(f,f.b),{
    state:'selected',manifestSha256:f.b.hash,transferAutomaticRecovery:false,evidence:'endpoint_program_transaction',
    activation:'explicit_foreground_only',officialComponentsChanged:false,queueAdvanced:false,
  })
  const state = await readObject(f.selector)
  assert.deepEqual([state.current,state.previous,state.pending],[f.b.hash,f.a.hash,null])
  const raw = await fs.readFile(f.configFile,'utf8')
  assert.equal(JSON.parse(raw).transfer.pluginRoot,f.ref(f.b))
  assert.equal(raw.replace(JSON.stringify(f.ref(f.b)),JSON.stringify(f.ref(f.a))),f.original)
  assert.equal(await fs.readFile(f.ledger,'utf8'),f.ledgerRaw)
})

test('B3 T2 cross-version update preserves an external reference byte for byte', async t => {
  const f = await crossVersion(t,{external:true})
  assert.equal((await crossUpdate(f,f.b)).state,'selected')
  assert.equal((await readObject(f.selector)).current,f.b.hash)
  assert.equal(await fs.readFile(f.configFile,'utf8'),f.original)
})

test('B3 T3 current entry selects old inventory without restaging', async t => {
  const f = await crossVersion(t)
  assert.equal((await crossUpdate(f,f.b)).state,'selected')
  assert.equal((await crossUpdate(f,f.a)).state,'selected')
  assert.equal((await crossUpdate(f,f.b)).state,'selected')
  assert.equal((await crossUpdate(f,f.a,path.join(f.root,'absent source'))).state,'selected')
  const state = await readObject(f.selector)
  assert.deepEqual([state.current,state.previous,state.pending],[f.a.hash,f.b.hash,null])
  assert.deepEqual(state.packages.map(item => item.hash),[f.a.hash,f.b.hash])
  assert.equal(await fs.readFile(f.configFile,'utf8'),f.original)
})

test('B3 T4 retry of a selected package converges its managed reference', async t => {
  const f = await crossVersion(t)
  await fs.cp(f.b.directory,path.join(f.manager.layout.packages,f.b.hash),{recursive:true})
  await fs.writeFile(f.selector,JSON.stringify({...f.state,current:f.b.hash,previous:f.a.hash,
    packages:[f.record,{hash:f.b.hash,profile:programProfileHash}]}))
  assert.equal((await crossUpdate(f,f.b)).state,'already_selected')
  assert.equal((await readObject(f.configFile)).transfer.pluginRoot,f.ref(f.b))
})

for (const phase of ['prepared','selected']) test(`B3 T4 ${phase} switch recovery converges before clearing pending`, async t => {
  const f = await crossVersion(t)
  await fs.cp(f.b.directory,path.join(f.manager.layout.packages,f.b.hash),{recursive:true})
  const current = phase === 'prepared' ? f.a : f.b, other = phase === 'prepared' ? f.b : f.a
  await fs.writeFile(f.configFile,f.original.replace(JSON.stringify(f.ref(f.a)),JSON.stringify(f.ref(other))))
  await fs.writeFile(f.selector,JSON.stringify({...f.state,current:current.hash,previous:phase === 'prepared' ? null : f.a.hash,
    packages:[f.record,{hash:f.b.hash,profile:programProfileHash}],pending:{kind:'switch',from:f.a.hash,to:f.b.hash,phase}}))
  const {stdout} = await crossCli(f,'recover')
  assert.equal(JSON.parse(stdout).state,'recovered')
  assert.equal((await readObject(f.configFile)).transfer.pluginRoot,f.ref(current))
  const state = await readObject(f.selector)
  assert.equal(state.current,current.hash)
  assert.equal(state.pending,null)
})

test('B3 T4 update resumes a pending selection with the rebound checkpoint already on disk', async t => {
  const f = await crossVersion(t)
  await fs.cp(f.b.directory,path.join(f.manager.layout.packages,f.b.hash),{recursive:true})
  const selectedConfig = { ...f.config, transfer:{...f.config.transfer,pluginRoot:f.ref(f.b)} }
  const rebound = await captureSessionContinuation(selectedConfig)
  await fs.writeFile(f.ledger,JSON.stringify({...JSON.parse(f.ledgerRaw),sessionContinuation:rebound}))
  await fs.writeFile(f.selector,JSON.stringify({...f.state,current:f.b.hash,previous:f.a.hash,
    packages:[f.record,{hash:f.b.hash,profile:programProfileHash}],pending:{kind:'switch',from:f.a.hash,to:f.b.hash,phase:'selected'}}))
  assert.equal((await crossUpdate(f,f.b)).state,'already_selected')
  assert.equal((await readObject(f.configFile)).transfer.pluginRoot,f.ref(f.b))
  assert.deepEqual((await readObject(f.ledger)).sessionContinuation,rebound)
  assert.equal((await readObject(f.selector)).pending,null)
})

test('B3 T5 update rebinds the existing continuation without changing its evidence', async t => {
  const f = await crossVersion(t)
  const old = await captureSessionContinuation(f.config)
  await fs.writeFile(f.ledger,JSON.stringify({...JSON.parse(f.ledgerRaw),sessionContinuation:old}))
  assert.equal((await crossUpdate(f,f.b)).state,'selected')
  const after = await captureSessionContinuation(await readObject(f.configFile))
  assert.notEqual(after.binding,old.binding)
  assert.deepEqual((await readObject(f.ledger)).sessionContinuation,{...old,binding:after.binding})
  assert.equal((await crossUpdate(f,f.b)).state,'already_selected')
})

test('B3 T6 recorded non-pinned version verifies against its own manifest', async t => {
  const f = await crossVersion(t,{arbitrary:true})
  assert.equal((await verifyRecordedCandidate(f.oldDir,f.record)).manifest.producer_commit,f.a.manifest.producer_commit)
})

test('B3 T6 recorded payload drift still fails validation', async t => {
  const f = await crossVersion(t)
  await fs.appendFile(path.join(f.oldDir,'README.md'),'DRIFT')
  await assert.rejects(verifyRecordedCandidate(f.oldDir,f.record),{code:'candidate_payload_changed'})
})

test('B3 T6 new staging still checks the entry pin', async t => {
  const f = await crossVersion(t)
  const empty = await fs.mkdtemp(path.join(f.base,'install-'))
  await fs.mkdir(path.join(empty,'config'))
  await fs.copyFile(f.configFile,path.join(empty,'config','endpoint.json'))
  await assert.rejects(programDeploymentMain(['install','--root',empty,'--source',f.a.directory,'--manifest-sha256',f.a.hash]),
    {code:'candidate_kind_or_producer_mismatch'})
})

test('B3 T7 current entry runs and prepares the selected old package', async t => {
  const f = await crossVersion(t)
  await fs.writeFile(path.join(f.config.piConfigDir,'models.json'),JSON.stringify({providers:{magpie:{models:[{id:'fixture'}]}}}))
  assert.deepEqual(await crossCli(f,'run'),{stdout:'',stderr:''})
  const {stdout} = await crossCli(f,'prepare-pi-catalog',['--request-id',randomUUID(),'--provider','magpie'])
  assert.equal(JSON.parse(stdout).state,'prepared_native_catalog')
  assert.match(await fs.readFile(path.join(f.config.piConfigDir,'extensions','windows-endpoint-magpie.js'),'utf8'), new RegExp(f.a.hash))
})
for (const [kind, expression, expected, fallback = 'deployment_operation_failed'] of [
  ['product', "Object.assign(new Error('PRIVATE'), {code:'host_recovery_process_evidence_unavailable'})", 'host_recovery_process_evidence_unavailable'],
  ['plain', "new Error('PRIVATE')", {name:'Error'}],
  ['filesystem', "Object.assign(new Error('PRIVATE'), {code:'EEXIST', syscall:'open PRIVATE'})", {code:'EEXIST', syscall:'open', name:'Error'}],
  ['cause', "new Error('PRIVATE', {cause:Object.assign(new TypeError('PRIVATE'), {syscall:'read PRIVATE'})})", {syscall:'read', name:'TypeError'}],
  ['numeric', "new Error('PRIVATE', {cause:Object.assign(new Error('PRIVATE'), {code:17})})", {code:17, name:'Error'}],
  ...['EACCES','EPERM','EROFS','ENOSPC'].map(code => [code, `Object.assign(new Error('PRIVATE'), {code:'${code}', syscall:'rename'})`, {code,syscall:'rename',name:'Error'}, code === 'ENOSPC' ? 'deployment_space_unavailable' : 'deployment_storage_read_only'])
]) test(`deploy stderr ${kind}`, async t => {
  const f = await fixture(t)
  const preload = `import {StateStore} from ${JSON.stringify(new URL('./lifecycle.mjs', import.meta.url).href)}; StateStore.prototype.load = function () {throw ${expression}}`
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, fileURLToPath(new URL('./endpoint.mjs', import.meta.url)), 'deploy','recover','--root',f.root], {stdio:['ignore','pipe','pipe']})
  let stderr = '', stdout = ''
  child.stdout.on('data', data => { stdout += data }); child.stderr.on('data', data => { stderr += data })
  assert.equal(await new Promise((resolve,reject) => { child.once('error', reject); child.once('close', resolve) }), 2)
  assert.equal(stdout, '')
  assert.equal(stderr.trimEnd().split('\n').length, 1)
  const output = JSON.parse(stderr)
  if (typeof expected === 'string') return assert.deepEqual(output, {error:expected})
  assert.match(output.details?.frame ?? '', /^deployment\.mjs:\d+$/)
  assert.deepEqual(output, {error:fallback, details:{...expected,frame:output.details.frame}})
})

for (const [entry, code] of [['installation','session_fixture'], ['setup','catalog_fixture'], ['installation',null]]) {
  test(`entry stderr ${entry} ${code ?? 'plain'}`, async t => {
    const f = await fixture(t)
    const details = {name:'TypeError'}
    const preload = `import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module';
      fs.lstat = async () => {throw Object.assign(new TypeError('PRIVATE'), ${JSON.stringify(code ? {code,details} : {})})}; syncBuiltinESMExports()`
    const args = entry === 'installation' ? ['dependencies','--from',f.originalFiles[0]] :
      ['--root',f.root,'--source',f.a.directory,'--manifest-sha256',f.a.hash,'--from',f.originalFiles[0],'--transfer','disabled']
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL('./endpoint.mjs',import.meta.url)),entry,...args], {stdio:['ignore','pipe','pipe']})
    let stdout = '', stderr = ''
    child.stdout.on('data', data => { stdout += data }); child.stderr.on('data', data => { stderr += data })
    assert.equal(await new Promise((resolve,reject) => { child.once('error',reject); child.once('close',resolve) }),2)
    assert.equal(stdout,''); assert.equal(stderr.trimEnd().split('\n').length,1)
    const output = JSON.parse(stderr)
    if (code) assert.deepEqual(output,{error:code,details})
    else {
      assert.match(output.details?.frame ?? '', /^endpoint\.mjs:\d+$/)
      assert.deepEqual(output,{error:'operation_failed',details:{...details,frame:output.details.frame}})
    }
  })
}

// A module that cannot load must not break the outermost error output.
const packageDirectory = path.dirname(fileURLToPath(import.meta.url))
for (const [kind, damage] of [
  ['missing deployment', directory => fs.rm(path.join(directory, 'deployment.mjs'))],
  ['broken deployment', directory => fs.writeFile(path.join(directory, 'deployment.mjs'), 'export function errorDetails(error) {\n')],
  ['missing lifecycle', directory => fs.rm(path.join(directory, 'lifecycle.mjs'))]
]) test(`load failure stderr ${kind}`, async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint load failure ')))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const pkg = path.join(base, 'package'), root = path.join(base, 'root')
  await fs.mkdir(pkg); await fs.mkdir(root)
  for (const file of await fs.readdir(packageDirectory)) if (/\.(?:mjs|json)$/.test(file)) await fs.copyFile(path.join(packageDirectory, file), path.join(pkg, file))
  await damage(pkg)
  const child = spawn(process.execPath, [path.join(pkg, 'endpoint.mjs'), 'deploy', 'status', '--root', root], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += data }); child.stderr.on('data', data => { stderr += data })
  assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) }), 2)
  assert.equal(stdout, ''); assert.equal(stderr, '{"error":"operation_failed"}\n')
})

async function observeAndStop(root, expected, run = runSelectedProgram) {
  const input = new PassThrough(), output = new PassThrough()
  let seen = false
  output.on('data', chunk => {
    const state = JSON.parse(String(chunk))
    if (state.phase === 'running' && state.attention === expected) {
      seen = true; input.end('{"action":"stop"}\n')
    }
  })
  const timeout = setTimeout(() => { if (!input.writableEnded) input.end('{"action":"stop"}\n') }, 3000)
  try { assert.equal(await run(root, { input, output }), 0); assert.ok(seen, expected) }
  finally { clearTimeout(timeout) }
}

async function preserve(f) { assert.deepEqual(await Promise.all(f.originalFiles.map(p => fs.readFile(p))), f.originals) }

test('selected deploy run forwards native binding using the current profile, rejects the old writer and fences profile preparation', async t => {
  const f = await fixture(t, { runtimeRequest: true })
  const profile = path.join(f.base, 'current user Pi profile'); await fs.mkdir(profile)
  await fs.writeFile(path.join(f.root, 'config/endpoint.json'), JSON.stringify({ ...f.config, piConfigDir: profile }))
  await fs.writeFile(path.join(profile,'settings.json'),'{}')
  await fs.writeFile(path.join(profile,'models.json'),JSON.stringify({providers:{'existing-magpie':{models:[{id:'selected'}]}}}))
  // Selected-package boundary only. The separate deploy/official-Pi integration
  // runs the actual foreground host and native extension, with zero inference.
  const wrapper = `import fs from 'node:fs/promises'; import path from 'node:path';
import { nativePiCatalogHostOptions } from './pi-native-catalog-profile.mjs';
export const piNativeCatalogBindingVersion = 1;
export async function runForeground({ root, requestedPiCatalogProvider }) {
  const config = JSON.parse(await fs.readFile(path.join(root, 'config/endpoint.json'), 'utf8'));
  const packageRoot = import.meta.dirname;
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'candidate.json'), 'utf8'));
  const { piNativeCatalog } = await nativePiCatalogHostOptions({config, packageRoot, manifest, requestedProviderId:requestedPiCatalogProvider});
  return piNativeCatalog?.providerId === 'existing-magpie' && piNativeCatalog.profileDir === config.piConfigDir ? 0 : 3;
}\n`
  const entry = path.join(f.a.directory, 'host.mjs'); await fs.writeFile(entry, wrapper)
  const proof = f.a.manifest.files.find(file => file.path === 'host.mjs'); proof.size = Buffer.byteLength(wrapper); proof.sha256 = await digest(entry)
  await fs.writeFile(path.join(f.a.directory, 'candidate.json'), JSON.stringify(f.a.manifest)); f.a.hash = await digest(path.join(f.a.directory, 'candidate.json'))
  await apply(f, f.a)
  await assert.rejects(runSelectedProgram(f.root, { piCatalogBinding: () => assert.fail('retired writer must not execute') }), {code:'deployment_pi_catalog_file_sync_retired'})
  assert.equal((await programDeploymentMain(['prepare-pi-catalog','--root',f.root,'--request-id',randomUUID(),'--provider','existing-magpie'])).state,'prepared_native_catalog')
  assert.equal(await runSelectedProgram(f.root),0)
  assert.equal((await programDeploymentMain(['run', '--root', f.root, '--pi-catalog-provider', 'existing-magpie'])).hostExitCode, 0)
  await assert.rejects(programDeploymentMain(['run', '--root', f.root, '--pi-catalog-provider', 'invalid provider']), { code: 'deployment_arguments_invalid' })
  f.b.manifest.native_pi_catalog={...f.b.manifest.native_pi_catalog,bindingVersion:0}
  await fs.writeFile(path.join(f.b.directory,'candidate.json'),JSON.stringify(f.b.manifest));f.b.hash=await digest(path.join(f.b.directory,'candidate.json'))
  await apply(f,f.b,'update')
})

test('owner SDK adapter uses only existing GETs and stops on authentication or target mismatch without retry', async () => {
  const ownerId = randomUUID(), targetId = randomUUID(), runtimeId = randomUUID(), botId = randomUUID(), client = {}
  let reads = 0
  const sdk = { getUsersMe: async () => ({ response: { status: 200 }, data: { id: ownerId } }),
    getBotsByBotIdWorkspaceTargets: async () => ({ response: { status: 200 }, data: { targets: [{ target_id: targetId, runtime_id: runtimeId, kind: 'remote', provider: 'memoh' }] } }),
    getUsersMeRuntimesByIdAdmission: async () => { reads++; throw new Error('PRIVATE-TRANSPORT-DETAIL') } }
  const reader = createOwnerAdmissionReader({ sdk, client, botId })
  await assert.rejects(reader({ ownerId, targetId, runtimeId }), error => error.code === 'deployment_profile_switch_owner_observation_unknown' && !String(error).includes('PRIVATE'))
  assert.equal(reads, 1)
  await assert.rejects(reader({ ownerId, targetId: randomUUID(), runtimeId }), { code: 'deployment_profile_switch_owner_binding_changed' })
  assert.equal(reads, 1)
  sdk.getUsersMe = async () => ({ response: { status: 403 }, error: { detail: 'PRIVATE' } })
  await assert.rejects(reader({ ownerId, targetId, runtimeId }), { code: 'deployment_profile_switch_owner_observation_unknown' })
  assert.equal(reads, 1)
})

test('offline local profile commit resumes after both publications without replaying original unknown', async t => {
  const f = await fixture(t, { runtimeRequest: true }), store = f.manager.lifecycleStore
  await apply(f, f.a)
  const attempt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/original/receipt.json')
  await fs.mkdir(path.dirname(attempt), { recursive: true }); await fs.writeFile(attempt, 'SYNTHETIC UNKNOWN RECEIPT')
  const continuation = await captureSessionContinuation(f.config)
  await store.save({ ...(await store.load()), sessionContinuation: continuation })
  const configRaw = await fs.readFile(f.manager.configFile), stateRaw = await fs.readFile(store.file)
  const profile = path.join(f.base, 'new Pi profile'); await fs.mkdir(profile)
  const sha = value => createHash('sha256').update(value).digest('hex')
  const options = { root: f.root, requestId: randomUUID(), profile, configurationSha256: sha(configRaw), lifecycleSha256: sha(stateRaw),
    continuationSha256: sha(JSON.stringify(continuation)), attemptsSha256: await attemptEvidence(f.config) }
  await fs.writeFile(path.join(f.manager.lifecycleDirectory, 'host-status.json'), JSON.stringify({ schema: 1, owner: 'windows-endpoint-host', phase: 'stopped', attention: null, pid: 4242, runId: randomUUID(), updatedAt: Date.now() }))
  await prepareProfileSwitch(options); await archiveProfileSwitch(options)
  const inspect = async config => ({ config, assertUnchanged() {} })
  const observe = async () => ({ oldHostAbsent: true, referencedProcessesAbsent: true, herdrAbsent: true })
  await assert.rejects(commitProfileSwitch(options, { inspect, observe: async () => ({ oldHostAbsent: true, referencedProcessesAbsent: true, herdrAbsent: false }) }), { code: 'deployment_profile_switch_host_unverified' })
  await assert.rejects(commitProfileSwitch(options, { inspect, observe, checkpoint: async p => { if (p === 'configuration_file_synced') await fs.appendFile(f.manager.configFile, ' ') } }), { code: 'deployment_profile_switch_evidence_changed' })
  assert.deepEqual(await fs.readFile(store.file), stateRaw)
  await fs.writeFile(f.manager.configFile, configRaw)
  await assert.rejects(commitProfileSwitch(options, { inspect, observe, checkpoint: async p => { if (p === 'configuration_published') throw new Error('synthetic crash') } }))
  assert.equal(JSON.parse(await fs.readFile(f.manager.configFile)).piConfigDir, profile)
  assert.deepEqual(await fs.readFile(store.file), stateRaw)
  await assert.rejects(commitProfileSwitch(options, { inspect, observe, checkpoint: async p => { if (p === 'lifecycle_published') throw new Error('synthetic crash') } }))
  assert.equal((await commitProfileSwitch(options, { inspect, observe })).state, 'local_profile_prepared')
  assert.equal((await commitProfileSwitch(options, { inspect, observe })).state, 'local_profile_prepared')
  const history = path.join(f.manager.lifecycleDirectory, 'profile-switch-history')
  assert.deepEqual(await fs.readFile(path.join(history, `${options.requestId}.configuration.json`)), configRaw)
  assert.deepEqual(await fs.readFile(path.join(history, `${options.requestId}.lifecycle.json`)), stateRaw)
  assert.equal(await fs.readFile(attempt, 'utf8'), 'SYNTHETIC UNKNOWN RECEIPT')
  assert.notEqual(JSON.parse(await fs.readFile(store.file)).sessionContinuation.binding, continuation.binding)
  await observeAndStop(f.root, 'host_profile_switch_recovery_required')
  await assert.rejects(commitProfileSwitch({ ...options, rollback: true }, { inspect, observe, checkpoint: async p => { if (p === 'lifecycle_published') throw new Error('synthetic rollback interruption') } }))
  assert.equal((await commitProfileSwitch({ ...options, rollback: true }, { inspect, observe })).state, 'local_profile_rolled_back')
  const { recoverPendingProfile } = await import('./program-deployment.mjs')
  const publications = []
  await recoverPendingProfile(options, { inspect, observe, checkpoint: async phase => {
    if (phase.endsWith('_published')) publications.push(phase)
  } })
  assert.deepEqual(publications, ['configuration_published', 'lifecycle_published', 'lifecycle_published', 'configuration_published'])
  await fs.stat(path.join(f.manager.lifecycleDirectory, 'profile-switch-pending.json'))
  assert.deepEqual(await fs.readFile(f.manager.configFile), configRaw)
  assert.deepEqual(await fs.readFile(store.file), stateRaw)
  assert.equal(await fs.readFile(attempt, 'utf8'), 'SYNTHETIC UNKNOWN RECEIPT')
  await observeAndStop(f.root, 'host_profile_switch_recovery_required')
  const ownerId = randomUUID(), targetId = randomUUID(), pauseRequestId = randomUUID()
  const binding = { root: f.root, requestId: options.requestId, direction: 'rollback', ownerId, targetId, runtimeId: f.config.runtimeId, instanceId: f.config.instanceId,
    pauseRequestId, previousRevision: '9007199254740993', revision: '9007199254740994', configSha256: 'a'.repeat(64), targetFingerprint: 'b'.repeat(64),
    localConfigSha256: sha(configRaw), localLifecycleSha256: sha(stateRaw) }
  const remote = { ownerId, targetId, runtimeId: f.config.runtimeId,
    nativeHerdr: { connection_id: f.config.runtimeId, device_id: f.config.runtimeId, instance_id: f.config.instanceId, session: f.config.session, config_sha256: binding.configSha256, target_fingerprint: binding.targetFingerprint },
    admission: { connection_id: f.config.runtimeId, device_id: f.config.runtimeId, instance_id: f.config.instanceId, request_id: pauseRequestId, scope: 'owner_connection_instance', paused: true, revision: binding.revision,
      config_sha256: binding.configSha256, target_fingerprint: binding.targetFingerprint, agent_config_dir: f.config.piConfigDir } }
  await assert.rejects(reconcileProfileSwitch(binding), { code: 'deployment_profile_switch_owner_client_required' })
  await assert.rejects(reconcileProfileSwitch(binding, { readOwnerState: async () => { throw new Error('lost read response') } }), { code: 'deployment_profile_switch_owner_observation_unknown' })
  for (const bad of [{ ...remote, targetId: randomUUID() }, { ...remote, admission: { ...remote.admission, revision: binding.previousRevision } },
    { ...remote, admission: { ...remote.admission, config_sha256: 'c'.repeat(64) } }, { ...remote, admission: { ...remote.admission, agent_config_dir: profile } }, { ...remote, admission: { ...remote.admission, paused: false } }]) {
    await assert.rejects(reconcileProfileSwitch(binding, { readOwnerState: async () => bad }), { code: 'deployment_profile_switch_owner_binding_changed' })
  }
  await assert.rejects(reconcileProfileSwitch(binding, { readOwnerState: async () => remote, checkpoint: async p => { if (p === 'owner_receipt_published') throw new Error('synthetic interruption') } }))
  await fs.stat(path.join(f.manager.lifecycleDirectory, 'profile-switch-pending.json'))
  await assert.rejects(reconcileProfileSwitch(binding, { readOwnerState: async () => remote, checkpoint: async p => { if (p === 'owner_receipt_published') await fs.appendFile(attempt, '!') } }), { code: 'deployment_profile_switch_evidence_changed' })
  await fs.stat(path.join(f.manager.lifecycleDirectory, 'profile-switch-pending.json'))
  await fs.writeFile(attempt, 'SYNTHETIC UNKNOWN RECEIPT')
  const client = {}, botId = randomUUID(), calls = []
  const result = data => ({ response: { status: 200 }, data })
  const sdk = {
    getUsersMe: async args => { assert.equal(args.client, client); calls.push('owner'); return result({ id: ownerId, is_active: true }) },
    getBotsByBotIdWorkspaceTargets: async args => { assert.equal(args.path.bot_id, botId); calls.push('target'); return result({ targets: [{ target_id: targetId, runtime_id: f.config.runtimeId, provider: 'memoh', kind: 'remote' }] }) },
    getUsersMeRuntimesByIdAdmission: async args => { assert.equal(args.path.id, f.config.runtimeId); assert.ok(args.signal); calls.push('admission'); return result(remote.admission) },
  }
  assert.equal((await reconcileProfileSwitchWithOwner(binding, { sdk, client, botId })).revision, binding.revision)
  assert.ok(calls.filter(x => x === 'admission').length >= 3)
  assert.equal((await reconcileProfileSwitch(binding, { readOwnerState: async () => remote })).state, 'profile_reconciled')
  await assert.rejects(fs.stat(path.join(f.manager.lifecycleDirectory, 'profile-switch-pending.json')), { code: 'ENOENT' })
  assert.equal(await fs.readFile(attempt, 'utf8'), 'SYNTHETIC UNKNOWN RECEIPT')
  assert.deepEqual(await fs.readFile(path.join(history, `${options.requestId}.lifecycle.json`)), stateRaw)
})

test('profile preparation fixes original hashes, is reentrant, and blocks host startup without changing unknown history', async t => {
  const f = await fixture(t, { runtimeRequest: true }), store = f.manager.lifecycleStore
  await apply(f, f.a)
  const attempt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/original/receipt.json')
  await fs.mkdir(path.dirname(attempt), { recursive: true }); await fs.writeFile(attempt, 'SYNTHETIC UNKNOWN RECEIPT')
  const continuation = await captureSessionContinuation(f.config)
  await store.save({ ...(await store.load()), sessionContinuation: continuation })
  const configRaw = await fs.readFile(f.manager.configFile), lifecycleRaw = await fs.readFile(store.file)
  const profile = path.join(f.base, 'existing Pi profile'); await fs.mkdir(profile)
  const sha = value => createHash('sha256').update(value).digest('hex')
  const options = { root: f.root, requestId: randomUUID(), profile, configurationSha256: sha(configRaw), lifecycleSha256: sha(lifecycleRaw),
    continuationSha256: sha(JSON.stringify(continuation)), attemptsSha256: await attemptEvidence(f.config) }
  const pending = path.join(f.manager.lifecycleDirectory, 'profile-switch-pending.json')
  const release = await acquireLeases([`host:${f.root}`], f.manager.lifecycleDirectory)
  try { const result = await prepareProfileSwitch(options); assert.equal(result.state, 'deferred'); assert.equal(result.reason, 'endpoint_owned') } finally { await release() }
  await assert.rejects(prepareProfileSwitch(options, { checkpoint: async phase => { if (phase === 'before_prepare') await fs.appendFile(attempt, '!') } }), { code: 'deployment_profile_switch_evidence_changed' })
  await assert.rejects(fs.stat(pending), { code: 'ENOENT' })
  await fs.writeFile(attempt, 'SYNTHETIC UNKNOWN RECEIPT')
  await assert.rejects(prepareProfileSwitch(options, { checkpoint: async phase => { if (phase === 'prepared') throw new Error('simulated interruption') } }))
  assert.equal((await prepareProfileSwitch(options)).state, 'already_prepared')
  await assert.rejects(prepareProfileSwitch({ ...options, requestId: randomUUID() }), { code: 'deployment_profile_switch_pending_conflict' })
  const marker = await fs.readFile(pending)
  await assert.rejects(archiveProfileSwitch(options, { checkpoint: async phase => { if (phase === 'linked_configuration') throw new Error('synthetic link interruption') } }))
  await assert.rejects(archiveProfileSwitch(options, { checkpoint: async phase => { if (phase === 'archived_lifecycle') throw new Error('synthetic interruption') } }))
  assert.equal((await archiveProfileSwitch(options)).state, 'old_files_archived')
  const archive = path.join(f.manager.lifecycleDirectory, 'profile-switch-history')
  assert.deepEqual(await fs.readFile(path.join(archive, `${options.requestId}.configuration.json`)), configRaw)
  assert.deepEqual(await fs.readFile(path.join(archive, `${options.requestId}.lifecycle.json`)), lifecycleRaw)
  assert.deepEqual(await fs.readFile(pending), marker)
  const archivedConfig = path.join(archive, `${options.requestId}.configuration.json`)
  await fs.writeFile(archivedConfig, 'SYNTHETIC FOREIGN CHANGE')
  await assert.rejects(archiveProfileSwitch(options), { code: 'deployment_profile_switch_archive_conflict' })
  assert.equal(await fs.readFile(archivedConfig, 'utf8'), 'SYNTHETIC FOREIGN CHANGE')
  await observeAndStop(f.root, 'host_profile_switch_recovery_required')
  assert.deepEqual(await fs.readFile(f.manager.configFile), configRaw)
  assert.deepEqual(await fs.readFile(store.file), lifecycleRaw)
  assert.equal(await fs.readFile(attempt, 'utf8'), 'SYNTHETIC UNKNOWN RECEIPT')
  await fs.appendFile(attempt, '!')
  await assert.rejects(prepareProfileSwitch(options), { code: 'deployment_profile_switch_evidence_changed' })
})

test('portable program installs, updates, rolls back and runs the selected real foreground entry without copying official components', async t => {
  const f = await fixture(t)
  assert.equal((await apply(f, f.a)).state, 'selected')
  assert.equal((await apply(f, f.a)).state, 'already_selected')
  assert.equal((await apply(f, f.b, 'update')).state, 'selected')
  assert.equal((await f.manager.read()).current, f.b.hash)
  assert.equal((await programDeploymentMain(['rollback', '--root', f.root, '--manifest-sha256', f.a.hash])).state, 'selected')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./endpoint.mjs', import.meta.url)), 'deploy', 'run', '--root', f.root], { stdio: ['pipe', 'pipe', 'pipe'] })
  let output = '', stderr = ''; const ended = new Promise(resolve => child.once('close', code => resolve(code)))
  const timeout = setTimeout(() => child.kill(), 15000)
  try {
    child.stderr.on('data', c => { stderr += c }); child.stdout.on('data', c => {
      output += c
      if (!child.stdin.writableEnded && output.includes('"attention":"runtime_input_missing"')) child.stdin.end('{"action":"stop"}\n')
    })
    assert.equal(await ended, 0, stderr)
    assert.ok(output.trim().split('\n').map(JSON.parse).some(state => state.phase === 'running' && state.attention === 'runtime_input_missing'))
    const before = await fs.readFile(f.manager.file), release = await acquireLeases([`host:${f.root}`],f.manager.lifecycleDirectory)
    try { assert.equal((await apply(f, f.b, 'update')).reason, 'endpoint_owned') } finally { await release() }
    assert.deepEqual(await fs.readFile(f.manager.file), before)
  } finally { clearTimeout(timeout); if (child.exitCode === null) { child.kill(); await ended } }
  assert.equal((await apply(f, f.b, 'update')).state, 'selected')
  assert.ok(output.includes('"ready":false'))
  await preserve(f)
})

test('a stopped endpoint with recorded attention stays updatable; task evidence, external lock and incompatible state defer or reject without changing selected software or task files', async t => {
  const f = await fixture(t); await apply(f, f.a)
  const store = new StateStore(f.manager.lifecycleDirectory, f.config.deviceId), state = await store.load()
  await store.save({ ...state, attention: 'transfer_permission' })
  assert.equal((await apply(f, f.b, 'update')).state, 'selected')
  assert.equal((await store.load()).attention, 'transfer_permission')
  await programDeploymentMain(['rollback', '--root', f.root, '--manifest-sha256', f.a.hash])
  await store.save(state)
  const attempt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/opaque-attempt')
  await fs.mkdir(attempt, { recursive: true }); await fs.writeFile(path.join(attempt, 'receipt.json'), 'SYNTHETIC UNKNOWN ORIGINAL')
  assert.equal((await apply(f, f.b, 'update')).reason, 'task_handoff_unverified')
  assert.equal(await fs.readFile(path.join(attempt, 'receipt.json'), 'utf8'), 'SYNTHETIC UNKNOWN ORIGINAL')
  assert.equal((await f.manager.read()).current, f.a.hash)
  await fs.rm(path.dirname(attempt), { recursive: true }) // remove only this test's fixture
  const lock = f.manager.herdrMarker()
  await fs.mkdir(path.dirname(lock), { recursive: true })
  await fs.writeFile(lock, 'SYNTHETIC EXTERNAL OWNER')
  assert.equal((await apply(f, f.b, 'update')).reason, 'external_component_state_unverified')
  assert.equal(await fs.readFile(lock, 'utf8'), 'SYNTHETIC EXTERNAL OWNER')
  await fs.unlink(lock)
  f.b.manifest.state_profile = 'future-format'
  await fs.writeFile(path.join(f.b.directory, 'candidate.json'), JSON.stringify(f.b.manifest))
  f.b.hash = await digest(path.join(f.b.directory, 'candidate.json'))
  await assert.rejects(apply(f, f.b, 'update'), { code: 'candidate_state_profile_incompatible' })
  assert.equal((await f.manager.read()).current, f.a.hash)
  await preserve(f)
})

test('ordinary workspace checkpoint survives program changes and changed data roots cannot be treated as an empty first run', async t => {
  const f = await fixture(t), snapshot = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'session.json')
  await fs.mkdir(path.dirname(snapshot), { recursive: true })
  const raw = JSON.stringify({ version: 3, workspaces: [{ id: 'preserved', tabs: [{ panes: { p: { cwd: f.config.sourceRoot } } }] }] })
  await fs.writeFile(snapshot, raw)
  const state = await f.manager.lifecycleStore.load()
  await f.manager.lifecycleStore.save({ ...state, sessionContinuation: await captureSessionContinuation(f.config) })
  const journalBefore = await fs.readFile(f.manager.lifecycleStore.file)
  await apply(f, f.a); await apply(f, f.b, 'update')
  assert.equal(await fs.readFile(snapshot, 'utf8'), raw)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), journalBefore)
  await fs.writeFile(f.manager.configFile, JSON.stringify({ ...f.config, sourceRoot: path.join(f.base, 'new-empty-root') }))
  assert.equal((await programDeploymentMain(['rollback', '--root', f.root, '--manifest-sha256', f.a.hash])).reason, 'session_data_identity_changed')
  assert.equal((await f.manager.read()).current, f.b.hash)
})

for (const phase of ['stage_prepared', 'switch_prepared', 'switch_selected']) test(`N6 deploy run recovers ${phase} using the committed selection`, async t => {
  const f = await fixture(t, { runtimeRequest: true })
  await apply(f, f.a)
  if (phase !== 'stage_prepared') await f.manager.stage(f.b.directory, f.b.hash)
  const interrupted = await programDeployment(f.root, { checkpoint: point => {
    if (point === phase) throw new Error('simulated interruption')
  } })
  await assert.rejects(phase === 'stage_prepared' ? interrupted.stage(f.b.directory, f.b.hash) : interrupted.select(f.b.hash, 'update'), { code: 'deployment_operation_failed' })
  assert.ok((await f.manager.read()).pending)
  const input = new PassThrough(), output = new PassThrough()
  output.once('data', () => input.end('{"action":"stop"}\n'))
  assert.equal(await runSelectedProgram(f.root, { input, output }), 0)
  const recovered = await f.manager.read()
  assert.equal(recovered.pending, null)
  assert.equal(recovered.current, phase === 'switch_selected' ? f.b.hash : f.a.hash)
  assert.equal(recovered.previous, phase === 'switch_selected' ? f.a.hash : null)
  await preserve(f)
})

test('N10 previous release reads all three state files written by the current release', { skip: !process.env.ENDPOINT_PREVIOUS_READER_ROOT }, async t => {
  const f = await fixture(t, { runtimeRequest: true })
  const legacy = process.env.ENDPOINT_PREVIOUS_READER_ROOT
  const [oldDeployment, oldHost, oldLifecycle] = await Promise.all(['deployment.mjs', 'host.mjs', 'lifecycle.mjs'].map(file => import(pathToFileURL(path.join(legacy, file)).href)))
  await apply(f, f.a)
  const host = new ForegroundHost({ root: f.root, createTestRuntime: async ({ stateDirectory }) => {
    const children = new Set()
    const driver = {
      validate: async () => {}, hostStatus: async () => ({ running: false }),
      start: async component => { children.add(component) }, waitReady: async () => {},
      alive: component => children.has(component), stop: async component => { children.delete(component) },
    }
    return new EndpointLifecycle({ driver, store: new StateStore(stateDirectory, f.config.deviceId), acquire: async () => async () => {} })
  } })
  try {
    await host.start()
    assert.equal((await oldHost.readHostStatus(f.root)).runId, host.runId)
    assert.equal((await new oldLifecycle.StateStore(f.manager.lifecycleDirectory, f.config.deviceId).load()).phase, 'running')
    assert.equal((await oldDeployment.readDeploymentState(f.manager.layout, f.config.deviceId)).current, f.a.hash)
  } finally { if (host.release) await host.stop() }
})

test('altered selected host payload never executes', async t => {
  const f = await fixture(t); await apply(f, f.a); await f.manager.stage(f.b.directory, f.b.hash)
  const interrupted = await programDeployment(f.root, { checkpoint: async phase => { if (phase === 'switch_selected') throw new Error('fixture interruption') } })
  await assert.rejects(interrupted.select(f.b.hash, 'update'))
  assert.equal((await f.manager.recover()).manifestSha256, f.b.hash)
  const input = new PassThrough(), output = new PassThrough(); input.end('{"action":"stop"}\n')
  const target = path.join(f.manager.layout.packages, f.b.hash)
  await fs.appendFile(path.join(target, 'host.mjs'), '\nthrow new Error("MUST NEVER EXECUTE")')
  await assert.rejects(runSelectedProgram(f.root, { input, output }), { code: 'candidate_payload_changed' })
  // Failed verification releases only the launcher's own lease; no child started.
  const release = await acquireLeases([`host:${f.root}`], f.manager.lifecycleDirectory); await release()
  await preserve(f)
})

test('read-only or full publication keeps previous program; unknown files remain and candidate links reject', async t => {
  const f = await fixture(t); await apply(f, f.a); await f.manager.stage(f.b.directory, f.b.hash)
  const foreign = path.join(f.base, 'foreign-root')
  await fs.mkdir(path.join(foreign, 'config'), { recursive: true })
  await fs.writeFile(path.join(foreign, 'config/endpoint.json'), JSON.stringify(f.config))
  await fs.writeFile(path.join(foreign, 'user-original'), 'KEEP')
  await assert.rejects(programDeployment(foreign, { prepare: true }), { code: 'deployment_unowned_root_retained' })
  assert.deepEqual((await fs.readdir(foreign)).sort(), ['config', 'user-original'])
  const before = await fs.readFile(f.manager.file)
  for (const code of ['EACCES', 'ENOSPC']) {
    const manager = await programDeployment(f.root, { io: { ...fs, rename: async () => { throw Object.assign(new Error('injected'), { code }) } } })
    await assert.rejects(manager.select(f.b.hash, 'update'))
    assert.deepEqual(await fs.readFile(f.manager.file), before)
  }
  await fs.writeFile(path.join(f.root, 'original-user-file'), 'PRESERVE')
  assert.ok((await f.manager.inventory()).retainedUnknownEntries.includes('original-user-file'))
  await fs.symlink(f.a.directory, path.join(f.b.directory, 'linked-package'), 'junction')
  await assert.rejects(verifyCandidate(f.b.directory, f.b.hash), { code: 'candidate_link_rejected' })
  await preserve(f)
})


test('an unresolved handoff acknowledgement prevents program switching without clearing its evidence', async t => {
  const f = await fixture(t); await apply(f, f.a)
  const store = new StateStore(f.manager.lifecycleDirectory, f.config.deviceId)
  const request = { schema: 1, request_id: '11111111-1111-4111-8111-111111111111',
    host: { run_id: '22222222-2222-4222-8222-222222222222', root_sha256: 'a'.repeat(64), program_sha256: 'b'.repeat(64), configuration_sha256: 'c'.repeat(64) },
    native: { device_id: f.config.deviceId, runtime_id: f.config.runtimeId, instance_id: f.config.instanceId, session: f.config.session, herdr_pid: 123, herdr_generation: '123:456', connector_pid: 789, connector_nonce: 'synthetic-nonce' },
    gate: { connection_id: '33333333-3333-4333-8333-333333333333', device_id: f.config.deviceId, instance_id: f.config.instanceId, request_id: '44444444-4444-4444-8444-444444444444', revision: '1', paused: true, scope: 'owner_connection_instance' }, operations: [] }
  await store.recordHandoff(request)
  const before = await fs.readFile(store.file)
  assert.equal((await apply(f, f.b, 'update')).reason, 'host_handoff_unverified')
  assert.equal((await f.manager.read()).current, f.a.hash)
  assert.deepEqual(await fs.readFile(store.file), before)
  await preserve(f)
})

test('native configuration refuses rollback to a recorded Agenvo-only candidate without changing selection or external state', async t => {
  const f = await fixture(t)
  await apply(f, f.a); await apply(f, f.b, 'update')
  // A historical ownership receipt can still name an old candidate. New staging
  // must refuse it, and reading that receipt must not authorize rollback.
  const old = await programPackage(path.join(f.base, 'retired candidate'), 'legacy')
  await fs.cp(old.directory, path.join(f.manager.layout.packages, old.hash), { recursive: true })
  const state = await f.manager.read()
  state.packages.push({ hash: old.hash, profile: programProfileHash }); state.previous = old.hash
  await f.manager.write(state)
  const before = await fs.readFile(f.manager.file)
  await assert.rejects(programDeploymentMain(['rollback', '--root', f.root, '--manifest-sha256', old.hash]), { code: 'deployment_native_connector_missing' })
  assert.deepEqual(await fs.readFile(f.manager.file), before)
  await preserve(f)
})

test('UNC references refuse an old program reader before any workspace access or selector mutation', async t => {
  const f = await fixture(t, { runtimeRequest: true }); await apply(f, f.a)
  delete f.b.manifest.workspace_unc_source_root
  await fs.writeFile(path.join(f.b.directory, 'candidate.json'), JSON.stringify(f.b.manifest))
  const hash = await digest(path.join(f.b.directory, 'candidate.json'))
  await f.manager.stage(f.b.directory, hash)
  const before = await fs.readFile(f.manager.file)
  // Source-test injection only: do not mount or contact an invented share.
  f.manager.config = { ...f.config, sourceRoot: '\\\\synthetic-server\\share\\work' }
  const recorded = await f.manager.verifyOwned(await f.manager.read(), hash)
  await assert.rejects(f.manager.projectRoot(recorded), { code: 'deployment_unc_workspace_unsupported' })
  assert.deepEqual(await fs.readFile(f.manager.file), before)
  await preserve(f)
})

async function retainedFixture(t) {
  const f = await fixture(t, { runtimeRequest: true }); await apply(f, f.a)
  const attempt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/original/receipt.json')
  const raw = '{"state":"unknown","prompt_submitted":false,"attempt":1,"pi_session":"original","receipt":"retained-original"}'
  await fs.mkdir(path.dirname(attempt), { recursive: true }); await fs.writeFile(attempt, raw)
  const run = randomUUID(), statusFile = path.join(f.manager.lifecycleDirectory, 'host-status.json')
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']); await new Promise(resolve => child.once('exit', resolve))
  const status = { schema: 1, owner: 'windows-endpoint-host', runId: run, pid: child.pid, phase: 'stopped', attention: null, updatedAt: Date.now() }
  await fs.writeFile(statusFile, JSON.stringify(status))
  const logFile = path.join(f.root, 'logs/endpoint-host', run + '.jsonl')
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, JSON.stringify({ schema: 1, runId: run, phase: 'starting', at: status.updatedAt - 10000 }) + '\n')
  const state = await f.manager.lifecycleStore.load()
  await f.manager.lifecycleStore.save({ ...state, sessionContinuation: await captureSessionContinuation(f.config) })
  let observations = 0
  const options = { inspect: async () => ({ config: f.config, assertUnchanged() {} }),
    observe: async () => { observations++; return { oldHostAbsent: true, referencedProcessesAbsent: true } } }
  const manager = await programDeployment(f.root, options)
  await manager.stage(f.b.directory, f.b.hash)
  return { ...f, manager, options, attempt, raw, statusFile, logFile, observations: () => observations }
}

async function orphanRetentionFixture(t) {
  const f = await retainedFixture(t), state = await f.manager.lifecycleStore.load(), status = JSON.parse(await fs.readFile(f.statusFile))
  status.phase = 'running'; await fs.writeFile(f.statusFile, JSON.stringify(status))
  return f
}

test('a verified stopped native program update retains a stale official marker without deleting it or replaying unknown history', async t => {
  const f = await retainedFixture(t)
  const marker = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'herdr.sock')
  const generation = '12345:1770000000000000000'
  await fs.mkdir(path.dirname(marker), { recursive: true }); await fs.writeFile(marker, generation)
  f.manager.observe = async () => ({ oldHostAbsent: true, referencedProcessesAbsent: true, herdrAbsent: true })
  const state = await fs.readFile(f.manager.lifecycleStore.file)
  assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'selected')
  assert.equal(await fs.readFile(marker, 'utf8'), generation)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), state)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
  await preserve(f)
})

for (const kind of ['missing_status_proof', 'live_server', 'unknown_probe', 'malformed_marker']) test(`a retained Herdr marker refuses ${kind} without altering selection or task evidence`, async t => {
  const f = await retainedFixture(t), marker = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'herdr.sock')
  const generation = kind === 'malformed_marker' ? 'not-an-official-marker' : '12345:1770000000000000000'
  await fs.mkdir(path.dirname(marker), { recursive: true }); await fs.writeFile(marker, generation)
  f.manager.observe = async () => {
    if (kind === 'unknown_probe') throw new Error('synthetic unreadable native status')
    return { oldHostAbsent: true, referencedProcessesAbsent: true,
      ...(kind === 'missing_status_proof' ? {} : { herdrAbsent: kind !== 'live_server' }) }
  }
  const journal = await fs.readFile(f.manager.file), state = await fs.readFile(f.manager.lifecycleStore.file)
  if (['live_server', 'missing_status_proof', 'unknown_probe'].includes(kind)) await assert.rejects(f.manager.select(f.b.hash, 'update'))
  else assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'deferred')
  assert.deepEqual(await fs.readFile(f.manager.file), journal)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), state)
  assert.equal(await fs.readFile(marker, 'utf8'), generation)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
})

for (const kind of ['generation', 'removed', 'live_server', 'attempt']) test(`a retained Herdr marker rechecks ${kind} at selector publication`, async t => {
  const f = await retainedFixture(t), marker = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'herdr.sock')
  await fs.mkdir(path.dirname(marker), { recursive: true }); await fs.writeFile(marker, '12345:1770000000000000000')
  let changed = false
  f.manager.observe = async () => ({ oldHostAbsent: true, referencedProcessesAbsent: true, herdrAbsent: !(changed && kind === 'live_server') })
  f.manager.checkpoint = async phase => {
    if (phase !== 'journal_file_synced') return
    changed = true
    if (kind === 'generation') await fs.writeFile(marker, '12345:1770000000000000001')
    if (kind === 'removed') await fs.unlink(marker)
    if (kind === 'attempt') await fs.appendFile(f.attempt, '\n')
    await f.manager.retained.reobserve()
    await f.manager.workBaseline()
  }
  const journal = await fs.readFile(f.manager.file), state = await fs.readFile(f.manager.lifecycleStore.file)
  await assert.rejects(f.manager.select(f.b.hash, 'update'), { code: kind === 'live_server' ? 'deployment_retained_processes_unknown' :
    kind === 'attempt' ? 'deployment_retained_work_changed' : 'deployment_herdr_marker_changed' })
  assert.deepEqual(await fs.readFile(f.manager.file), journal)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), state)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw + (kind === 'attempt' ? '\n' : ''))
})

test('a retained marker needs the same recovery proof even when the attempt directory is empty', async t => {
  const f = await retainedFixture(t), marker = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'herdr.sock')
  await fs.rm(path.dirname(path.dirname(f.attempt)), { recursive: true }) // this fixture's own synthetic task only
  await fs.mkdir(path.dirname(marker), { recursive: true }); await fs.writeFile(marker, '12345:1770000000000000000')
  f.manager.observe = async () => ({ oldHostAbsent: true, referencedProcessesAbsent: true, herdrAbsent: true })
  assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'selected')
  assert.equal(await fs.readFile(marker, 'utf8'), '12345:1770000000000000000')
})

test('orphaned-running recovery permits the compatible program switch without restarting the old home-mapped host', async t => {
  const f = await orphanRetentionFixture(t), before = await fs.readFile(f.manager.lifecycleStore.file)
  assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'selected')
  assert.equal((await f.manager.read()).current, f.b.hash)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), before)
  assert.equal(JSON.parse(await fs.readFile(f.statusFile)).phase, 'running', 'never fabricate an original clean exit')
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
})

test('compatible stopped program switch retains the original durable unknown checkpoint and never claims a business handoff', async t => {
  const f = await retainedFixture(t), before = await fs.readFile(f.manager.lifecycleStore.file)
  assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'selected')
  assert.equal((await f.manager.read()).current, f.b.hash)
  assert.equal(f.observations(), 5, 'both work observations and all three atomic publications recheck native absence')
  assert.equal(f.manager.retained.attempts, await attemptEvidence(f.config))
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
  assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), before)
  // A fresh updater can recover/read the same durable evidence; no new ledger.
  const fresh = await programDeployment(f.root, f.options)
  assert.equal((await fresh.select(f.b.hash, 'update')).state, 'already_selected')
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
  await preserve(f)
})

test('a component appearing at atomic selector publication still blocks a historical program switch', async t => {
  const f = await retainedFixture(t), before = await fs.readFile(f.manager.file)
  let calls = 0
  f.manager.observe = async () => ({ oldHostAbsent: ++calls < 2, referencedProcessesAbsent: true })
  await assert.rejects(f.manager.select(f.b.hash, 'update'), { code: 'deployment_retained_processes_unknown' })
  assert.deepEqual(await fs.readFile(f.manager.file), before)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
})

test('interrupted retained-history selection requires recovery and preserves the same unknown bytes across a fresh updater', async t => {
  const f = await retainedFixture(t), interrupted = await programDeployment(f.root, { ...f.options, checkpoint: async phase => {
    if (phase === 'switch_selected') throw new Error('synthetic process interruption after selection')
  } })
  await assert.rejects(interrupted.select(f.b.hash, 'update'))
  const pending = await interrupted.read(); assert.equal(pending.current, f.b.hash); assert.equal(pending.pending.phase, 'selected')
  const fresh = await programDeployment(f.root, f.options)
  assert.equal((await fresh.recover()).state, 'recovered')
  assert.equal((await fresh.read()).pending, null)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
  await preserve(f)
})

for (const kind of ['agent_history', 'native_unknown']) test(`historical retention refuses ${kind} without changing original task or selection`, async t => {
  const f = await retainedFixture(t), state = await f.manager.lifecycleStore.load()
  if (kind === 'agent_history') { const snapshot = path.join(f.config.herdrConfigRoot, 'sessions', f.config.session, 'session.json'); await fs.mkdir(path.dirname(snapshot), { recursive: true }); await fs.writeFile(snapshot, JSON.stringify({ version: 3, workspaces: [{ id: 'original', tabs: [{ panes: { p: { cwd: f.config.sourceRoot, agent_session: { original: true } } } }] }] })) }
  if (kind === 'native_unknown') f.manager.observe = async () => { throw new Error('synthetic unknown native ownership') }
  const attempt = await fs.readFile(f.attempt), journal = await fs.readFile(f.manager.lifecycleStore.file)
  try { const result = await f.manager.select(f.b.hash, 'update'); assert.equal(result.state, 'deferred') }
  catch (error) { assert.equal(kind, 'native_unknown'); assert.ok(error.code) }
  assert.equal((await f.manager.read()).current, f.a.hash)
  assert.deepEqual(await fs.readFile(f.attempt), attempt); assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), journal)
  await preserve(f)
})

for (const changed of ['attempt', 'status', 'configuration', 'lifecycle']) test(`retained evidence CAS rejects ${changed} changed after native observation`, async t => {
  const f = await retainedFixture(t)
  f.manager.observe = async () => {
    const file = { attempt: f.attempt, status: f.statusFile, configuration: f.manager.configFile, lifecycle: f.manager.lifecycleStore.file }[changed]
    await fs.appendFile(file, '\n')
    return { oldHostAbsent: true, referencedProcessesAbsent: true }
  }
  await assert.rejects(f.manager.select(f.b.hash, 'update'), error => /^deployment_(retained_work_changed|configuration_changed)$/.test(error.code))
  assert.equal((await f.manager.read()).current, f.a.hash)
})

test('attempt created after selector fsync cannot race the stopped-program switch even from an initially empty history', async t => {
  const f = await fixture(t); await apply(f, f.a); await f.manager.stage(f.b.directory, f.b.hash)
  const receipt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/concurrent/receipt.json')
  const manager = await programDeployment(f.root, { checkpoint: async phase => {
    if (phase === 'journal_file_synced') { await fs.mkdir(path.dirname(receipt), { recursive: true }); await fs.writeFile(receipt, 'CONCURRENT ORIGINAL; DO NOT DELETE') }
  } })
  const before = await fs.readFile(manager.file)
  await assert.rejects(manager.select(f.b.hash, 'update'), { code: 'deployment_retained_work_changed' })
  assert.deepEqual(await fs.readFile(manager.file), before)
  assert.equal(await fs.readFile(receipt, 'utf8'), 'CONCURRENT ORIGINAL; DO NOT DELETE')
})

test('actual CLI reports deferred with exit2 and completed selection with exit0', async t => {
  const f = await fixture(t); await apply(f, f.a)
  async function cli() {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./endpoint.mjs', import.meta.url)), 'deploy', 'update', '--root', f.root, '--source', f.b.directory, '--manifest-sha256', f.b.hash], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''; child.stdout.on('data', x => { out += x }); child.stderr.on('data', x => { err += x })
    const timer = setTimeout(() => child.kill(), 15000)
    try { const code = await new Promise(resolve => child.once('close', resolve)); assert.equal(err, ''); return { code, result: JSON.parse(out) } }
    finally { clearTimeout(timer) }
  }
  const release = await acquireLeases([`host:${f.root}`], f.manager.lifecycleDirectory)
  try { const denied = await cli(); assert.equal(denied.code, 2); assert.equal(denied.result.state, 'deferred'); assert.equal(denied.result.reason, 'endpoint_owned') }
  finally { await release() }
  const selected = await cli(); assert.equal(selected.code, 0); assert.equal(selected.result.state, 'selected')
  const attempt = path.join(f.config.sourceRoot, '.memoh-computer/attempts/unverified/receipt.json')
  await fs.mkdir(path.dirname(attempt), { recursive: true }); await fs.writeFile(attempt, 'UNVERIFIED ORIGINAL')
  const history = await cli(); assert.equal(history.code, 2); assert.equal(history.result.reason, 'task_handoff_unverified')
  assert.equal(await fs.readFile(attempt, 'utf8'), 'UNVERIFIED ORIGINAL')
  await preserve(f)
})

async function stoppedObservationRetention(t) {
  const f = await retainedFixture(t), state = await f.manager.lifecycleStore.load(), status = JSON.parse(await fs.readFile(f.statusFile))
  status.attention = 'herdr_observation_unknown'; await fs.writeFile(f.statusFile, JSON.stringify(status))
  await f.manager.lifecycleStore.save({ ...state, phase: 'stopped', attention: 'herdr_observation_unknown' })
  return f
}
test('stopped observation recheck permits a compatible update while preserving original status and unknown receipt', async t => {
  const f = await stoppedObservationRetention(t), status = await fs.readFile(f.statusFile), state = await fs.readFile(f.manager.lifecycleStore.file)
  assert.equal((await f.manager.select(f.b.hash, 'update')).state, 'selected')
  assert.deepEqual(await fs.readFile(f.statusFile), status); assert.deepEqual(await fs.readFile(f.manager.lifecycleStore.file), state)
  assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
})
test('stopped observation update retains live_component rejection', async t => {
  const f = await stoppedObservationRetention(t)
  f.manager.observe = async () => ({ oldHostAbsent: true, referencedProcessesAbsent: false })
  const before = await fs.readFile(f.manager.file)
  await assert.rejects(f.manager.select(f.b.hash, 'update'), { code: 'deployment_retained_processes_unknown' })
  assert.deepEqual(await fs.readFile(f.manager.file), before); assert.equal(await fs.readFile(f.attempt, 'utf8'), f.raw)
})
