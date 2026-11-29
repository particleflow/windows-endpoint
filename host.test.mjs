import { stopHost } from './test-support/child-exit-deadline.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import mutableFs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fork, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { deploymentReferences } from './deployment.mjs'
import { acquireLeases, leaseKeys } from './lifecycle.mjs'
import { readHostStatus, ForegroundHost } from './host.mjs'
import { deploymentFixture, syntheticBundle } from './test-support/deployment-fixture.mjs'
import { installedFixture } from './test-support/installed-fixture.mjs'

const endpoint = fileURLToPath(new URL('./endpoint.mjs', import.meta.url))
const worker = fileURLToPath(new URL('./test-support/host-runtime.mjs', import.meta.url))
async function fixture(t, configured = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint host 空格 ')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  // Windows device leases are machine-wide across test-file processes. Each
  // independent fixture gets an identity; restarts reuse this saved config.
  const config = deploymentReferences(root, { manifestSha256: 'a'.repeat(64), nasOrigin: 'https://nas.example.test', deviceId: randomUUID(), runtimeId: '22222222-2222-4222-8222-222222222222', instanceId: 'synthetic-instance', session: 'default' })
  const configFile = path.join(root, 'config/endpoint.json')
  if (configured) { await fs.mkdir(path.dirname(configFile)); await fs.writeFile(configFile, JSON.stringify(config)) }
  return { root, config, configFile, stateDirectory: path.join(root, 'data/endpoint'), statusFile: path.join(root, 'data/endpoint/host-status.json') }
}
function launch(t, f, scenario = null, execArgv = []) {
  const options = { stdio: ['pipe', 'pipe', 'pipe', ...(scenario === null ? [] : ['ipc'])], execArgv }
  const child = scenario === null ? spawn(process.execPath, [endpoint, 'host', 'run', '--root', f.root], options) : fork(worker, [f.root, scenario], options)
  const statuses = [], events = []
  let stdout = '', stderr = '', buffer = '', exited = false
  child.stdout.on('data', chunk => {
    stdout += chunk; buffer += chunk
    const lines = buffer.split('\n'); buffer = lines.pop()
    for (const line of lines) { try { statuses.push(JSON.parse(line)) } catch { /* Assert valid protocol below. */ } }
  })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('message', message => { if (message.fixture) events.push(message.fixture) })
  const done = new Promise(resolve => child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }) }))
  t.after(async () => { if (!exited) { child.kill('SIGKILL'); await done } })
  const waitFor = async predicate => {
    const end = Date.now() + 10000
    while (Date.now() < end) {
      const found = predicate()
      if (found) return found
      if (exited) throw new Error(`fixture host exited: ${stderr.slice(0, 80)}`)
      await sleep(20)
    }
    throw new Error('fixture host observation timed out')
  }
  return { child, statuses, events, done, waitFor, command: action => child.stdin.write(`${JSON.stringify({ action })}\n`),
    fixture: action => child.send({ fixture: action }), stdout: () => stdout, stderr: () => stderr }
}
test('T3 consecutive failed probes rebuild Herdr in the same running host', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'observation-recheck')
  const first = await syntheticRunning(p)
  const starts = () => p.events.filter(e => e.event === 'component_started' && e.component === 'herdr')
  await p.waitFor(() => starts().length === 2)
  p.fixture('allow_observation')
  await p.waitFor(() => p.events.some(e => e.event === 'observation_available'))
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  p.command('status')
  await p.waitFor(() => p.statuses.some(s => s.pid === first.pid && s.phase === 'running' && s.connection === 'online_snapshot'))
  const current = await readHostStatus(f.root)
  assert.equal(current.pid, p.child.pid)
  assert.equal(current.runId, first.runId)
  assert.equal(current.phase, 'running')
  assert.notEqual(starts()[0].pid, starts()[1].pid)
  assert.equal((await stop(p)).code, 0)
})

test('T7 startup clears a stale request and a fresh request stops the owner cleanly', async t => {
  const f = await fixture(t, true), marker = path.join(f.stateDirectory, 'stop-request.json')
  await fs.mkdir(f.stateDirectory, { recursive:true }); await fs.writeFile(marker, JSON.stringify({issuedAt:Date.now()}))
  const p = launch(t, f, 'normal'); await syntheticRunning(p)
  try {
    await assert.rejects(fs.stat(marker), {code:'ENOENT'})
    await fs.writeFile(marker, JSON.stringify({issuedAt:Date.now()}))
    await p.waitFor(() => p.child.exitCode !== null)
    assert.equal((await p.done).code, 0)
    assert.equal(JSON.parse(await fs.readFile(path.join(f.stateDirectory, 'lifecycle.json'))).phase, 'stopped')
    for (const {pid} of p.events.filter(e => e.event === 'component_started')) assert.throws(() => process.kill(pid, 0), {code:'ESRCH'})
  } finally { if (p.child.exitCode === null) await stop(p) }
})

test('T12 startup consumes a request created after lease acquisition before cleanup', async t => {
  const f = await fixture(t, true)
  const host = new ForegroundHost({ root: f.root })
  const acquire = host.acquireHost.bind(host)
  host.acquireHost = async () => {
    await acquire()
    await fs.writeFile(host.stopFile, JSON.stringify({issuedAt:Date.now()}), {flag:'wx'})
  }
  try {
    await host.start()
    assert.equal(host.stopRequested, true)
    assert.equal(host.attention ?? null, null)
    assert.equal(host.phase, 'stopped')
  } finally { if (host.release) await host.stop() }
})

