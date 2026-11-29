// Actual official Runtime CLI + Herdr, controlled by the public endpoint host.
// Synthetic loopback control/model peers; no production TLS, NAS or model grant.
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createServer } from 'node:http'
import { spawn, spawnSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { catalog, managedEnvironment, programPaths, transferEnvironment, transferLocations } from '../endpoint.mjs'
import { inspectInstalled, inspectInstalledTransfer } from '../installed.mjs'
import { createRuntimePeer } from './native-runtime-peer.mjs'
import { isFreshPiShellPrompt, piWorkloadWrapper, piWorkloadEvidence } from './pi-workload-diagnostics.mjs'
import { startPiModelFixture, fixtureProvider, fixtureModel, fixtureFile, fixtureBytes, fixtureOutput } from './pi-model-fixture.mjs'

assert.equal(process.platform, 'win32', 'native runtime fixture requires Windows')
assert.ok(process.argv.length >= 5 && process.argv.length <= 7, 'official bundle, runtime package, fresh root, optional candidate and source file probe')
const bundle = await fs.realpath(process.argv[2]), runtimePackage = await fs.realpath(process.argv[3])
await fs.mkdir(process.argv[4])
const root = await fs.realpath(process.argv[4]), candidate = process.argv[5] ? await fs.realpath(process.argv[5]) : null
const node = path.join(bundle, 'node/node.exe'), hostRoot = path.join(root, 'host'), external = path.join(root, 'official configuration')
// The official enrollment reader validates owners all the way to the volume
// root. RUNNER_TEMP's D: namespace failed that unchanged check in 40185674832.
// Use a fresh child of the CI user's home (the official enrollment namespace),
// without touching .memoh, any existing enrollment, or any ancestor's ACL.
const enrollmentParent = await fs.realpath(os.homedir())
const enrollmentRoot = path.join(enrollmentParent, `endpoint-native-enrollment-${randomUUID()}`)
const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const endpoint = path.join(candidate || path.dirname(fileURLToPath(new URL('../endpoint.mjs', import.meta.url))), 'endpoint.mjs')
const key = `mrk_${'c'.repeat(64)}`, teamId = randomUUID(), runtimeId = randomUUID()
const { default: WebSocket } = await import(pathToFileURL(path.join(bundle, 'node_modules/ws/index.js')))
const sourceRoot = path.join(external, 'work')
assert.notEqual(sourceRoot, await fs.realpath(os.homedir()), 'project root must not be the user home')
const peer = await createRuntimePeer({ WebSocket, key, teamId, version: catalog.nativeRuntime.version, workspaceBase: sourceRoot })
const model = await startPiModelFixture({ holdWrite: true, holdCompletion: true })
const config = {
  schema: 3,
  programs: { node, herdr: path.join(bundle, 'herdr/herdr.exe'), piPackage: path.join(bundle, 'node_modules/@earendil-works/pi-coding-agent'),
    piBin: path.join(bundle, 'node_modules/.bin'), gitRoot: path.join(bundle, 'git'), connectorPackage: runtimePackage },
  connector: { kind: 'memoh-runtime', enrollmentFile: path.join(enrollmentRoot, 'runtime.json') },
  sourceRoot, herdrConfigRoot: path.join(external, 'config/herdr'), herdrStateRoot: path.join(external, 'state/herdr'),
  piConfigDir: path.join(external, 'pi'), deviceId: runtimeId, runtimeId, instanceId: 'native-runtime-fixture', session: 'native-runtime-fixture',
  transfer: { pluginRoot: path.join(candidate || bundle, 'transfer'), nasOrigin: 'https://127.0.0.1:1/api' },
  transferConfigDir: path.join(external, 'native-file/config'), transferStateDir: path.join(external, 'native-file/state'),
}
const transfer = transferLocations(config), credential = 'synthetic-native-runtime-empty-queue'
const piWork = path.join(sourceRoot, 'pi-reconnect'), piSessions = path.join(piWork, 'sessions'), piSession = randomBytes(32).toString('hex')
const piArgs = [programPaths(config).pi, '--mode', 'json', '--provider', fixtureProvider, '--model', fixtureModel,
  '--session-dir', piSessions, '--session-id', piSession, '--tools', 'write', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files']
const original = new Map([
  [config.connector.enrollmentFile, JSON.stringify({ schemaVersion: 1, serverUrl: peer.origin, key, teamId, insecureLocalhost: true })],
  [path.join(config.herdrConfigRoot, 'config.toml'), '[update]\nversion_check = false\nmanifest_check = false\n'],
  // InstalledPluginInfo requires name even for disabled entries; Herdr reloads
  // actions from this exact producer manifest before checking enabled=false.
  [path.join(config.herdrConfigRoot, 'plugins.json'), JSON.stringify([{ plugin_id: 'memoh.delivery', name: 'Memoh delivery storage', enabled: false, version: catalog.components.transfer.version, plugin_root: transfer.root, manifest_path: path.join(transfer.root, 'herdr-plugin.toml') }])],
  [path.join(transfer.config, 'transfer.json'), JSON.stringify({ version: 1, origin: transfer.origin, source_root: config.sourceRoot })],
  [path.join(transfer.config, 'device.credential'), credential],
  [path.join(config.piConfigDir, 'auth.json'), '{}'],
  [path.join(config.piConfigDir, 'models.json'), JSON.stringify(model.models)],
  [path.join(piWork, 'run-pi.cjs'), "process.env.PI_OFFLINE='1';\n" + piWorkloadWrapper(node, piArgs, piWork, config.piConfigDir)],
  // These are inert preservation markers, not fabricated old task journals.
  [path.join(config.herdrConfigRoot, 'plugins/config/memoh.delivery/unselected-fixture.txt'), 'old plugin configuration stays in place'],
  [path.join(config.herdrStateRoot, 'plugins/memoh.delivery/unselected-fixture.txt'), 'old plugin state stays in place'],
  [path.join(config.sourceRoot, 'native-runtime-workload.cjs'), "const fs=require('node:fs'); fs.appendFileSync('invocations.txt','once\\n'); let n=0; const write=()=>fs.writeFileSync('progress.txt',String(++n)); write(); setInterval(write,200);\n"],
])
const hostConfig = path.join(hostRoot, 'config/endpoint.json'), activation = path.join(hostRoot, 'config/runtime.json')
const setupInput = path.join(root,'setup-input.json')
original.set(candidate ? setupInput : hostConfig, JSON.stringify(config))
if (!candidate) original.set(activation, JSON.stringify({ schema: 2, mode: 'existing-installations', transfer: 'existing-queue' }))
const directories = new Set()
for (const file of original.keys()) {
  if (file === config.connector.enrollmentFile) continue
  let directory = path.dirname(file)
  while (directory !== root) { directories.add(directory); directory = path.dirname(directory) }
}
for (let directory = transfer.state; directory !== root; directory = path.dirname(directory)) directories.add(directory)
directories.add(piSessions)
const input = path.join(root, 'private-native-runtime-fixture.json')
await fs.writeFile(input, JSON.stringify({ root, items: [...[...directories].sort((a, b) => a.length - b.length).map(p => ({ kind: 'directory', path: p })), ...[...original].filter(([p]) => p !== config.connector.enrollmentFile).map(([p, content]) => ({ kind: 'file', path: p, content }))] }))
const made = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./private-fixture.ps1', import.meta.url)), '-InputFile', input], { encoding: 'utf8', timeout: 30000, maxBuffer: 65536 })
assert.equal(made.status, 0, 'fresh private native Runtime fixture must be created without changing existing ACLs')
// The temporary input is not a product auth file. Remove its synthetic key copy;
// preserve all actual enrolled/configuration bytes until fixture verification.
await fs.rm(input)
await fs.writeFile(input, JSON.stringify({ root: enrollmentParent, items: [
  { kind: 'directory', path: enrollmentRoot },
  { kind: 'file', path: config.connector.enrollmentFile, content: original.get(config.connector.enrollmentFile) },
] }))
const enrolledFixture = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./private-fixture.ps1', import.meta.url)), '-InputFile', input], { encoding: 'utf8', timeout: 30000, maxBuffer: 65536 })
await fs.rm(input)
assert.equal(enrolledFixture.status, 0, 'fresh CI-home enrollment must be created without changing existing ACLs')
const env = managedEnvironment(config), marker = path.join(config.herdrConfigRoot, 'sessions', config.session, 'herdr.sock')
const hosts = new Set(), checks = [], retainedFixtureProcesses = new Set()
const checked = name => { checks.push(name); process.stdout.write(JSON.stringify({ nativeRuntimeCheck: name, state: 'passed' }) + '\n') }
async function stage(name, action) {
  const started = Date.now()
  process.stdout.write(JSON.stringify({ nativeRuntimeStage: name, state: 'started' }) + '\n')
  try {
    const result = await action()
    process.stdout.write(JSON.stringify({ nativeRuntimeStage: name, state: 'passed', elapsedMs: Date.now() - started }) + '\n')
    return result
  } catch (error) {
    const code = typeof error.code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(error.code) ? error.code : 'fixture_stage_failed'
    let input = 'not_identified'
    // Never print raw messages, command output, credentials or arbitrary paths.
    // A missing captured package member may be reported only beneath one of
    // these explicitly supplied disposable fixture/code roots.
    if (typeof error.path === 'string') for (const [label, base] of [['fixture', root], ['runtime-package', runtimePackage], ['candidate', candidate], ['official-bundle', bundle]]) {
      if (!base) continue
      const relative = path.relative(base, error.path)
      if (relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) { input = `${label}/${relative.split(path.sep).join('/')}`; break }
    }
    process.stdout.write(JSON.stringify({ nativeRuntimeStage: name, state: 'failed', elapsedMs: Date.now() - started, code, input }) + '\n')
    throw new Error(`native Runtime fixture ${name}: ${code}`)
  }
}
async function bounded(promise, ms, reason) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(reason)), ms) })]) }
  finally { clearTimeout(timer) }
}
async function eventually(predicate, message, ms = 30000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (await predicate()) return; await delay(100) }
  throw new Error(message)
}
// This positive recovery fixture requires an absent ORIGINAL PID. Keep an OS
// handle to our still-running child until recovery ends, so a later probe or
// unrelated fixture cannot reuse its PID. Production PID-reuse refusal stays.
async function retainFixtureProcess(host) {
  assert.equal(host.child.exitCode, null)
  const pid = host.child.pid
  return retainFixtureProcessId(pid)
}
async function retainFixtureProcessId(pid, label = 'original_fixture') {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const script = `$ErrorActionPreference='Stop'; $p=[Diagnostics.Process]::GetProcessById(${pid}); try { $h=$p.Handle; [Console]::Out.WriteLine('retained'); if ([Console]::ReadLine() -ne 'release') { throw 'fixture handle release missing' } } finally { $p.Dispose() }`
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe','pipe','pipe'], windowsHide: true })
  let ready = false, output = '', bytes = 0
  const closed = new Promise(resolve => child.once('close', code => resolve(code)))
  child.stdin.on('error', () => {})
  child.stdout.on('data', chunk => { output += chunk; bytes += chunk.length; ready = output === 'retained\r\n' || output === 'retained\n' })
  child.stderr.on('data', chunk => { bytes += chunk.length })
  const holder = { async release() {
    child.stdin.end('release\n')
    assert.equal(await bounded(closed, 10000, 'fixture process handle release deadline'), 0)
    retainedFixtureProcesses.delete(holder)
  } }
  retainedFixtureProcesses.add(holder)
  await eventually(() => { assert.ok(bytes < 1024); assert.equal(child.exitCode, null); return ready }, 'fixture process handle acquisition deadline', 10000)
  return { async observeAbsent() {
    const script = `$ErrorActionPreference='Stop'; $end=[DateTime]::UtcNow.AddSeconds(10); do { $rows=@(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -OperationTimeoutSec 3); if ($rows.Count -eq 0) { [Console]::Out.WriteLine('observed_absent'); exit 0 }; Start-Sleep -Milliseconds 100 } while ([DateTime]::UtcNow -lt $end); throw 'original fixture host still observed'`
    const result = await promisify(execFile)(powershell, ['-NoProfile','-NonInteractive','-Command',script], { timeout: 15000, maxBuffer: 1024, windowsHide: true, shell: false })
    assert.equal(result.stdout.trim(), 'observed_absent')
    process.stdout.write(JSON.stringify({ nativeRuntimeRecoveryPrerequisite: `${label}_pid_absent_with_handle_retained` }) + '\n')
  } }
}
function launch(command = 'host', runRoot = hostRoot) {
  const child = spawn(node, [endpoint, command, 'run', '--root', runRoot], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buffer = '', bytes = 0, closed = false, stopSent = false, invalidOutput = false, secretLeaked = false
  const states = [], done = new Promise(resolve => child.once('close', code => { closed = true; resolve(code) }))
  const inspect = chunk => { bytes += chunk.length; if ([key, credential].some(secret => chunk.toString().includes(secret))) secretLeaked = true }
  child.stderr.on('data', inspect)
  child.stdout.on('data', chunk => {
    inspect(chunk); buffer += chunk
    const lines = buffer.split('\n'); buffer = lines.pop()
    for (const line of lines) { try { states.push(JSON.parse(line)) } catch { invalidOutput = true } }
  })
  child.stdin.on('error', () => {})
  const item = { child, states, done,
    async until(predicate, ms = 120000) {
      await eventually(() => {
        assert.ok(bytes <= 1024 ** 2 && !invalidOutput && !secretLeaked, 'host output must remain bounded structured and secret-free')
        assert.equal(peer.counts.invalid, 0, 'real Runtime handshake must match the fixed fixture protocol/configuration')
        const found = states.at(-1)
        if (found && predicate(found)) return true
        assert.equal(closed, false, 'host ended before required native Runtime observation')
        if (found?.attention && !predicate(found)) throw new Error(`native Runtime host attention: ${found.attention}`)
        return false
      }, 'native Runtime host observation deadline', ms)
      return states.at(-1)
    },
    async stop() {
      if (!closed && !stopSent) { stopSent = true; child.stdin.end('{"action":"stop"}\n') }
      const code = await bounded(done, 25000, 'native Runtime host stop/stdio close deadline')
      hosts.delete(item)
      assert.ok(!secretLeaked && !invalidOutput, 'host final output must remain structured and secret-free')
      return code
    },
  }
  hosts.add(item); return item
}
async function herdrOutput(args) {
  const result = await promisify(execFile)(config.programs.herdr, ['--session', config.session, ...args], { env, cwd: config.sourceRoot, encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true })
  return result.stdout
}
async function herdr(args) { return JSON.parse(await herdrOutput(args)) }
async function rejectLegacyAction() {
  // Real official handler rejects before starting a plugin command. Its fixed
  // derived paths are never redirected to the host's explicit native pair.
  await assert.rejects(herdrOutput(['plugin', 'action', 'invoke', 'advance-delivery', '--plugin', 'memoh.delivery']), error => {
    if (error.killed || error.signal || error.code !== 1) return false
    try { const response = JSON.parse(error.stderr); return response.id === 'cli:plugin' && response.error?.code === 'plugin_disabled' }
    catch { return false }
  })
  assert.deepEqual(await transferCLI('lifecycle-summary'), emptyQueue)
  for (const file of [path.join(config.herdrConfigRoot, 'plugins.json'),
    path.join(config.herdrConfigRoot, 'plugins/config/memoh.delivery/unselected-fixture.txt'),
    path.join(config.herdrStateRoot, 'plugins/memoh.delivery/unselected-fixture.txt')]) assert.equal(await fs.readFile(file, 'utf8'), original.get(file))
}
async function transferCLI(action) {
  assert.ok(['probe', 'lifecycle-summary'].includes(action), 'read-only transfer observation')
  const result = await promisify(execFile)(path.join(transfer.root, 'transferqueue.exe'), ['-action', action], {
    env: transferEnvironment(config), cwd: config.sourceRoot, encoding: 'utf8', timeout: 30000, maxBuffer: 16384, windowsHide: true,
  })
  return JSON.parse(result.stdout)
}
const emptyQueue = { schema: 'memoh.delivery.lifecycle.v1', state: 'idle', next_due_at: null, error_class: 'none' }
const idleConsumer = { state: 'idle', attention: null }
async function ping(generation) {
  assert.match(generation, /^\d+:\d+$/)
  const { NativeDriver } = await import(pathToFileURL(path.join(path.dirname(endpoint), 'lifecycle.mjs')))
  const observed = await new NativeDriver(config).hostStatus()
  assert.equal(observed.running, true)
  assert.equal(observed.endpoint_compatible, true)
}
async function progress() { try { return Number(await fs.readFile(path.join(config.sourceRoot, 'progress.txt'), 'utf8')) } catch (error) { if (error.code === 'ENOENT') return 0; throw error } }
let primaryError = null, piReconnectPhase = 'not_started'
try {
  await stage('required_inputs', async () => {
    for (const [file, content] of original) assert.deepEqual(await fs.readFile(file), Buffer.from(content), 'private fixture must preserve every original configuration byte')
    const p = programPaths(config)
    for (const file of [...original.keys(), p.node, p.herdr, p.pi, p.connector, p.git, path.join(p.gitRoot, 'cmd/git.exe'),
      path.join(p.piBin, 'pi'), path.join(p.piBin, 'pi.cmd'), path.join(config.programs.piPackage, 'package.json'), path.join(runtimePackage, 'package.json')]) assert.ok((await fs.stat(file)).isFile())
    for (const directory of [config.sourceRoot, config.herdrConfigRoot, config.herdrStateRoot, config.piConfigDir, transfer.config, transfer.state]) assert.ok((await fs.stat(directory)).isDirectory())
  })
  const installation = await stage('official_installation_preflight', () => inspectInstalled(config))
  process.stdout.write(JSON.stringify({ nativeRuntimePreflightVersions: installation.versions }) + '\n')
  if (process.argv[6]) await stage('official_enrollment_read', async () => {
    // This unchanged fixed-source reader is built only for CI, never shipped or
    // substituted for the real CLI. It checks bytes/ACLs without writes/network.
    const { readPrivateFile } = await import(pathToFileURL(await fs.realpath(process.argv[6])))
    try { assert.equal(await readPrivateFile(config.connector.enrollmentFile), original.get(config.connector.enrollmentFile)) }
    catch (error) {
      const diagnostic = String(error.stderr || error.message || '')
      const reasons = [
        ['Runtime path cannot be a reparse point', 'runtime_enrollment_reparse'],
        ['Runtime path has an untrusted owner', 'runtime_enrollment_owner'],
        ['Runtime path grants unsafe access to another account', 'runtime_enrollment_access'],
        ['runtime file changed while opening', 'runtime_enrollment_changed'],
      ]
      // Original PowerShell errors can contain their whole encoded command.
      // Output only a known category; never emit paths, ACLs or file content.
      const code = reasons.find(([text]) => diagnostic.includes(text))?.[1] || 'runtime_enrollment_read_unclassified'
      throw Object.assign(new Error(code), { code })
    }
  })
  // Summary deliberately opens existing storage only. The native probe creates
  // this fresh empty queue; neither action admits work or sends a NAS request.
  assert.equal((await stage('transfer_inventory_preflight', () => inspectInstalledTransfer(config))).source, catalog.components.transfer.revision)
  await stage('empty_queue_initialize', async () => {
    assert.deepEqual(await transferCLI('probe'), { storage: 'available', device_configuration: 'required', profile: 'native-profile-v1' })
    assert.deepEqual(await transferCLI('lifecycle-summary'), emptyQueue)
  })
  const matrixDir = path.join(hostRoot,'data/endpoint'), matrixJournal = path.join(matrixDir,'lifecycle.json')
  const sessionFile = path.join(path.dirname(marker),'session.json')
  if (candidate) {
    const hash = createHash('sha256').update(await fs.readFile(path.join(candidate,'candidate.json'))).digest('hex')
    const setup = spawnSync(node,[endpoint,'setup','--root',hostRoot,'--from',setupInput,'--source',candidate,'--manifest-sha256',hash,'--transfer','existing-queue'],{encoding:'utf8'})
    const result = JSON.parse(setup.stdout)
    assert.equal(result.state,'prepared'); assert.equal(result.deployment.manifestSha256,hash); assert.equal(result.deployment.state,'selected')
    assert.equal(setup.status,2); assert.deepEqual(result.preflight.checks.filter(c => c.state === 'blocked').map(c => c.code),['native_file_principal_mapping_unverified'])
    assert.deepEqual(JSON.parse(await fs.readFile(activation,'utf8')), {schema:2,mode:'existing-installations',transfer:'existing-queue'})
    original.set(activation,await fs.readFile(activation,'utf8')); original.set(hostConfig,await fs.readFile(hostConfig,'utf8'))
  }
  if (candidate) for (const phase of ['stopped','starting','running','stopping','needs_attention']) {
    for (const attention of [null,'herdr_ownership_unverified','connector_stop_unknown','herdr_stop_unknown','host_observation_write_failed']) {
      const state = {schema:1,identity:runtimeId,phase,attention,restarts:[]}
      await fs.writeFile(matrixJournal,JSON.stringify(state));await fs.writeFile(path.join(matrixDir,'host-status.json'),'{')
      await fs.writeFile(path.join(matrixDir,'.host-status-stale.tmp'),'{}')
      if (!attention) await fs.rm(sessionFile,{force:true})
      const cell = launch('deploy'); await cell.until(s => s.phase === 'running' && s.connection === 'online_snapshot')
      assert.equal(await cell.stop(),0)
      checked(`host_matrix_${phase}_${attention || 'null'}`)
    }
  }
  const faultRoot = path.join(root,'transfer-host')
  await fs.mkdir(faultRoot); await fs.cp(path.join(hostRoot,'config'),path.join(faultRoot,'config'),{recursive:true})
  let host = launch('host',faultRoot)
  const awaitOnline = item => item.until(s => s.phase === 'running' && s.connection === 'online_snapshot')
  const queue = path.join(transfer.state,'deliveries-v1'), preservedQueue = queue+'-fixture-original'
  await awaitOnline(host); await fs.rename(queue,preservedQueue); await fs.writeFile(queue,'SYNTHETIC QUEUE FAULT')
  const transferFault = item => item.until(s => s.phase === 'running' && s.transfer?.attention && s.connection === 'online_snapshot')
  const fault = await transferFault(host)
  for (const component of ['herdr','connector']) {
    const status = await awaitOnline(host), connections = peer.counts.connections
    const records = (await fs.readFile(path.join(faultRoot,'logs/endpoint-host',status.runId+'.jsonl'),'utf8')).trim().split('\n').map(JSON.parse)
    const child = records.flatMap(row => row.componentDiagnostics || []).filter(row => row.component === component).at(-1)
    assert.ok(child?.pid && child.pid !== host.child.pid)
    const image = component === 'herdr' ? config.programs.herdr : node
    const script = `$ErrorActionPreference='Stop';$p=Get-Process -Id $env:FIXTURE_PID;try {$null=$p.Handle;$w=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p.Id);if($w.ParentProcessId -ne [int]$env:FIXTURE_PARENT -or $w.ExecutablePath -ne $env:FIXTURE_IMAGE){throw 'fixture child mismatch'};$p.Kill()}finally{$p.Dispose()}`
    await promisify(execFile)(powershell,['-NoProfile','-NonInteractive','-Command',script],{env:{...process.env,FIXTURE_PID:String(child.pid),FIXTURE_PARENT:String(host.child.pid),FIXTURE_IMAGE:image}})
    await host.until(s => s.runId === status.runId && peer.counts.connections > connections && s.connection === 'online_snapshot' && s.updatedAt > status.updatedAt)
    checked(component+'_killed_rebuilt_online')
  }
  assert.equal((await transferFault(host)).transfer.attention,fault.transfer.attention)
  assert.equal(await host.stop(),0)
  assert.equal(await fs.readFile(queue,'utf8'),'SYNTHETIC QUEUE FAULT')
  const transferRouteCLI = async (step, action) => {
    try { return await transferCLI(action) }
    catch (error) {
      const stdout = typeof error.stdout === 'string' ? error.stdout.trim() : ''
      throw Object.assign(new Error(`${step}: ${stdout || 'no producer stdout'}`), { code: step })
    }
  }
  await fs.unlink(queue); await transferRouteCLI('route_queue_probe', 'probe')
  const delivery = randomUUID(), job = { version:1, delivery_id:delivery, snapshot_id:delivery, bot_id:randomUUID(), operation_id:randomUUID(), locator_revision:'native-profile-v1', phase:'queued',
    device_task:{user_id:randomUUID(),session_id:randomUUID(),target_id:randomUUID(),run_id:'fixture',attempt:randomBytes(16).toString('hex'),generation:randomBytes(16).toString('hex')},
    spec:{size_bytes:1,sha256:createHash('sha256').update('x').digest('hex'),mime:'text/plain'} }
  const enqueue = spawnSync(path.join(transfer.root,'transferqueue.exe'),['-action','enqueue-download'],{env:transferEnvironment(config),cwd:sourceRoot,input:JSON.stringify({job}),encoding:'utf8',timeout:30000})
  assert.equal(enqueue.status,0); assert.equal(JSON.parse(enqueue.stdout).delivery_id,delivery)
  const requests = []
  const retryAfterSeconds = 60
  let releaseResponse, earliestRetryAt
  const responseGate = new Promise(resolve => { releaseResponse = resolve })
  const downloadPeer = createServer(async (request, response) => {
    requests.push({ method: request.method, url: request.url })
    await responseGate
    earliestRetryAt ??= Date.now() + retryAfterSeconds * 1000
    response.writeHead(503, { 'Retry-After': String(retryAfterSeconds), Connection: 'close' }).end()
  })
  const loopback = new URL(peer.origin).hostname
  const routeFile = path.join(transfer.config, 'transfer-network.json')
  let routeCreated = false, downloadHost, stopped
  try {
    await bounded(new Promise((resolve, reject) => {
      downloadPeer.once('error', reject)
      downloadPeer.listen(0, loopback, resolve)
    }), 5000, 'download peer listen deadline')
    const routeInput = path.join(root, 'private-transfer-route-fixture.json')
    const content = JSON.stringify({ version: 2, endpoint: {
      logical_origin: new URL(transfer.origin).origin,
      physical_origin: `http://${loopback}:${downloadPeer.address().port}`,
    } })
    await fs.writeFile(routeInput, JSON.stringify({ root, items: [{ kind: 'file', path: routeFile, content }] }), { flag: 'wx' })
    try {
      const made = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./private-fixture.ps1', import.meta.url)), '-InputFile', routeInput], { encoding: 'utf8', timeout: 30000, maxBuffer: 65536 })
      assert.equal(made.status, 0, 'route_private_fixture_create')
      routeCreated = true
    } finally { await fs.rm(routeInput) }
    assert.equal((await transferRouteCLI('route_summary_before_host', 'lifecycle-summary')).state,'due')
    assert.equal(requests.length, 0)
    downloadHost = launch('host',faultRoot)
    // The common host observation budget covers startup and the first transfer tick.
    const onlineWithAdvance = await downloadHost.until(s => s.phase === 'running' && s.connection === 'online_snapshot' && s.transfer?.active && requests.length > 0)
    assert.notEqual(onlineWithAdvance.runId, fault.runId)
    assert.deepEqual(requests, [{ method: 'GET', url: `/api/internal/computer-transfers/${job.operation_id}/${job.delivery_id}/bots/${job.bot_id}/media/limits` }])

    const firstAfterStatus = downloadHost.states.length
    downloadHost.child.stdin.write('{"action":"status"}\n')
    await eventually(() => downloadHost.states.slice(firstAfterStatus).some(s => s.runId === onlineWithAdvance.runId && s.phase === 'running' && s.transfer?.active && s.transfer.attention === null), 'status while download advance is in flight', 5000)
    stopped = downloadHost.stop()
    stopped.catch(() => {}) // Cleanup awaits the same bounded process exit if the next assertion fails.
    await downloadHost.until(s => s.runId === onlineWithAdvance.runId && s.phase === 'stopping' && s.transfer?.active, 5000)
    assert.equal(downloadHost.child.exitCode, null)
    releaseResponse()
    assert.equal(await stopped, 0)

    const waiting = await transferRouteCLI('route_summary_after_retry', 'lifecycle-summary')
    assert.equal(waiting.state, 'waiting')
    assert.equal(waiting.error_class, 'transient')
    assert.ok(Date.parse(waiting.next_due_at) >= earliestRetryAt)
    const journals = (await fs.readdir(queue)).filter(name => name.endsWith('.journal'))
    assert.deepEqual(journals, [createHash('sha256').update(delivery).digest('hex') + '.journal'])
    assert.equal(requests.length, 1)
  } finally {
    releaseResponse()
    if (downloadHost) await (stopped || downloadHost.stop()).catch(() => {})
    const closed = new Promise(resolve => downloadPeer.close(resolve))
    downloadPeer.closeAllConnections()
    await bounded(closed, 5000, 'download peer close deadline')
    if (routeCreated) await fs.unlink(routeFile)
  }
  await fs.rename(queue,path.join(faultRoot,'retry-queue')); await fs.rename(preservedQueue,queue)
  host=launch(); await awaitOnline(host)
  checked('transfer_fault_keeps_supervision_and_fresh_due_advance_drains_once')
  const initialRun = host.states.at(-1).runId
  await fs.writeFile(activation,original.get(activation)+'\n')
  const firstAfterEdit = host.states.length
  host.child.stdin.write('{"action":"status"}\n')
  await eventually(() => host.states.slice(firstAfterEdit).some(state => state.runId === initialRun && state.phase === 'running'), 'host remains live after configuration edit')
  assert.equal(await host.stop(),0)
  host=launch(); await awaitOnline(host)
  checked('configuration_edit_takes_effect_on_next_start')
  original.set(activation,await fs.readFile(activation,'utf8'))
  const externalSession = 'external-fixture', externalProc = spawn(config.programs.herdr,['--session',externalSession,'server'],{env,cwd:sourceRoot,stdio:'ignore'})
  const externalDone = new Promise(resolve => externalProc.once('exit',resolve))
  const externalMarker = path.join(config.herdrConfigRoot,'sessions',externalSession,'herdr.sock')
  try {
    await eventually(async () => {try {await fs.access(externalMarker);return true}catch{return false}},'external Herdr fixture startup')
    const externalBytes = await fs.readFile(externalMarker)
    assert.equal(Number(externalBytes.toString().split(':')[0]),externalProc.pid)
    assert.equal(await host.stop(),0)
    const { NativeDriver } = await import(pathToFileURL(path.join(path.dirname(endpoint),'lifecycle.mjs')))
    const driver = new NativeDriver(config)
    driver.marker = externalMarker
    await assert.rejects(driver.reclaimOrphanHerdr(),{code:'existing_herdr_requires_handoff'})
    assert.equal(externalProc.exitCode,null); assert.deepEqual(await fs.readFile(externalMarker),externalBytes)
    driver.marker = marker
    const local = spawn(config.programs.herdr,['--session',config.session,'server'],{env,cwd:sourceRoot,stdio:'ignore',detached:true})
    const done = new Promise(resolve => local.once('exit',resolve))
    try {
      await eventually(async () => (await driver.hostStatus()).running,'local Herdr fixture startup')
      assert.equal(Number((await fs.readFile(marker,'utf8')).split(':')[0]),local.pid)
      await driver.reclaimOrphanHerdr(); await bounded(done,10000,'local Herdr exit')
      host=launch(); await awaitOnline(host)
      assert.equal(externalProc.exitCode,null); assert.deepEqual(await fs.readFile(externalMarker),externalBytes)
      checked('local_orphan_reclaimed_external_session_preserved')
    } finally { if (local.exitCode===null && local.signalCode===null) local.kill(); await done }
  } finally {externalProc.kill();await externalDone}
  const online = await host.until(s => s.components === 'verified_local' && s.connection === 'online_snapshot' && s.transfer?.state === 'idle')
  assert.equal(online.ready, false); assert.equal(online.agent, 'unavailable_unqualified'); assert.equal(online.transferAutomaticRecovery, false)
  assert.deepEqual({ state: online.transfer.state, attention: online.transfer.attention }, idleConsumer)
  assert.equal(peer.counts.invalid, 0); assert.ok(peer.counts.connections >= 1)
  checked('public_host_runs_official_native_runtime_and_existing_herdr_without_standalone_daemon')
  checked('same_host_finite_consumer_observes_candidate_transfer_exe_empty_queue_without_nas_work')
  const attemptsBeforeDuplicate = peer.counts.attempts, duplicate = launch()
  await duplicate.until(s => s.attention === 'endpoint_already_owned')
  assert.equal(await duplicate.stop(), 2)
  assert.equal(peer.counts.attempts, attemptsBeforeDuplicate)
  checked('second_public_host_cannot_start_another_native_connector_or_consumer')
  const generation = await fs.readFile(marker, 'utf8'); await ping(generation)
  await rejectLegacyAction()
  const created = await herdr(['workspace', 'create', '--cwd', config.sourceRoot]), paneId = created.result.root_pane.pane_id
  // pane.run acknowledges queued input, not shell readiness. Observe this fresh
  // fixture's empty prompt before the only workload submission; never retry it.
  await eventually(async () => isFreshPiShellPrompt(await herdrOutput(['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', '5']), config.sourceRoot), 'fresh native Runtime fixture shell was not ready')
  // Official pane.run succeeds with empty CLI stdout; its exit status admits
  // input only. The progress and once-only side effect below prove execution.
  await herdrOutput(['pane', 'run', paneId, 'node native-runtime-workload.cjs'])
  await eventually(async () => await progress() >= 2, 'ordinary Herdr workload did not start')
  const before = await progress(), connections = peer.counts.connections, cutover = Date.now()
  peer.disconnect()
  const reconnected = await host.until(s => peer.counts.connections > connections && s.updatedAt > cutover && s.connection === 'online_snapshot' && s.transfer?.state === 'idle')
  assert.deepEqual({ state: reconnected.transfer.state, attention: reconnected.transfer.attention }, idleConsumer)
  assert.equal(host.states.at(-1).runId, online.runId)
  assert.equal(host.states.at(-1).componentLifecycle.restartsInWindow, 0, 'official reconnect must not spawn another component watchdog')
  assert.equal(await fs.readFile(marker, 'utf8'), generation); await ping(generation)
  await eventually(async () => await progress() > before, 'independent Herdr workload stopped on Runtime disconnect')
  assert.equal(await fs.readFile(path.join(config.sourceRoot, 'invocations.txt'), 'utf8'), 'once\n')
  const snapshot = await herdr(['api', 'snapshot'])
  assert.ok(snapshot.result.snapshot.panes.some(pane => pane.pane_id === paneId))
  await rejectLegacyAction()
  checked('official_disabled_legacy_action_stays_rejected_after_reconnect_without_redirecting_or_touching_old_state')
  checked('runtime_reconnect_preserves_original_herdr_pipe_peer_pane_and_single_running_workload')
  await stage('active_pi_control_disconnect', async () => {
    piReconnectPhase = 'create_workspace'
    const piCreated = (await herdr(['workspace', 'create', '--cwd', piWork])).result
    const piPane = piCreated.root_pane.pane_id, workspaceId = piCreated.workspace.workspace_id
    const paneIdentity = async () => {
      const state = (await herdr(['api', 'snapshot'])).result.snapshot
      const pane = state.panes.find(p => p.pane_id === piPane)
      assert.ok(pane?.terminal_id)
      assert.equal(pane.workspace_id, workspaceId)
      return { workspaceId, paneId: piPane, terminalId: pane.terminal_id }
    }
    await eventually(async () => isFreshPiShellPrompt(await herdrOutput(['pane', 'read', piPane, '--source', 'recent-unwrapped', '--lines', '5']), piWork), 'fresh Pi reconnect shell not ready')
    const identity = await paneIdentity()
    piReconnectPhase = 'single_pi_submission'
    await herdrOutput(['pane', 'run', piPane, 'node run-pi.cjs']) // Exactly one submission.
    await eventually(() => model.snapshot().requests === 1, 'official Pi did not reach the gated local model')
    assert.deepEqual(model.snapshot(), { requests: 1, offeredWrites: 0 })
    await assert.rejects(fs.access(path.join(piWork, fixtureFile)), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(piWork, 'exit.json')), { code: 'ENOENT' })
    const connectionCount = peer.counts.connections, offlineAt = Date.now()
    piReconnectPhase = 'control_disconnect'
    peer.setNetworkAvailable(false)
    await host.until(s => peer.activeConnections() === 0 && s.updatedAt > offlineAt && ['offline', 'connecting'].includes(s.connection))
    await eventually(() => peer.counts.networkRefused > 0, 'control outage must include a refused reconnect')
    assert.equal(peer.counts.connections, connectionCount)
    assert.equal(await fs.readFile(marker, 'utf8'), generation); await ping(generation)
    assert.deepEqual(await paneIdentity(), identity)
    // Release the real Pi write tool only AFTER control is unavailable. File
    // creation now proves progress during the outage, not before disconnect.
    piReconnectPhase = 'offline_pi_write'; model.releaseWrite()
    await eventually(() => model.snapshot().requests === 2, 'Pi did not execute its write while control was offline')
    assert.equal(await fs.readFile(path.join(piWork, fixtureFile), 'utf8'), fixtureBytes)
    assert.equal(await fs.readFile(path.join(piWork, 'invocations.txt'), 'utf8'), 'once\n')
    await assert.rejects(fs.access(path.join(piWork, 'exit.json')), { code: 'ENOENT' })
    assert.equal(peer.counts.connections, connectionCount); assert.equal(peer.activeConnections(), 0)
    assert.deepEqual(await paneIdentity(), identity)
    const history = (await fs.readdir(piSessions)).filter(f => f.endsWith('.jsonl'))
    assert.equal(history.length, 1)
    const saved = await fs.readFile(path.join(piSessions, history[0]), 'utf8')
    assert.equal(JSON.parse(saved.split('\n')[0]).id, piSession)
    const reconnectAt = Date.now()
    piReconnectPhase = 'control_reconnect'
    peer.setNetworkAvailable(true)
    const again = await host.until(s => peer.counts.connections > connectionCount && s.updatedAt > reconnectAt && s.connection === 'online_snapshot')
    assert.equal(again.runId, online.runId); assert.equal(again.componentLifecycle.restartsInWindow, 0)
    assert.equal(await fs.readFile(marker, 'utf8'), generation); await ping(generation)
    assert.deepEqual(await paneIdentity(), identity)
    assert.equal(await fs.readFile(path.join(piWork, 'invocations.txt'), 'utf8'), 'once\n')
    assert.deepEqual(model.snapshot(), { requests: 2, offeredWrites: 1 })
    piReconnectPhase = 'pi_completion'; model.releaseCompletion()
    await eventually(async () => {
      try { assert.deepEqual(JSON.parse(await fs.readFile(path.join(piWork, 'exit.json'), 'utf8')), { status: 0, error: null }); return true }
      catch (error) { if (error.code === 'ENOENT') return false; throw error }
    }, 'official Pi did not complete after control reconnect')
    const output = await fs.readFile(path.join(piWork, 'stdout.jsonl'), 'utf8')
    assert.ok(output.trim().split('\n').map(line => JSON.parse(line)).some(event => event.type === 'message_end' && event.message?.role === 'assistant' && event.message.content?.some(part => part.type === 'text' && part.text === fixtureOutput)))
    const completed = await fs.readFile(path.join(piSessions, history[0]), 'utf8')
    assert.ok(completed.startsWith(saved)); assert.equal(JSON.parse(completed.split('\n')[0]).id, piSession)
    assert.equal(await fs.readFile(path.join(piWork, fixtureFile), 'utf8'), fixtureBytes)
    assert.equal(await fs.readFile(path.join(piWork, 'invocations.txt'), 'utf8'), 'once\n')
    assert.deepEqual(model.snapshot(), { requests: 2, offeredWrites: 1 }); assert.equal(model.diagnostics().rejected, 0)
    assert.deepEqual(await paneIdentity(), identity); await ping(generation)
    piReconnectPhase = 'passed'
    process.stdout.write(JSON.stringify({ activePiReconnect: 'passed', officialPi: catalog.components.pi.version, invocationCount: 1,
      localFileCreatedWhileControlOffline: true, samePiSession: true, samePaneTerminal: true, sameOwnedHerdrGeneration: true,
      historyPrefixPreserved: true, modelRequests: 2, model: 'synthetic_loopback', memohOperationReceipt: 'not_exercised', realPcNas: false }) + '\n')
  })
  checked('active_official_pi_writes_while_control_offline_and_reconnect_preserves_identity_without_replay')
  const retainedOriginalHerdr = await retainFixtureProcessId(Number(generation.split(':')[0]), 'owned_herdr')
  const awaitRunningAfterRefusal = async (item, minimumRejections, runId) => {
    await eventually(() => peer.counts.rejected >= minimumRejections && item.states.at(-1)?.phase === 'running', 'native Runtime authorization refusal deadline', 45000)
    const firstNewState = item.states.length
    item.child.stdin.write('{"action":"status"}\n')
    await eventually(() => item.states.slice(firstNewState).some(state => state.phase === 'running' && state.runId === runId && state.ready === false), 'same host remains observable after authorization refusal')
  }
  const rejections = peer.counts.rejected
  peer.rejectAuthorization(); peer.disconnect()
  await awaitRunningAfterRefusal(host, rejections + 2, online.runId)
  assert.equal(await host.stop(),0)
  await retainedOriginalHerdr.observeAbsent()
  checked('native_runtime_401_retried_in_same_host_and_explicit_stop_succeeds')
  const attempts = peer.counts.attempts, previousRejections = peer.counts.rejected, restarted = launch()
  const retainedOriginalHost = await retainFixtureProcess(restarted)
  const newRun = await restarted.until(s => s.phase === 'running')
  assert.notEqual(newRun.runId, online.runId)
  await awaitRunningAfterRefusal(restarted, previousRejections + 1, newRun.runId)
  assert.equal(await restarted.stop(),0)
  assert.ok(peer.counts.attempts > attempts)
  await retainedOriginalHost.observeAbsent()
  assert.equal(await fs.readFile(path.join(config.sourceRoot, 'invocations.txt'), 'utf8'), 'once\n')
  assert.deepEqual(await transferCLI('lifecycle-summary'), emptyQueue)
  checked('real_401_retried_without_business_replay')
  assert.equal(await fs.readFile(path.join(piWork, 'invocations.txt'), 'utf8'), 'once\n')
  assert.deepEqual(model.snapshot(), { requests: 2, offeredWrites: 1 })
  assert.equal(await fs.readFile(path.join(config.sourceRoot, 'invocations.txt'), 'utf8'), 'once\n')

  for (const [file, content] of original) assert.equal(await fs.readFile(file, 'utf8'), content)
  assert.equal(peer.counts.invalid, 0)
  checked('official_configuration_enrollment_and_original_workload_bytes_are_preserved')
  process.stdout.write(JSON.stringify({ nativeRuntimeChecks: checks.length, source: catalog.nativeRuntime.revision, connectorVersion: catalog.nativeRuntime.version,
    controlTransport: 'official_explicit_loopback_test_mode', originalWorkloadInvocations: 1, peerRPCDispatch: 'none', modelRequests: model.snapshot().requests, model: 'synthetic_loopback',
    transferProducer: catalog.components.transfer.revision, transferVersion: catalog.components.transfer.version, transferObservation: 'actual_exe_empty_queue_and_synthetic_download_retry', deliveryAdmissionsSubmitted: 1,
    serverIdentity: 'synthetic_peer_not_memoh_owner', stopAuthority: false, taskRecovery: 'not_exercised', fileTransferTLS: 'not_exercised', realPCandNAS: 'not_run' }) + '\n')
} catch (error) {
  primaryError = error
  process.stdout.write(JSON.stringify({ nativeRuntimeHostEvidence: [...hosts].map(host => host.states.slice(-8).map(s => ({
    phase: s.phase, attention: s.attention, connection: s.connection, transfer: s.transfer,
    componentLifecycle: s.componentLifecycle }))), peerCounts: { ...peer.counts }, activeControlConnections: peer.activeConnections() }) + '\n')
  process.stdout.write(JSON.stringify({ activePiReconnectEvidence: await piWorkloadEvidence(piWork, [root, bundle]), phase: piReconnectPhase, model: model.snapshot() }) + '\n')
} finally {
  const [modelCleanup] = await Promise.allSettled([bounded(model.close(), 5000, 'Pi model fixture close deadline')])
  const cleanup = await Promise.allSettled([...hosts].map(host => host.stop()))
  const handleCleanup = await Promise.allSettled([...retainedFixtureProcesses].map(holder => holder.release()))
  const [peerCleanup] = await Promise.allSettled([Promise.resolve().then(() => bounded(peer.close(), 5000, 'native Runtime fixture peer close deadline'))])
  // Only the exclusive fresh fixture child above is ours to remove. Do not
  // remove its enrollment while any host cleanup remains unconfirmed.
  const [enrollmentCleanup] = await Promise.allSettled([Promise.resolve().then(async () => {
    assert.equal(hosts.size, 0, 'retain fixture enrollment while host ownership is unresolved')
    assert.equal(cleanup.filter(r => r.status === 'rejected').length, 0)
    await fs.rm(enrollmentRoot, { recursive: true })
    await assert.rejects(fs.stat(enrollmentRoot), { code: 'ENOENT' })
  })])
  process.stdout.write(JSON.stringify({ nativeRuntimeFixtureCleanup: 'observed', remainingHosts: hosts.size,
    processHandleReleaseFailures: handleCleanup.filter(r => r.status === 'rejected').length,
    stopFailures: cleanup.filter(r => r.status === 'rejected').length, peer: peerCleanup.status === 'fulfilled' ? 'closed' : 'close_failed',
    enrollment: enrollmentCleanup.status === 'fulfilled' ? 'fresh_child_removed' : 'retained_or_cleanup_failed', model: modelCleanup.status === 'fulfilled' ? 'closed' : 'close_failed' }) + '\n')
  try {
    assert.equal(handleCleanup.filter(r => r.status === 'rejected').length, 0, 'fixture process handle cleanup failed')
    assert.equal(cleanup.filter(r => r.status === 'rejected').length, 0)
    assert.equal(hosts.size, 0)
    assert.equal(peerCleanup.status, 'fulfilled', 'native Runtime fixture peer cleanup failed')
    assert.equal(modelCleanup.status, 'fulfilled', 'Pi model fixture cleanup failed')
    assert.equal(enrollmentCleanup.status, 'fulfilled', 'native Runtime fixture enrollment cleanup failed')
  } catch (error) { primaryError ??= error }
}
if (primaryError) throw primaryError