test('T12 startup judges the renamed request using its own issuedAt', async t => {
  const f = await fixture(t, true), host = new ForegroundHost({root:f.root})
  const moved = path.join(f.stateDirectory, `stop-request-${host.runId}.json`)
  await fs.mkdir(f.stateDirectory, {recursive:true})
  await fs.writeFile(host.stopFile, JSON.stringify({issuedAt:Date.now()+60000}))
  await fs.utimes(host.stopFile, new Date(host.runStart + 1000), new Date(host.runStart + 1000))
  const rename = mutableFs.rename
  let captured = false
  mutableFs.rename = async (from, to) => {
    await rename(from, to)
    if (from !== host.stopFile || to !== moved) return
    captured = true
    await fs.writeFile(host.stopFile, JSON.stringify({issuedAt:Date.now()}), {flag:'wx'})
    await fs.utimes(host.stopFile, new Date(0), new Date(0))
  }
  syncBuiltinESMExports()
  try {
    const failure = await host.start().then(() => null, error => error)
    assert.equal(captured, true, 'startup must rename the request to its run-specific path')
    assert.ifError(failure)
    assert.equal(host.stopRequested, true)
    await assert.rejects(fs.stat(moved), {code:'ENOENT'})
  } finally {
    mutableFs.rename = rename
    syncBuiltinESMExports()
    if (host.release) await host.stop()
  }
})

test('T12 running owner consumes the request before component shutdown', async t => {
  const f = await fixture(t, true), host = new ForegroundHost({root:f.root})
  let presentAtStop
  const runtime = { start:async () => {}, stop:async () => {
    presentAtStop = await fs.stat(host.stopFile).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
  }, snapshot:() => ({phase:'running', attention:null, cleanupAttention:null, journal:'observed', restartsInWindow:0, transfer:null}) }
  host.createTestRuntime = async () => runtime
  try {
    await host.start()
    await fs.writeFile(host.stopFile, JSON.stringify({issuedAt:Date.now()}), {flag:'wx'})
    const trigger = await host.tick()
    assert.equal(trigger, 'stop_requested')
    await host.stop()
    assert.equal(presentAtStop, false, 'request still present when component shutdown began')
  } finally { if (host.release) await host.stop() }
})

test('T8 stop during preflight creates a request before the first current status', async t => {
  const {programDeploymentMain} = await import('./program-deployment.mjs')
  const f = await fixture(t,true), p = launch(t,f,'early-input')
  await p.waitFor(() => p.events.some(e => e.event === 'config_waiting'))
  const command = programDeploymentMain(['stop','--root',f.root])
  try {
    const marker = path.join(f.stateDirectory,'stop-request.json')
    let present = false
    for (let i=0;i<50&&!present;i++) {
      present = await fs.stat(marker).then(() => true, e => {if(e.code === 'ENOENT') return false; throw e})
      if (!present) await sleep(20)
    }
    assert.ok(present,'maintenance command returned without creating a request for the preflight owner')
    p.fixture('release_config')
    assert.equal((await p.done).code,0)
    assert.equal((await command).phase,'stopped')
    assert.equal(p.events.some(e => e.event === 'component_started'),false)
  } finally {
    if (p.child.connected) { p.command('stop'); p.fixture('release_config') }
    await command
  }
})

test('T8 concurrent maintenance commands remove a late request after both return', async t => {
  const {programDeploymentMain} = await import('./program-deployment.mjs')
  const f = await fixture(t, true), p = launch(t, f, 'concurrent-stop')
  await syntheticRunning(p)
  const marker = path.join(f.stateDirectory, 'stop-request.json')
  const args = ['stop','--root',f.root], commands = []
  const rename = mutableFs.rename
  let attempts = 0
  mutableFs.rename = async (from,to) => {
    await rename(from,to); if(to===marker) attempts++
  }
  syncBuiltinESMExports()
  try {
    commands.push(programDeploymentMain(args))
    await p.waitFor(() => p.events.some(e => e.event === 'stopping_connector'))
    commands.push(programDeploymentMain(args))
    await p.waitFor(() => attempts === 2)
    p.fixture('release_ready')
    assert.equal((await p.done).code, 0)
    for (const result of await Promise.all(commands)) assert.equal(result.phase, 'stopped')
    await assert.rejects(fs.stat(marker), {code:'ENOENT'})
  } finally {
    mutableFs.rename = rename
    syncBuiltinESMExports()
    if (p.child.connected) p.fixture('release_ready')
    if (p.child.exitCode === null) await stop(p)
    await Promise.allSettled(commands)
  }
})

for (const owner of ['maintenance command','deployment transaction']) test(`S14 older stop survives ${owner} without stopping the next host`, async t => {
  const {programDeploymentMain} = await import('./program-deployment.mjs')
  const f = await fixture(t,true), marker=path.join(f.stateDirectory,'stop-request.json')
  await fs.mkdir(f.stateDirectory,{recursive:true})
  const run = () => programDeploymentMain(['stop','--root',f.root])
  const entered=Promise.withResolvers(), resume=Promise.withResolvers(), published=Promise.withResolvers()
  const stat=mutableFs.lstat, rename=mutableFs.rename
  let firstRead=true, release, first, second, host
  mutableFs.lstat=async(file,...args)=>{
    if(owner==='maintenance command' && firstRead && file===path.join(f.stateDirectory,'lifecycle.json')) {firstRead=false;entered.resolve();await resume.promise}
    return stat(file,...args)
  }
  mutableFs.rename=async(from,to)=>{await rename(from,to);if(to===marker)published.resolve()}
  syncBuiltinESMExports()
  try {
    if(owner==='maintenance command'){first=run();await entered.promise}
    else release=await acquireLeases([`deployment:${f.root}`,`host:${f.root}`],f.stateDirectory)
    let finished=false
    second=run().finally(()=>{finished=true})
    for(let i=0;i<40;i++){if(await Promise.race([published.promise.then(()=>true),sleep(10,false)]))break}
    const request=JSON.parse(await fs.readFile(marker,'utf8'))
    assert.deepEqual(Object.keys(request),['issuedAt']);assert.ok(Number.isSafeInteger(request.issuedAt));assert.equal(finished,false)
    if(release){
      await sleep(5);await release();release=null
      host=new ForegroundHost({root:f.root});await host.acquireHost()
      assert.ok(host.runStart>request.issuedAt);assert.equal(await host.consumeRequest(true),false)
      assert.equal(finished,false);await host.release();host.release=null
    }
    resume.resolve();for(const result of await Promise.all([first,second].filter(Boolean)))assert.deepEqual(result,{phase:'stopped',attention:null})
    await assert.rejects(fs.stat(marker),{code:'ENOENT'})
    const p=launch(t,f,'normal');await syntheticRunning(p);assert.equal((await stop(p)).code,0)
  } finally {resume.resolve();await release?.();await host?.release?.();await Promise.allSettled([first,second]);mutableFs.lstat=stat;mutableFs.rename=rename;syncBuiltinESMExports()}
})

test('T8 deploy stop waits for the owner and reports the final ledger on repeat', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'normal'); await syntheticRunning(p)
  const invoke = () => new Promise((resolve, reject) => {
    const cli = spawn(process.execPath, [endpoint,'deploy','stop','--root',f.root], {stdio:['ignore','pipe','ignore']})
    let text = ''; cli.stdout.on('data', chunk => { text += chunk }); cli.once('error', reject)
    cli.once('exit', code => resolve({code,text}))
  })
  try {
    for (let i = 0; i < 2; i++) {
      const {code,text} = await invoke(); assert.equal(code, 0, text)
      const reported = JSON.parse(text.trim()); assert.equal(reported.phase,'stopped'); assert.equal(reported.attention,null)
      assert.throws(() => process.kill(p.child.pid, 0), {code:'ESRCH'})
    }
  } finally { if (p.child.exitCode === null) await stop(p) }
})

for (const [id, fault] of [['T1','kill-error'],['T2','kill-pending']]) test(`${id} rebuild survives ${fault}`, async t => {
  const f = await fixture(t, true), p = launch(t, f, 'normal'), first = await syntheticRunning(p)
  const started = component => p.events.filter(e => e.event === 'component_started' && e.component === component)
  try {
    p.fixture({inject:fault})
    if (id === 'T2') {
      await p.waitFor(() => p.events.some(e => e.event === 'kill_pending'))
      await p.waitFor(() => p.events.some(e => e.event === 'tick_during_kill'))
      assert.equal(started('herdr').length, 1); p.fixture('exit_herdr')
    }
    await p.waitFor(() => started('herdr').length === 2 && started('connector').length === 2)
    const status = await readHostStatus(f.root); assert.equal(status.pid, first.pid); assert.equal(status.phase, 'running')
    if (id === 'T2') {
      p.fixture('resume-kill')
      const file = path.join(f.root,'logs','endpoint-host',`${first.runId}.jsonl`)
      let raw
      for (let i=0;i<50;i++) { raw = await fs.readFile(file,'utf8'); if (raw.includes('"EIO"')) break; await sleep(20) }
      assert.ok(raw.includes('"EIO"'), 'late failure of the kill command must reach the run log')
      checkDiagnostic(raw,'kill','fixture late kill failure','fixture-herdr')
    }
    if (id === 'T1') {
      const lines = await fs.readFile(path.join(f.root,'logs','endpoint-host',`${first.runId}.jsonl`),'utf8')
      checkDiagnostic(lines,'kill','fixture stop failed','fixture-herdr')
    }
  } finally {
    if (p.child.connected) p.fixture('resume-kill')
    if (p.child.exitCode === null) await stop(p)
  }
})

test('T12 transfer I/O reaches the host with its source intact', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'transfer-source-io'), first = await syntheticRunning(p)
  const log = path.join(f.root, 'logs', 'endpoint-host', `${first.runId}.jsonl`)
  try {
    p.fixture({inject:'io'})
    let raw
    for (let i=0;i<50;i++) { raw = await fs.readFile(log,'utf8'); if (raw.includes('"EIO"')) break; await sleep(20) }
    checkDiagnostic(raw,'read','fixture transfer read','fixture-transfer')
    assert.equal((await readHostStatus(f.root)).phase,'running')
    assert.equal((await stop(p)).code,0)
  } finally { if (p.child.connected && p.child.exitCode === null) await stop(p) }
})

for (const fault of ['status-write','log-write']) test(`T9 ${fault} is recorded and subsequent work succeeds`, async t => {
  const f = await fixture(t,true), p = launch(t,f,'write-failure'), first = await syntheticRunning(p)
  const logFile = path.join(f.root,'logs','endpoint-host',`${first.runId}.jsonl`)
  try {
    p.fixture({inject:fault}); await p.waitFor(() => p.events.some(e => e.event === 'injected' && e.kind === fault))
    if (fault === 'log-write') {
      await poll(async () => { const current = await readHostStatus(f.root); return current.phase === 'running' && current.log !== 'recording' })
    } else {
      await poll(async () => { const log = await fs.readFile(logFile,'utf8'); if (!log.includes('EIO')) return false; checkDiagnostic(log,'write','fixture write failed',fault === 'status-write' ? 'fixture-status' : 'fixture-ledger'); return true })
    }
    p.fixture({status:{state:'connecting'}})
    await poll(async () => (await readHostStatus(f.root)).connection === 'connecting')
    assert.equal((await readHostStatus(f.root)).pid, first.pid)
  } finally { if (p.child.exitCode === null) await stop(p) }
  async function poll(check) {
    await p.waitFor(() => p.child.exitCode !== null || p.events.some(e => e.event === 'injected'))
    const end = Date.now() + 2500
    while (Date.now() < end && p.child.exitCode === null) { if (await check()) return; await sleep(20) }
    assert.fail(`missing ${fault} observation (host exit ${p.child.exitCode})`)
  }
})

function checkDiagnostic(raw, syscall, message, privatePath) {
  const row = raw.trim().split('\n').map(line => JSON.parse(line)).find(row => row.code === 'EIO')
  assert.equal(row.syscall,syscall); assert.equal(row.name,'Error'); assert.match(row.frame,/^test-support\/host-runtime\.mjs:\d+$/)
  assert.ok(!raw.includes(message) && !raw.includes(privatePath))
}
const running = p => p.waitFor(() => p.statuses.find(s => s.phase === 'running'))
const attention = (p, code) => p.waitFor(() => p.statuses.find(s => s.attention === code))
function stop(p) { return stopHost(p.child, p.done) }
async function syntheticRunning(p) {
  const s = await running(p)
  // Host liveness alone is not evidence that the fixture acquired its leases.
  assert.equal(s.attention, null, 'synthetic component startup attention')
  assert.equal(s.components, 'synthetic_fixture')
  assert.equal(s.componentLifecycle?.phase, 'running')
  return s
}

test('public observer accepts explicit external installation/config roots without copying or launching them', async t => {
  const f = await installedFixture(t), root = path.join(f.base, 'host-root')
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  await fs.writeFile(path.join(root, 'config/endpoint.json'), JSON.stringify(f.config))
  const p = launch(t, { root }), s = await attention(p,'runtime_input_missing')
  assert.equal(s.configuration, 'loaded'); assert.equal(s.attention, 'runtime_input_missing')
  assert.equal(s.componentLifecycle, null); assert.equal(s.components, 'unavailable_unqualified')
  assert.equal(s.ready, false)
  assert.equal(await fs.readFile(path.join(f.config.piConfigDir, 'auth.json'), 'utf8'), 'SYNTHETIC UNREAD PI CONFIG')
  assert.equal((await stop(p)).code, 0)
})
test('retired implicit Herdr mapping cannot start through the public foreground host', async t => {
  const f = await installedFixture(t), root = path.join(f.base, 'host-root')
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  const binary = path.join(root, 'data/program/herdr.exe')
  await f.write(binary, 'INERT MUST NEVER RUN')
  delete f.config.programs.herdr; f.connector.instances[0].binary = binary
  await fs.writeFile(path.join(f.config.agenvoConfigDir, 'config.json'), JSON.stringify(f.connector))
  await fs.writeFile(path.join(root, 'config/endpoint.json'), JSON.stringify(f.config))
  await fs.writeFile(path.join(root, 'config/runtime.json'), JSON.stringify({ schema: 2, mode: 'existing-installations', transfer: 'disabled' }))
  const p = launch(t, { root })
  await attention(p, 'legacy_execution_retired')
  assert.equal(p.statuses.some(s => s.components === 'verified_local'), false)
  assert.equal((await stop(p)).code, 0)
  assert.equal(await fs.readFile(binary, 'utf8'), 'INERT MUST NEVER RUN')
})

test('public foreground entry stays observable with missing config, enforces one host, and stops cleanly', async t => {
  const missing = await fixture(t), first = launch(t,missing)
  await attention(first,'host_configuration_missing'); assert.equal((await stop(first)).code,0)
  const f = await fixture(t,true), p = launch(t,f,'normal'), s = await syntheticRunning(p)
  const second = launch(t, f)
  assert.equal((await second.done).code, 2)
  assert.ok(second.statuses.some(x => x.attention === 'endpoint_already_owned'))
  assert.equal((await readHostStatus(f.root)).runId, s.runId)
  const count = p.statuses.length; p.command('status'); await p.waitFor(() => p.statuses.slice(count).some(x => x.runId === s.runId))
  assert.equal((await stop(p)).code, 0)
  assert.equal((await readHostStatus(f.root)).phase, 'stopped')
  const legacy = JSON.parse(await fs.readFile(f.statusFile, 'utf8'))
  delete legacy.control
  await fs.writeFile(f.statusFile, JSON.stringify(legacy))
  assert.equal((await readHostStatus(f.root)).control, 'unverified')
  const next = launch(t, f,'normal'); assert.notEqual((await running(next)).runId, s.runId); await stop(next)
})

test('loaded config and absent bundle/authorization remain unavailable, with local diagnostics', async t => {
  const f = await fixture(t, true)
  await fs.mkdir(f.config.agenvoConfigDir)
  const credential = path.join(f.config.agenvoConfigDir, 'credentials.json')
  await fs.writeFile(credential, 'SYNTHETIC-CREDENTIAL-MUST-NOT-BE-READ')
  await fs.writeFile(path.join(f.config.agenvoConfigDir, 'status.json'), JSON.stringify({ deviceId: f.config.deviceId, updatedAt: Date.now(), state: 'offline', lastError: 'handshake_401', private: 'NEVER-ECHO-STATUS-PAYLOAD' }))
  const p = launch(t, f)
  const s = await attention(p,'runtime_input_missing')
  assert.equal(s.configuration, 'loaded'); assert.equal(s.components, 'unavailable_missing')
  assert.equal(s.connection, 'unverified'); assert.equal(s.ready, false)
  const report = spawnSync(process.execPath, [endpoint, 'host', 'status', '--root', f.root], { encoding: 'utf8' })
  assert.equal(report.status, 0)
  assert.equal(JSON.parse(report.stdout).observation, 'cached')
  assert.equal((await stop(p)).code,0)
  const files = await fs.readdir(path.join(f.root, 'logs/endpoint-host'))
  assert.equal(files.length, 1)
  const status = await readHostStatus(f.root)
  const row = JSON.parse((await fs.readFile(path.join(f.root,'logs/endpoint-host',files[0]),'utf8')).split('\n')[0])
  assert.equal(row.runId, status.runId)
  const { recoveryRunStart } = await import('./host-recovery.mjs')
  assert.equal(await recoveryRunStart(path.join(f.root,'logs/endpoint-host'),status), row.at)
  const log = await fs.readFile(path.join(f.root, 'logs/endpoint-host', files[0]), 'utf8')
  assert.equal((p.stdout() + p.stderr() + log).includes('SYNTHETIC-CREDENTIAL'), false)
  assert.equal((p.stdout() + p.stderr() + log).includes('NEVER-ECHO'), false)
  assert.equal((p.stdout() + p.stderr() + log).includes(f.root), false)
  assert.equal(await fs.readFile(credential, 'utf8'), 'SYNTHETIC-CREDENTIAL-MUST-NOT-BE-READ')
})

test('a complete inert bundle inventory never activates unqualified public components', async t => {
  const f = await fixture(t, true)
  const bundle = await syntheticBundle(path.join(f.root, 'packages/candidate'), 'host-public-gate')
  const config = deploymentReferences(f.root, { ...f.config, manifestSha256: bundle.hash })
  await fs.rename(bundle.directory, config.bundleRoot)
  await fs.writeFile(f.configFile, JSON.stringify(config))
  const p = launch(t, f)
  const s = await attention(p,'runtime_input_missing')
  assert.equal(s.configuration, 'loaded'); assert.equal(s.components, 'unavailable_unqualified')
  assert.equal(s.componentLifecycle, null); assert.equal(s.transfer, 'not_included_pending_qualification')
  assert.equal(s.evidence, 'host_process_only'); assert.equal(s.ready, false)
  assert.equal((await stop(p)).code, 0)
  await assert.rejects(fs.lstat(path.join(f.stateDirectory, 'lifecycle.json')), { code: 'ENOENT' })
})

test('public entry rejects a retired explicit-review request without starting components or rewriting it', async t => {
  const f = await fixture(t, true), file = path.join(f.root, 'config/runtime.json')
  const raw = JSON.stringify({ schema: 1, mode: 'explicit-review', manifestSha256: f.config.manifestSha256, transfer: 'existing-queue', qualified: true })
  await fs.writeFile(file, raw)
  const p = launch(t, f)
  const s = await attention(p, 'legacy_execution_retired')
  assert.equal(s.componentLifecycle, null); assert.equal(s.ready, false)
  assert.equal((await stop(p)).code, 0)
  assert.equal(await fs.readFile(file, 'utf8'), raw)
})

test('a retired linked authorization directory is ignored without reading foreign status', async t => {
  const f = await fixture(t, true)
  const foreign = path.join(f.root, 'foreign')
  await fs.mkdir(foreign)
  await fs.writeFile(path.join(foreign, 'status.json'), 'PRIVATE-FOREIGN-STATUS')
  await fs.symlink(foreign, f.config.agenvoConfigDir, process.platform === 'win32' ? 'junction' : 'dir')
  const p = launch(t, f)
  const s = await attention(p,'runtime_input_missing')
  assert.equal(s.attention, 'runtime_input_missing'); assert.equal(s.connection, 'unverified'); assert.equal(s.componentLifecycle, null)
  assert.equal((await stop(p)).code, 0)
  assert.equal(p.stdout().includes('PRIVATE-FOREIGN'), false)
  assert.equal(await fs.readFile(path.join(foreign, 'status.json'), 'utf8'), 'PRIVATE-FOREIGN-STATUS')
})

test('invalid configuration stays observable without starting components', async t => {
  const f = await fixture(t, true)
  await fs.writeFile(f.configFile, '{"private":"PRIVATE-CONFIG-TEXT"}')
  const p = launch(t, f)
  const state = await attention(p, 'host_configuration_invalid')
  assert.equal(state.componentLifecycle, null)
  assert.equal((await stop(p)).code, 0)
  assert.equal(p.stdout().includes('PRIVATE-CONFIG'), false)
})

for (const [name, input] of [['invalid JSON','{bad}\n'], ['unknown action','{"action":"other"}\n']]) test(`T12 observer ${name} preserves the same running owner`, async t => {
  const f = await fixture(t,true), p = launch(t,f,'normal'), first = await syntheticRunning(p)
  const count = p.statuses.length
  p.child.stdin.write(input + '{"action":"status"}\n')
  try {
    await p.waitFor(() => p.statuses.slice(count).some(s => s.runId === first.runId && s.phase === 'running' && !s.attention))
    assert.equal((await stop(p)).code, 0)
  } finally { if (p.child.exitCode === null && p.child.connected) await stop(p) }
})

test('observer diagnostics omit private input and preserve a clean explicit stop', async t => {
  const f=await fixture(t,true),p=launch(t,f,'normal'),s=await syntheticRunning(p)
  p.child.stdin.write('SYNTHETIC-PRIVATE-INPUT\n')
  const result=await stop(p);assert.equal(result.code,0)
  const raw=await fs.readFile(path.join(f.root,'logs/endpoint-host',`${s.runId}.jsonl`),'utf8')
  const records=raw.trim().split('\n').map(JSON.parse)
  assert.ok(records.some(r=>r.code==='host_control_input_invalid'))
  assert.equal(records.find(r=>r.event==='foreground_result').stopTrigger,'stop_command')
  assert.equal(records.every(r=>r.runId===s.runId),true);assert.equal(raw.includes('SYNTHETIC-PRIVATE-INPUT'),false)
})
for (const input of ['{"action":"execute","command":"PRIVATE-EARLY"}\n','PRIVATE-EARLY'.repeat(100)+'\n','{"action":"stop"}\n{"action":"execute"}\n']) test(`early observer input preserves missing configuration (${input.length})`, async t=>{
  const f=await fixture(t),p=launch(t,f,'early-input');await p.waitFor(()=>p.events.some(e=>e.event==='config_waiting'))
  p.child.stdin.write(input,()=>p.fixture('release_config')); if (!input.includes('"stop"')) await attention(p,'host_configuration_missing');
  assert.equal((await stop(p)).code,0);assert.equal(p.stdout().includes('PRIVATE-EARLY'),false)
  assert.equal(p.events.some(e=>e.event==='component_started'||e.event==='transfer_action'),false)
})

test('closing the foreground output is recorded separately from a clean stdin stop', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'normal'), s = await syntheticRunning(p)
  p.child.stdout.destroy(); p.command('status')
  const file = path.join(f.root,'logs/endpoint-host',`${s.runId}.jsonl`)
  let diagnostic
  for (let i=0;i<100 && !diagnostic;i++) {
    diagnostic = (await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse).find(r => r.event === 'operation_failed')
    if (!diagnostic) await sleep(20)
  }
  assert.ok(diagnostic); assert.equal((await readHostStatus(f.root)).phase,'running')
  await fs.writeFile(path.join(f.stateDirectory,'stop-request.json'),JSON.stringify({issuedAt:Date.now()}),{flag:'wx'})
  assert.equal((await p.done).code,0)
  const final = (await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse).find(r => r.event === 'foreground_result')
  assert.equal(final.stopTrigger,'stop_requested'); assert.equal(final.attention,null)
})

test('S9 recovery remains observable beyond the previous log capacity', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'capacity-recovery'), first = await syntheticRunning(p)
  const log = path.join(f.root, 'logs/endpoint-host', `${first.runId}.jsonl`)
  p.fixture('fill_ordinary_log')
  await p.waitFor(() => p.events.some(e => e.event === 'log_padding_done'))
  assert.ok((await fs.stat(log)).size > 65536)
  p.fixture('crash_connector')
  await p.waitFor(() => p.statuses.some(s => s.runId === first.runId && s.connection === 'recovering'))
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  assert.equal((await stop(p)).code, 0)
  const records = (await fs.readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(records.some(row => row.connection === 'recovering'))
  assert.equal(records.at(-1).event, 'foreground_result')
})

test('uncaught host error preserves a same-run exit observation without claiming cleanup or storing its message', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'fatal-error'), s = await syntheticRunning(p)
  p.fixture('uncaught_exception'); assert.equal((await p.done).code, 1)
  const raw = await fs.readFile(path.join(f.root, 'logs/endpoint-host', `${s.runId}.jsonl`), 'utf8')
  const final = raw.trim().split('\n').map(line => JSON.parse(line)).find(x => x.event === 'process_exit')
  assert.equal(final.exitCode, 1); assert.equal(final.fatalOrigin, 'uncaught_exception'); assert.equal(final.fatalType, 'TypeError')
  assert.equal(final.cleanup, 'not_confirmed_by_process_exit')
  assert.equal(raw.includes('SYNTHETIC-SECRET'), false)
  assert.equal(JSON.parse(await fs.readFile(path.join(f.stateDirectory, 'lifecycle.json'))).phase, 'running')
  // Fixture children exit on IPC disconnect; this makes no real Herdr claim.
})

test('unknown or linked status files are preserved instead of overwritten or exposed', async t => {
  const f = await fixture(t,true)
  const p = launch(t, f,'normal'); await running(p)
  const foreign = '{"schema":99,"private":"PRIVATE-STATUS-TEXT"}'
  await fs.writeFile(f.statusFile, foreign)
  p.command('status'); await p.waitFor(() => p.statuses.filter(s => s.phase === 'running').length >= 2)
  assert.equal(await fs.readFile(f.statusFile, 'utf8'), foreign)
  assert.equal(p.stdout().includes('PRIVATE-STATUS'), false)
  await assert.rejects(readHostStatus(f.root), /host_status_invalid/)
  await stop(p)
  await fs.unlink(f.statusFile)
  const original = path.join(f.root, 'original.txt'); await fs.writeFile(original, 'KEEP')
  await fs.link(original, f.statusFile)
  const linked = launch(t, f,'normal')
  await running(linked); assert.equal((await stop(linked)).code, 0)
  assert.equal(await fs.readFile(original, 'utf8'), 'KEEP')
})

test('actual host drives synthetic child startup, bounded connector recovery and owned shutdown', async t => {
  const f = await fixture(t, true)
  const p = launch(t, f, 'normal')
  const s = await syntheticRunning(p)
  assert.equal(s.evidence, 'synthetic_components'); assert.equal(s.ready, false)
  assert.equal(p.events.filter(e => e.event === 'component_started').length, 2)
  p.fixture('crash_connector')
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  assert.equal(p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length, 2)
  assert.equal(p.events.filter(e => e.event === 'component_started' && e.component === 'herdr').length, 1)
  assert.equal((await stop(p)).code, 0)
  assert.equal((await readHostStatus(f.root)).componentLifecycle.phase, 'stopped')
})

for (const status of [
  {lastError:'handshake_401'}, {lastError:'handshake_403'}, {lastError:'handshake_426'},
  {lastError:'config_changed_restart_required'}, {lastError:'native_configuration_invalid'},
  {lastError:'native_tls_verification_failed'}, {state:'needs_attention'}, {state:'stopped'},
]) test(`connector ${status.lastError || status.state} does not stop the running host`, async t => {
  const f = await fixture(t, true), p = launch(t, f, 'normal'), initial = await syntheticRunning(p)
  p.fixture({status})
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  assert.equal((await readHostStatus(f.root)).runId, initial.runId)
  assert.equal(p.events.filter(e => e.event === 'component_started' && e.component === 'herdr').length, 1)
  assert.equal((await stop(p)).code, 0)
})

test('device lease scope rejects a Windows owner in another root without stealing it', async t => {
  const f = await fixture(t, true)
  // Unique to this intentional collision test; it must not collide with other
  // suites while demonstrating the production Windows device-wide lease.
  f.config.deviceId = randomUUID()
  await fs.writeFile(f.configFile, JSON.stringify(f.config))
  const holderDirectory = path.join(f.root, 'independent-owner')
  await fs.mkdir(holderDirectory)
  const key = `device:${f.config.deviceId}`
  let release = await acquireLeases([key], holderDirectory)
  try {
    const p = launch(t, f, 'normal')
    const s = process.platform === 'win32' ? await attention(p,'endpoint_already_owned') : await running(p)
    if (process.platform === 'win32') {
      assert.equal(s.attention, 'endpoint_already_owned')
      assert.equal(s.componentLifecycle, null)
      assert.equal(p.events.some(e => e.event === 'component_started'), false)
      assert.equal((await stop(p)).code, 0)
      t.diagnostic('Windows: same device in distinct roots is rejected before component start')
    } else {
      await syntheticRunning(p)
      assert.equal((await stop(p)).code, 0)
      t.diagnostic('Unix development sockets: distinct directories have distinct lease namespaces')
    }
    await assert.rejects(acquireLeases([key], holderDirectory), /endpoint_already_owned/)
    await release(); release = null
    const next = launch(t, f, 'normal')
    await syntheticRunning(next)
    assert.equal((await stop(next)).code, 0)
  } finally { if (release) await release() }
})

test('independent host and deployment fixtures own distinct device leases concurrently', async t => {
  const first = await fixture(t, true), second = await fixture(t, true)
  const deployment = await deploymentFixture(t)
  assert.equal(new Set([first.config.deviceId, second.config.deviceId, deployment.config.deviceId]).size, 3)
  const keys = await leaseKeys(deployment.config)
  const release = await acquireLeases(keys, deployment.lifecycleDirectory)
  try {
    const a = launch(t, first, 'normal'), b = launch(t, second, 'normal')
    await Promise.all([syntheticRunning(a), syntheticRunning(b)])
    assert.equal(a.events.filter(e => e.event === 'component_started').length, 2)
    assert.equal(b.events.filter(e => e.event === 'component_started').length, 2)
    const results = await Promise.all([stop(a), stop(b)])
    assert.deepEqual(results.map(r => r.code), [0, 0])
    await assert.rejects(acquireLeases(keys, deployment.lifecycleDirectory), /endpoint_already_owned/)
  } finally { await release() }
})

test('stop during synthetic component startup prevents the next component from launching', async t => {
  const f = await fixture(t, true)
  const p = launch(t, f, 'startup-drain')
  await p.waitFor(() => p.events.find(e => e.event === 'ready_waiting'))
  void stop(p)
  await p.waitFor(() => p.statuses.find(s => s.phase === 'stopping'))
  p.fixture('release_ready')
  assert.equal((await p.done).code, 0)
  assert.equal(p.events.some(e => e.event === 'component_started' && e.component === 'connector'), false)
})

test('unknown transfer summary never dispatches advance or a replacement task', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'unknown-transfer')
  await p.waitFor(() => p.statuses.find(s => s.phase === 'running' && s.transfer?.attention === 'transfer_unknown'))
  assert.ok(p.events.some(e => e.action === 'lifecycle-summary'))
  assert.equal(p.events.some(e => e.action === 'advance-results'), false)
  assert.equal((await stop(p)).code, 0)
})

test('old journal does not prevent a fresh query of the due queue on startup', async t => {
  const f = await fixture(t, true)
  await fs.mkdir(f.stateDirectory, {recursive:true})
  const file = path.join(f.stateDirectory, 'lifecycle.json')
  await fs.writeFile(file, JSON.stringify({schema:1,identity:f.config.deviceId,phase:'stopped',attention:'transfer_command_outcome_unknown',restarts:[]}))
  const p = launch(t, f, 'drain-failure')
  await p.waitFor(() => p.events.some(e => e.event === 'advance_waiting'))
  assert.deepEqual(p.events.filter(e => e.event === 'transfer_action').map(e => e.action), ['lifecycle-summary', 'advance-results'])
  const done = stop(p)
  await p.waitFor(() => p.statuses.some(s => s.phase === 'stopping'))
  p.fixture('release_advance')
  assert.equal((await done).code, 0)
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(file, 'utf8'))).sort(), ['attention', 'identity', 'phase', 'restarts', 'schema'])
})

for (const entry of ['host','deploy']) test(`${entry} preserves maintenance originals when configuration is corrupt`, async t => {
  const f = await fixture(t,true)
  await fs.mkdir(f.stateDirectory,{recursive:true}); await fs.writeFile(f.configFile,'{')
  const originals = new Map([[f.statusFile,'original status'],[path.join(f.stateDirectory,'lifecycle.json'),'original journal'],[path.join(f.stateDirectory,'profile-switch-pending.json'),'original marker']])
  for (const [file,bytes] of originals) await fs.writeFile(file,bytes)
  if (entry === 'host') {
    const child = launch(t, f)
    const snapshot = await attention(child, 'host_profile_switch_recovery_required')
    assert.equal(snapshot.configuration, 'invalid')
    assert.equal((await stop(child)).code, 0)
    const log = await fs.readFile(path.join(f.root, 'logs/endpoint-host', `${snapshot.runId}.jsonl`), 'utf8')
    assert.match(log, /host_configuration_invalid/)
  } else {
    const run = spawnSync(process.execPath,[endpoint,entry,'run','--root',f.root],{encoding:'utf8',timeout:10000})
    assert.equal(run.status, 2)
    assert.equal(run.stdout, '')
  }
  if (entry === 'host') {
    originals.delete(f.statusFile)
    assert.equal((await readHostStatus(f.root)).phase, 'stopped')
  }
  for (const [file,bytes] of originals) assert.deepEqual(await fs.readFile(file),Buffer.from(bytes))
})

if (process.platform === 'win32') test('T6 startup accepts orphan recovery taking a simulated minute', async t => {
  const f = await fixture(t,true)
  await fs.writeFile(path.join(f.root,'timeout-marker'),'123:1')
  const preload = `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
    const exec = cp.execFile; cp.execFile = (file,args,options,cb) => {
      if (!options.env?.ORPHAN_PID) return exec(file,args,options,cb)
      queueMicrotask(() => cb(options.timeout && options.timeout < 60000 ? Error('simulated deadline') : null,'',''))
    }; syncBuiltinESMExports()`
  const p = launch(t,f,'orphan-timeout',['--import','data:text/javascript,'+encodeURIComponent(preload)])
  await syntheticRunning(p); assert.equal((await stop(p)).code,0)
})

test('N2 running host keeps its effective configuration until the next start', async t => {
  const f = await fixture(t, true)
  const first = launch(t, f, 'normal'), initial = await syntheticRunning(first)
  assert.ok(first.events.some(e => e.event === 'runtime_configuration' && e.session === f.config.session))
  await fs.writeFile(f.configFile, JSON.stringify({ ...f.config, session: 'next-start' }))
  await sleep(350)
  const seen = first.statuses.length
  first.command('status')
  await first.waitFor(() => first.statuses.slice(seen).some(s => s.phase === 'running' && s.runId === initial.runId))
  assert.equal(first.events.filter(e => e.event === 'runtime_configuration').length, 1)
  assert.equal((await stop(first)).code, 0)
  const next = launch(t, f, 'normal')
  assert.notEqual((await syntheticRunning(next)).runId, initial.runId)
  assert.ok(next.events.some(e => e.event === 'runtime_configuration' && e.session === 'next-start'))
  assert.equal((await stop(next)).code, 0)
})

test('N3 authentication refusal is visible while the same host replaces the exited connector', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'normal'), first = await syntheticRunning(p)
  p.fixture('authentication_failure')
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  const log = (await fs.readFile(path.join(f.root, 'logs/endpoint-host', `${first.runId}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(log.some(row => JSON.stringify(row).includes('handshake_401') || JSON.stringify(row).includes('connector_authentication_required')))
  const current = await readHostStatus(f.root)
  assert.equal(current.runId, first.runId)
  await p.waitFor(() => p.statuses.some(s => s.runId === first.runId && s.connection === 'recovering'))
  assert.equal((await stop(p)).code, 0)
})

if (process.platform === 'win32') for (const owned of [true, false]) test(`N5 crash recovery preserves prior work and only reclaims an owned generation, owned=${owned}`, async t => {
  const f = await fixture(t, true)
  const script = path.join(f.root, 'orphan-process.mjs')
  await fs.writeFile(script, 'setInterval(() => {}, 1000)')
  const orphan = spawn(process.execPath, [script, '--session', owned ? f.config.session : 'independent', 'server'], { stdio: 'ignore', windowsHide: true })
  const ended = new Promise(resolve => orphan.once('exit', resolve))
  t.after(async () => { if (orphan.exitCode === null && orphan.signalCode === null) orphan.kill(); await ended })
  await new Promise((resolve, reject) => { orphan.once('spawn', resolve); orphan.once('error', reject) })
  await fs.writeFile(path.join(f.root, 'timeout-marker'), `${orphan.pid}:${BigInt(Date.now()) * 1000000n}`)
  await fs.writeFile(path.join(f.root, 'orphan-fixture.json'), JSON.stringify({ pid: orphan.pid }))
  await fs.mkdir(f.stateDirectory, { recursive: true })
  const journal = path.join(f.stateDirectory, 'lifecycle.json')
  await fs.writeFile(journal, JSON.stringify({ schema: 1, identity: f.config.deviceId, phase: 'running', attention: null, restarts: [123] }))
  const p = launch(t, f, 'orphan-recovery')
  if (owned) {
    await syntheticRunning(p)
    await ended
    assert.equal(p.events.filter(e => e.event === 'component_started').length, 2)
    assert.equal((await stop(p)).code, 0)
    assert.deepEqual(JSON.parse(await fs.readFile(journal, 'utf8')).restarts, [123])
  } else {
    await p.waitFor(() => p.statuses.some(s => s.phase === 'running' && JSON.stringify(s).includes('existing_herdr_requires_handoff')))
    assert.equal(orphan.exitCode, null)
    assert.equal(p.events.some(e => e.event === 'component_started'), false)
    assert.equal((await stop(p)).code, 0)
    assert.equal(orphan.exitCode, null)
  }
})

test('N7 status and component recovery continue while maintenance drains one advance', async t => {
  const f = await fixture(t, true), p = launch(t, f, 'drain-failure'), first = await syntheticRunning(p)
  await p.waitFor(() => p.events.some(e => e.event === 'advance_waiting'))
  const seen = p.statuses.length
  p.command('status')
  p.fixture('crash_connector')
  await p.waitFor(() => p.statuses.slice(seen).some(s => s.runId === first.runId && s.transfer?.active))
  await p.waitFor(() => p.events.filter(e => e.event === 'component_started' && e.component === 'connector').length === 2)
  const done = stop(p)
  await p.waitFor(() => p.statuses.some(s => s.phase === 'stopping'))
  assert.equal(p.child.exitCode, null)
  p.fixture('release_advance')
  assert.equal((await done).code, 0)
  assert.equal(p.events.filter(e => e.action === 'advance-results').length, 1)
})

for (const [marker, reason] of [
  ['profile-switch-pending.json', 'profile_switch_recovery_required'],
  ['pi-native-catalog-pending.json', 'pi_catalog_recovery_required'],
  ['producer-upgrade-pending.json', 'producer_recovery_required'],
]) test(`N9 ${marker} leaves unrelated components and status available`, async t => {
  const f = await fixture(t, true)
  await fs.mkdir(f.stateDirectory, { recursive: true })
  const markerFile = path.join(f.stateDirectory, marker)
  await fs.writeFile(markerFile, '{}')
  const original = await fs.stat(markerFile, { bigint: true })
  const p = launch(t, f, 'drain-failure')
  await p.waitFor(() => p.statuses.some(s => s.phase === 'running' &&
    s.attention === `host_${reason}` && s.componentLifecycle?.phase === 'running'))
  await p.waitFor(() => p.events.some(e => e.event === 'advance_waiting'))
  assert.deepEqual(p.events.filter(e => e.event === 'component_started').map(e => e.component), ['herdr', 'connector'])
  assert.equal((await readHostStatus(f.root)).attention, `host_${reason}`)
  const ledger = path.join(f.stateDirectory, 'lifecycle.json')
  assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).phase, 'running')
  const stopped = stop(p)
  await p.waitFor(() => p.statuses.some(s => s.phase === 'stopping'))
  p.fixture('release_advance')
  assert.equal((await stopped).code, 0)
  assert.equal(JSON.parse(await fs.readFile(ledger, 'utf8')).phase, 'stopped')
  const final = await fs.stat(markerFile, { bigint: true })
  assert.equal(final.ino, original.ino)
  assert.equal(final.mtimeNs, original.mtimeNs)
  assert.equal(await fs.readFile(markerFile, 'utf8'), '{}')
})

test('foreground host refuses the retired file-sync binding before discovery or startup', () => {
  assert.throws(()=>new ForegroundHost({root:path.resolve('unused-fixture'),piCatalogBinding:{providerId:'approved',discover(){throw Error('must not run')}}}),{code:'host_pi_catalog_file_sync_retired'})
})
