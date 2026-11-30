import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EndpointLifecycle, LifecycleError, StateStore, NativeDriver, acquireLeases, leaseKeys } from './lifecycle.mjs'
import { managedEnvironment } from './endpoint.mjs'
import { TransferError, TransferLifecycle } from './transfer-lifecycle.mjs'

function driverConfig(directory) {
  return { schema: 3, programs: { node: process.execPath, herdr: path.join(directory, 'herdr.exe'), piPackage: directory, piBin: directory, gitRoot: directory, connectorPackage: path.join(directory, 'runtime') },
    connector: { kind: 'memoh-runtime', enrollmentFile: path.join(directory, 'enrollment.json') },
    sourceRoot: directory, herdrConfigRoot: directory, herdrStateRoot: directory, piConfigDir: directory, session: 'default', deviceId: 'fixture-device', runtimeId: 'fixture-runtime' }
}

async function fixture(t, options = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint-life-')))
  const calls = [], alive = new Set()
  const driver = {
    status: { state: 'online', lastError: '' },
    validate: async () => { calls.push('validate') },
    hostStatus: () => ({ running: alive.has('herdr'), version: '0.9.5', endpoint_compatible: true }),
    alive: c => alive.has(c),
    ownedHostStatus: () => driver.hostStatus(),
    reclaimOrphanHerdr: async () => { throw new LifecycleError('existing_herdr_requires_handoff') },
    connectorStatus: async () => driver.status,
    start: async c => { calls.push(`start:${c}`); alive.add(c) },
    waitReady: async c => { calls.push(`ready:${c}`) },
    stop: async c => { calls.push(`stop:${c}`); alive.delete(c) },
    recoverConnector: async () => { calls.push('recover:connector') },
  }
  const store = new StateStore(directory, 'fixture-device')
  const create = (overrides = {}) => new EndpointLifecycle({ driver, store, acquire: () => acquireLeases([directory], directory), delay: async () => {}, ...options, ...overrides })
  const lifecycle = create()
  t.after(async () => { if (lifecycle.release) await lifecycle.stop(); await fs.rm(directory, { recursive: true, force: true }) })
  return { lifecycle, create, driver, alive, calls, store, directory }
}

async function advanceUntil(lifecycle, predicate) {
  for(let i=0;i<60;i++){await lifecycle.tick();if(predicate())return}
  assert.fail('expected recovery stage was not reached')
}

test('Herdr starts and rebuilds without starting the excluded connector', async t => {
  const { lifecycle, driver, alive, calls } = await fixture(t, { connectorEnabled: false })
  driver.herdrVersion = '0.9.5'
  await lifecycle.start()
  assert.deepEqual([...alive], ['herdr'])
  await lifecycle.tick()
  alive.delete('herdr')
  await advanceUntil(lifecycle, () => calls.filter(call => call === 'start:herdr').length === 2)
  assert.equal(calls.includes('start:connector'), false)
  assert.equal(calls.includes('recover:connector'), false)
})

for (const [name, reply] of [['missing pipe',{running:false}], ['incompatible protocol',{running:true, version:'0.9.5', endpoint_compatible:false}]]) test(`T5 three ${name} observations replace the starting herdr`, async t => {
  const {driver,lifecycle,calls} = await fixture(t)
  const originalStatus = driver.hostStatus
  let firstGenerationProbes = 0
  driver.herdrVersion = '0.9.5'
  driver.children = new Map()
  driver.waitReady = NativeDriver.prototype.waitReady.bind(driver)
  driver.hostStatus = async () => {
    if (driver.alive('herdr') && calls.filter(c => c === 'start:herdr').length === 1) {
      if (++firstGenerationProbes > 3) throw new Error('fourth probe before replacement')
      return reply
    }
    return originalStatus()
  }
  await lifecycle.start()
  assert.equal(firstGenerationProbes,3)
  assert.equal(calls.filter(c => c === 'start:herdr').length,2)
})

test('S3 an exited connector waits for resource closure while independent checks run', async t => {
  const { lifecycle, driver, alive, calls, directory } = await fixture(t)
  const native = new NativeDriver(driverConfig(directory)), connector = native.nativeConnector
  let releasePipes, transferChecks = 0, healthChecks = 0, pidReads = 0
  const transfer = { start() {}, stop() {}, requestStop() {}, hint() {}, snapshot() {return {}}, async tick() { transferChecks++; return {} } }
  lifecycle.transfer = transfer
  await lifecycle.start()
  const record = {exited:true, exitObserved:true, closed:false, error:false, signal:null, stoppedObserved:true,
    process:{get pid() { pidReads++; return undefined }}, requestStop() {}, done:new Promise(resolve => {releasePipes = resolve})}
  connector.record = record
  alive.delete('connector')
  driver.nativeConnector = connector
  driver.recoverConnector = native.recoverConnector.bind(native)
  driver.ownedHostStatus = () => { healthChecks++; return driver.hostStatus() }
  const generations = () => calls.filter(c => c === 'start:connector').length
  try {
    await lifecycle.tick()
    const previous = [healthChecks,transferChecks]
    for (let i=0;i<3;i++) {
      await lifecycle.tick()
      assert.equal(lifecycle.snapshot().connection,'recovering')
      assert.equal(lifecycle.snapshot().phase,'running')
      assert.equal(generations(),1)
    }
    assert.ok(healthChecks > previous[0]); assert.ok(transferChecks > previous[1])
    assert.equal(pidReads,0,'exited connector PID was selected for a process operation')
  } finally { record.closed = true; releasePipes() }
  for (let i=0;i<30 && generations()===1;i++) await lifecycle.tick()
  assert.equal(generations(),2)
})

test('S3 herdr recovery waits for closure of the previous connector', async t => {
  const { lifecycle, driver, alive, calls, directory } = await fixture(t)
  await lifecycle.start()
  const native = new NativeDriver(driverConfig(directory)), originalStop = driver.stop.bind(driver)
  let close
  const record = {exited:true, exitObserved:true, closed:false, stoppedObserved:true, signal:null,
    process:{pid:undefined}, requestStop() {}, done:new Promise(resolve => { close = resolve })}
  native.nativeConnector.record = record
  driver.nativeConnector = native.nativeConnector
  driver.stop = (component, rebuilding) => component === 'connector' && rebuilding ? native.stop(component,true) : originalStop(component)
  driver.recoverConnector = native.recoverConnector.bind(native)
  alive.clear()
  try {
    for (let i=0;i<15;i++) await lifecycle.tick()
    assert.equal(lifecycle.snapshot().connection,'recovering')
    assert.equal(calls.filter(c => c === 'start:herdr').length,1)
    assert.equal(calls.filter(c => c === 'start:connector').length,1)
  } finally { record.closed = true; close() }
  for (let i=0;i<40 && !alive.has('connector');i++) await lifecycle.tick()
  assert.ok(alive.has('connector'))
})

test('S3 the next tick escalates once against the same live connector generation', async t => {
  const { lifecycle, driver, alive, directory } = await fixture(t)
  await lifecycle.start()
  const native = new NativeDriver(driverConfig(directory)), commands = []
  let close, requests = 0
  const record = {exited:false, exitObserved:false, closed:false, signal:null, stoppedObserved:true,
    process:{pid:0}, done:new Promise(resolve => {close=resolve}), requestStop() {requests++}}
  native.nativeConnector.record = record
  native.endConnectorTree = original => { commands.push(original); return Promise.resolve() }
  driver.nativeConnector = native.nativeConnector
  driver.endConnectorTree = native.endConnectorTree
  const stop = driver.stop.bind(driver)
  driver.stop = (component,rebuild) => component === 'connector' && rebuild ? native.stop(component,true) : stop(component)
  driver.recoverConnector = native.recoverConnector.bind(native)
  alive.delete('herdr')
  try {
    for (let i=0;i<10&&!requests;i++) await lifecycle.tick()
    assert.equal(requests,1); assert.equal(commands.length,0)
    await lifecycle.tick(); assert.deepEqual(commands,[record])
    await lifecycle.tick(); assert.deepEqual(commands,[record])
  } finally { record.exited = record.exitObserved = record.closed = true; close() }
})

test('one recovery tick advances at most one owned stop or start', async t=>{
  const {lifecycle,alive,calls}=await fixture(t)
  await lifecycle.start();alive.delete('herdr');calls.length=0
  for(let i=0;i<30;i++){
    const prior=calls.length;await lifecycle.tick()
    assert.ok(calls.slice(prior).filter(c=>/^(stop|start):/.test(c)).length<=1)
    if(!lifecycle.rebuildTarget)break
  }
  assert.ok(alive.has('herdr')&&alive.has('connector'))
})

test('S3 a lost herdr is detected while waiting for connector readiness', async t => {
  const {lifecycle,driver,alive,calls}=await fixture(t)
  await lifecycle.start();alive.delete('connector')
  const ready=driver.waitReady;let waiting=false
  driver.waitReady=async(component,checkpoint)=>{
    if(component==='connector'&&!waiting){waiting=true;while(alive.has('herdr'))await new Promise(r=>setImmediate(r));await checkpoint?.()}
    return ready(component)
  }
  for(let i=0;i<40&&!waiting;i++)await lifecycle.tick()
  assert.ok(waiting);alive.delete('herdr')
  for(let i=0;i<50&&calls.filter(c=>c==='start:herdr').length<2;i++)await lifecycle.tick()
  assert.equal(calls.filter(c=>c==='start:herdr').length,2)
})

test('finishing connector recovery during a health check does not stop its replacement', async t=>{
  const {lifecycle,driver,alive,calls}=await fixture(t)
  await lifecycle.start()
  const ready=Promise.withResolvers(),entered=Promise.withResolvers(), health=Promise.withResolvers(),checking=Promise.withResolvers()
  driver.waitReady=async name=>{if(name==='connector'){entered.resolve();await ready.promise}}
  alive.delete('connector');await advanceUntil(lifecycle,()=>calls.filter(c=>c==='start:connector').length===2);await entered.promise
  driver.ownedHostStatus=async()=>{checking.resolve();await health.promise;return driver.hostStatus()}
  const check=lifecycle.tick();await checking.promise;ready.resolve();await lifecycle.rebuilding;health.resolve();await check
  assert.equal(calls.filter(c=>c==='recover:connector').length,1)
})

test('S4 startup backoff cancellation prevents replacing the stopped herdr', async t=>{
  const {lifecycle,driver,calls}=await fixture(t)
  driver.herdrVersion='0.9.5';driver.children=new Map();driver.waitReady=NativeDriver.prototype.waitReady.bind(driver)
  let probes=0;driver.hostStatus=async()=>({running:++probes>4,version:'0.9.5',endpoint_compatible:true});let cancelled=false
  await assert.rejects(lifecycle.start({onRecovery:()=>{cancelled=true},checkpoint:()=>{if(cancelled)throw new LifecycleError('startup_cancelled')}}),{code:'startup_cancelled'})
  assert.equal(calls.filter(c=>c==='start:herdr').length,1);assert.equal(lifecycle.release,null)
})

test('S4 stop waits for an in-flight replacement before releasing ownership', async t => {
  const {lifecycle,driver,alive,calls} = await fixture(t)
  await lifecycle.start()
  let finishSpawn, entered = false
  const start = driver.start.bind(driver)
  driver.start = async c => { entered = true; await new Promise(resolve => {finishSpawn = resolve}); await start(c) }
  alive.delete('connector')
  for (let i=0;i<40&&!entered;i++) await lifecycle.tick()
  assert.ok(entered)
  const stopping = lifecycle.stop()
  try {
    for (let i=0;i<20 && lifecycle.release;i++) await new Promise(resolve => setTimeout(resolve,5))
    assert.ok(lifecycle.release, 'lease released before the pending spawn settled')
  } finally { finishSpawn(); await stopping }
  assert.equal(alive.size,0); assert.equal(lifecycle.release,null)
  assert.equal(calls.at(-1),'stop:herdr')
})

test('T5 startup replaces successive unresponsive children until one becomes ready', async t => {
  const {driver,lifecycle,calls} = await fixture(t)
  let generation = 0, probes = 0
  const start = driver.start
  driver.start = async component => { if (component === 'herdr') { generation++; probes = 0 }; await start(component) }
  const status = driver.hostStatus
  driver.hostStatus = driver.ownedHostStatus = async () => {
    if (driver.alive('herdr') && generation <= 4) {
      assert.ok(++probes <= 3, 'an unresponsive generation received a fourth probe')
      throw new LifecycleError('herdr_observation_unknown')
    }
    return status()
  }
  driver.herdrVersion = '0.9.5'
  driver.waitReady = NativeDriver.prototype.waitReady.bind({...driver, children:new Map()})
  await lifecycle.start()
  assert.equal(generation,5); assert.equal(calls.filter(x => x === 'stop:herdr').length,4)
  assert.equal(lifecycle.snapshot().phase,'running')
})

test('starts Herdr API before connector and normal stop reverses order', async t => {
  const { lifecycle, calls } = await fixture(t)
  const snapshot = await lifecycle.start()
  assert.deepEqual(calls, ['validate', 'start:herdr', 'ready:herdr', 'start:connector', 'ready:connector'])
  assert.equal(snapshot.ready, false)
  assert.equal(snapshot.transfer, 'lifecycle_interface_pending')
  await lifecycle.stop()
  assert.deepEqual(calls.slice(-2), ['stop:connector', 'stop:herdr'])
})

test('stop during startup validation preserves the original transfer journal bytes', async t => {
  const { lifecycle, store, driver } = await fixture(t)
  const original = Buffer.from(JSON.stringify({schema:1, identity:'fixture-device', phase:'stopped', attention:'transfer_command_outcome_unknown', restarts:[]}, null, 2) + '\n')
  await fs.writeFile(store.file, original)
  let stopped
  driver.validate = async () => { stopped = lifecycle.stop() }
  await assert.rejects(lifecycle.start(), {code:'startup_cancelled'})
  await stopped
  assert.deepEqual(await fs.readFile(store.file), original)
})

test('single instance protects shared identity even with another config location', async t => {
  const { lifecycle, create, directory } = await fixture(t)
  await lifecycle.start()
  await assert.rejects(create().start(), /endpoint_already_owned/)
  const keys = await leaseKeys({ deviceId: 'device', herdrConfigRoot: directory, session: 'one', connector: { enrollmentFile: directory } })
  assert.equal(keys[0], 'device:device')
  await lifecycle.stop()
  const next = create(); await next.start(); await next.stop()
})

test('concurrent wake checks recover a crashed connector once without restarting host', async t => {
  const { lifecycle, alive, calls } = await fixture(t)
  await lifecycle.start(); alive.delete('connector')
  await Promise.all([lifecycle.tick(), lifecycle.tick(), lifecycle.tick()]);await advanceUntil(lifecycle,()=>!lifecycle.rebuildTarget)
  assert.equal(calls.filter(c => c === 'start:connector').length, 2)
  assert.equal(calls.filter(c => c === 'start:herdr').length, 1)
  assert.equal(lifecycle.state.restarts.length, 0)
})

test('host crash stops connector then revalidates and recovers in dependency order', async t => {
  const { lifecycle, alive, calls } = await fixture(t)
  await lifecycle.start(); alive.delete('herdr'); calls.length = 0
  await advanceUntil(lifecycle,()=>!lifecycle.rebuildTarget)
  assert.deepEqual(calls, ['stop:connector', 'validate', 'start:herdr', 'ready:herdr', 'start:connector', 'ready:connector'])
})

test('offline live connector retains ownership of network reconnect without supervisor retries', async t => {
  const { lifecycle, driver, calls } = await fixture(t)
  await lifecycle.start(); driver.status = { state: 'offline', lastError: 'connection_error' }
  await lifecycle.tick(); await lifecycle.tick()
  assert.equal(lifecycle.state.phase, 'running')
  assert.equal(lifecycle.state.restarts.length, 0)
  assert.equal(calls.filter(c => c.startsWith('start:')).length, 2)
})

test('elevated-server permission refusal remains explicit and never retries or starts another server', async t => {
  const f = await fixture(t)
  const refusal = new LifecycleError('herdr_observation_permission_denied')
  f.driver.hostStatus = () => { throw refusal }
  await assert.rejects(f.lifecycle.start(), { code: refusal.code })
  assert.equal(f.calls.filter(c => c.startsWith('start:')).length, 0)
  assert.equal((await f.store.load()).attention, null)
  const running = await fixture(t)
  await running.lifecycle.start()
  running.driver.ownedHostStatus = async () => { throw refusal }
  await running.lifecycle.tick(); await running.lifecycle.tick()
  assert.equal(running.lifecycle.state.attention, null)
  assert.equal(running.calls.filter(c => c === 'start:herdr').length, 1)
  assert.equal(running.lifecycle.state.restarts.length, 0)
})

for (const reason of ['herdr_observation_unknown', 'herdr_owner_exited']) {
  test(`confirmed owned exit racing ${reason} recovers once without growing the journal`, async t => {
    const { lifecycle, driver, alive, calls, store } = await fixture(t)
    await lifecycle.start()
    // Reproduce PR5's sequence: one earlier connector restart, then Herdr dies
    // AFTER tick's alive check and BEFORE its owned status observation settles.
    alive.delete('connector'); await advanceUntil(lifecycle,()=>!lifecycle.rebuildTarget)
    let observedExit = false, observations = 0
    driver.confirmedExit = c => c === 'herdr' && observedExit && !alive.has(c)
    driver.ownedHostStatus = async () => {
      observations++; alive.delete('herdr'); observedExit = true
      throw new LifecycleError(reason)
    }
    await Promise.all([lifecycle.tick(), lifecycle.tick()]);await advanceUntil(lifecycle,()=>!lifecycle.rebuildTarget)
    assert.equal(lifecycle.state.attention, null)
    assert.equal(lifecycle.state.phase, 'running')
    assert.equal(lifecycle.state.restarts.length, 0)
    assert.equal((await store.load()).restarts.length, 0)
    assert.equal(calls.filter(c => c === 'start:herdr').length, 2)
    assert.equal(calls.filter(c => c === 'start:connector').length, 3)
    assert.equal(observations, 1)
    assert.equal(lifecycle.snapshot().ready, false)
  })
}

test('stop crossing a confirmed owned exit drains without starting a replacement', async t => {
  const { lifecycle, driver, alive, calls, store } = await fixture(t)
  await lifecycle.start()
  let finish, entered
  const waiting = new Promise(resolve => { entered = resolve })
  driver.confirmedExit = () => !alive.has('herdr')
  driver.ownedHostStatus = () => new Promise((_, reject) => {
    finish = () => { alive.delete('herdr'); reject(new LifecycleError('herdr_observation_unknown')) }; entered()
  })
  const tick = lifecycle.tick(); await waiting
  const stop = lifecycle.stop(); finish(); await Promise.all([tick, stop])
  assert.equal(lifecycle.state.phase, 'stopped'); assert.equal(lifecycle.state.attention, null)
  assert.equal(lifecycle.state.restarts.length, 0); assert.equal(lifecycle.release, null)
  assert.equal((await store.load()).phase, 'stopped')
  assert.equal(calls.filter(c => c.startsWith('start:')).length, 2)
})

test('confirmed exit still respects the external-server guard', async t => {
  const f = await fixture(t)
  await f.lifecycle.start()
  f.driver.confirmedExit = () => !f.alive.has('herdr')
  f.driver.ownedHostStatus = async () => { f.alive.delete('herdr'); throw new LifecycleError('herdr_observation_unknown') }
  const start = f.driver.start
  f.driver.start = async c => { if (c === 'herdr') throw new LifecycleError('existing_herdr_requires_handoff'); await start(c) }
  await assert.rejects(advanceUntil(f.lifecycle,()=>!f.lifecycle.rebuildTarget), {code:'existing_herdr_requires_handoff'})
  assert.equal(f.lifecycle.state.restarts.length, 0)
  assert.equal(f.calls.filter(c => c === 'start:herdr').length, 1)
  assert.equal(f.calls.includes('stop:herdr'), false)

})

test('native exit proof needs an exit event plus a previously captured generation on that child', async t => {
  const { directory } = await fixture(t)
  const config = driverConfig(directory)
  const driver = new NativeDriver(config)
  const owned = { process: { pid: 123, killed: true }, generation: '123:456', exited: false, error: false, exitObserved: false }
  driver.children.set('herdr', owned)
  assert.equal(driver.confirmedExit('herdr'), false, 'kill request is not exit proof')
  owned.exited = true
  assert.equal(driver.confirmedExit('herdr'), false, 'unattributed exit flag is not an observed exit')
  owned.exitObserved = true
  assert.equal(driver.confirmedExit('herdr'), true)
  for (const changes of [{ error: true }, { exitObserved: false }]) {
    driver.children.set('herdr', { ...owned, ...changes })
    assert.equal(driver.confirmedExit('herdr'), false)
  }
  driver.children.delete('herdr')
  assert.equal(driver.confirmedExit('herdr'), false)
})

async function nativeConnectorFixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint-native-child-')))
  const config = driverConfig(directory), api = path.join(config.programs.connectorPackage, 'dist/endpoint-host-api.mjs')
  await fs.mkdir(path.dirname(api), { recursive: true })
  await fs.writeFile(api, `
export class RuntimeSession {}
export const formatCLIError = e => e.message;
export function runCLI() {
  const timer = setInterval(() => {}, 1000);
  process.once('SIGTERM', () => { clearInterval(timer); console.log('stopped') });
  console.log('connected'); return Promise.resolve(0);
}
`)
  const driver = new NativeDriver(config)
  await driver.start('connector')
  const child = driver.nativeConnector.record, kill = child.process.kill.bind(child.process)
  t.after(async () => {
    if (!child.closed) { kill(); await child.done }
    await fs.rm(directory, { recursive: true, force: true })
  })
  await driver.waitReady('connector')
  return { directory, driver, child }
}

test('native child error after spawn cannot authorize a duplicate component or satisfy exit', async t => {
  const { driver, child } = await nativeConnectorFixture(t)
  let done = false; child.done.then(() => { done = true })
  // Fault injection on a real owned process: Node also emits error when kill
  // fails. No OS permission change or real EPERM condition is induced here.
  child.process.emit('error', Object.assign(new Error('synthetic kill failure'), { code: 'EPERM' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(child.exitObserved, false)
  assert.equal(child.exited, false)
  assert.equal(done, false)
  assert.equal(driver.alive('connector'), true)
  await assert.rejects(driver.start('connector'), { code: 'component_already_owned' })
  assert.equal(driver.nativeConnector.record, child)
  await assert.rejects(driver.stop('connector'), { code: 'connector_stop_unknown' })
  assert.equal(child.exitObserved, true)
})

test('stop completes cleanly once the owned connector child is verifiably dead without publishing stopped', async t => {
  const { directory, driver, child } = await nativeConnectorFixture(t)
  const store = new StateStore(directory, 'synthetic-dead-connector')
  const lifecycle = new EndpointLifecycle({ driver, store, acquire: () => acquireLeases([directory], directory) })
  lifecycle.state = await store.load(); lifecycle.state.phase = 'running'
  lifecycle.release = await lifecycle.acquire()
  try {
    // Abrupt external death: no official stopped publication can ever arrive.
    child.process.kill('SIGKILL'); await child.done
    assert.equal(child.stoppedObserved, false); assert.equal(child.exitObserved, true)
    await driver.stop('connector')
    await lifecycle.stop()
    assert.equal(lifecycle.release, null)
    const saved = await store.load()
    assert.equal(saved.phase, 'stopped'); assert.equal(saved.attention, null)
  } finally {
    if (lifecycle.release) await lifecycle.stop()
  }
})

test('native spawn failure without a PID remains a completed failed start', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint-spawn-failure-')))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const driver = new NativeDriver(driverConfig(directory))
  driver.nativeConnector.options.node = path.join(directory, 'missing-node.exe')
  await driver.start('connector')
  const child = driver.nativeConnector.record
  await child.done
  assert.equal(child.process.pid, undefined)
  assert.equal(driver.alive('connector'), false)
  assert.equal(child.exitObserved, false)
  await driver.stop('connector')
})

test('connector readiness failure leaves the native observation intact', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint-native-start-')))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const driver = new NativeDriver(driverConfig(directory))
  for (const lastError of ['native_configuration_invalid', 'handshake_403', 'native_tls_verification_failed']) {
    driver.nativeConnector = { alive: () => false, status: () => ({ state: 'needs_attention', lastError }) }
    await assert.rejects(driver.waitReady('connector'), { code: 'connector_startup_exited' })
    assert.equal(driver.connectorStatus().lastError, lastError)
  }
})

test('preexisting host is never adopted or started over', async t => {
  const { lifecycle, driver, calls } = await fixture(t)
  driver.hostStatus = () => ({ running: true })
  await assert.rejects(lifecycle.start(), /existing_herdr_requires_handoff/)
  assert.equal(calls.some(c => c.startsWith('start:')), false)
  // NativeDriver.stop only touches owned child handles; no PID/process lookup kill.
})

test('connector startup failure reserves the connector rebuild slot without releasing the owner', async t => {
  const { lifecycle, driver, alive } = await fixture(t)
  driver.waitReady = async component => { if (component === 'connector') throw new LifecycleError('connector_startup_exited') }
  await lifecycle.start()
  assert.ok(lifecycle.release)
  assert.equal(lifecycle.rebuildTarget, 'connector')
  assert.ok(alive.has('herdr'))
  await lifecycle.stop()
  assert.equal(alive.size, 0)
  assert.equal(lifecycle.release, null)
})

test('stop during backoff prevents respawn', async t => {
  let resume, waiting
  const entered = new Promise(r => { waiting = r })
  const f = await fixture(t, { delay: () => new Promise(r => { resume = r; waiting() }) })
  await f.lifecycle.start(); f.alive.delete('connector')
  const tick = advanceUntil(f.lifecycle,()=>Boolean(resume)); await tick; await entered
  const stop = f.lifecycle.stop(); resume(); await Promise.all([tick, stop])
  assert.equal(f.calls.filter(c => c === 'start:connector').length, 1)
  assert.equal(f.alive.size, 0)
})

test('lifecycle journal never alters original files, session or transfer journal', async t => {
  const { lifecycle, directory } = await fixture(t)
  const originals = ['original.bin', 'session.json', 'queue.jsonl', 'credentials.json']
  for (const file of originals) await fs.writeFile(path.join(directory, file), `unchanged:${file}`)
  await lifecycle.start(); await lifecycle.stop()
  for (const file of originals) assert.equal(await fs.readFile(path.join(directory, file), 'utf8'), `unchanged:${file}`)
})

test('shared managed environment removes all reserved pollution, not just overlay keys', () => {
  const config = { programs: { node: '/programs/node', herdr: '/programs/herdr', piPackage: '/programs/pi', piBin: '/programs/bin', gitRoot: '/programs/git' }, herdrConfigRoot: '/config/herdr', herdrStateRoot: '/state/herdr', piConfigDir: '/pi' }
  const env = managedEnvironment(config, { PATH: 'polluted', NODE_OPTIONS: '--require=bad', NODE_PATH: '/bad', BASH_ENV: '/bad', ENV: '/bad', HERDR_SESSION: 'bad', HERDR_SOCKET: '/bad', AGENVO_SECRET: 'bad', BASH_FUNC_bad: 'bad', SystemRoot: 'C:\\Windows' })
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'HERDR_SESSION', 'HERDR_SOCKET', 'AGENVO_SECRET', 'BASH_FUNC_bad']) assert.equal(env[key], undefined)
  assert.equal(env.PATH.includes('polluted'), false)
  assert.equal(env.AGENVO_CONFIG_DIR, undefined)
})


test('stop during startup waits for owned cleanup and never starts connector', async t => {
  const { lifecycle, driver, alive, calls } = await fixture(t)
  let resume, entered
  const ready = new Promise(r => { entered = r })
  driver.waitReady = async c => { if (c === 'herdr') await new Promise(r => { resume = r; entered() }) }
  const start = lifecycle.start()
  const rejected = assert.rejects(start, /startup_cancelled/)
  await ready
  const stops = [lifecycle.stop(), lifecycle.stop()]
  resume(); await Promise.all([rejected, ...stops])
  assert.equal(calls.includes('start:connector'), false)
  assert.equal(alive.size, 0)
  assert.equal(lifecycle.release, null)
  assert.equal(lifecycle.state.attention, null)
})


test('replacement connector never inherits the old process online observation', async t => {
  const { lifecycle, driver, alive } = await fixture(t)
  await lifecycle.start(); await lifecycle.tick()
  assert.equal(lifecycle.snapshot().connection, 'online_snapshot')
  const start = driver.start
  driver.start = async c => { await start(c); if (c === 'connector') driver.status = { state: 'connecting' } }
  alive.delete('connector'); await advanceUntil(lifecycle,()=>!lifecycle.rebuildTarget)
  assert.equal(lifecycle.snapshot().connection, 'connecting')
  await lifecycle.stop()
  assert.equal(lifecycle.snapshot().connection, 'stopped')
})

for (const failureCode of ['ENOSPC', 'EACCES']) {
  test(`stop cleans all owned children even when journal writes fail with ${failureCode}`, async t => {
    const { lifecycle, store, alive, calls } = await fixture(t)
    await lifecycle.start()
    const original = Object.assign(new Error('synthetic journal failure'), { code: failureCode })
    store.save = async () => { throw original }
    await assert.rejects(lifecycle.stop(), error => error.code === 'lifecycle_state_write_failed' && error.cause === original)
    assert.deepEqual(calls.slice(-2), ['stop:connector', 'stop:herdr'])
    assert.equal(alive.size, 0)
    assert.equal(lifecycle.release, null)
    assert.equal(lifecycle.snapshot().journal, 'unavailable')
  })

  test(`partial startup preserves original error and cleans up when attention writes fail with ${failureCode}`, async t => {
    const { lifecycle, store, driver, alive, calls } = await fixture(t)
    const original = new LifecycleError('connector_startup_exited')
    const save = store.save.bind(store)
    store.save = async state => { if (state.phase === 'stopped') throw Object.assign(new Error('synthetic'), { code: failureCode }); await save(state) }
    driver.waitReady = async c => { if (c === 'connector') throw original }
    await lifecycle.start()
    assert.equal(lifecycle.snapshot().attention, original.code)
    await assert.rejects(lifecycle.stop(), { code: 'lifecycle_state_write_failed' })
    assert.deepEqual(calls.slice(-2), ['stop:connector', 'stop:herdr'])
    assert.equal(alive.size, 0)
    assert.equal(lifecycle.release, null)
    assert.equal(lifecycle.snapshot().journal, 'unavailable')
  })
}

test('failed connector cleanup still stops owned Herdr and retains the lease', async t => {
  const { lifecycle, driver, alive, calls } = await fixture(t)
  await lifecycle.start()
  const stop = driver.stop
  const original = new LifecycleError('connector_stop_unknown')
  driver.stop = async c => { if (c === 'connector') { calls.push('stop:connector'); throw original } await stop(c) }
  try {
    await assert.rejects(lifecycle.stop(), error => error === original)
    assert.equal(alive.has('herdr'), false)
    assert.equal(alive.has('connector'), true)
    assert.equal(lifecycle.release,null)
    assert.equal(lifecycle.snapshot().cleanupAttention, 'connector_stop_unknown')
  } finally { driver.stop = stop; await lifecycle.stop() }
})

test('stop during async recovery qualification prevents any replacement spawn', async t => {
  const { lifecycle, driver, alive, calls } = await fixture(t)
  await lifecycle.start()
  let resume, entered
  const waiting = new Promise(r => { entered = r })
  driver.validate = async () => new Promise(r => { resume = r; entered() })
  alive.delete('connector')
  const tick = advanceUntil(lifecycle,()=>Boolean(resume)); await tick; await waiting
  const stop = lifecycle.stop(); resume(); await Promise.all([tick, stop])
  assert.equal(calls.filter(c => c === 'start:connector').length, 1)
  assert.equal(calls.filter(c => c === 'start:herdr').length, 1)
  assert.equal(alive.size, 0)
  assert.equal(lifecycle.release, null)
})

test('unified lifecycle exposes transfer failure without storing it as lifecycle attention', async t => {
  const actions = []
  const transfer = new TransferLifecycle({ driver: { invoke: async action => {
    actions.push(action)
    return { status: 1, stdout: JSON.stringify({ schema: 'memoh.delivery.lifecycle.v1', state: 'unknown', next_due_at: null, error_class: 'permission' }) }
  } } })
  const { lifecycle } = await fixture(t, { transfer })
  await lifecycle.start(); await lifecycle.tick()
  assert.equal(lifecycle.state.phase, 'running'); assert.equal(transfer.snapshot().attention, 'transfer_permission')
  await lifecycle.stop()
  assert.equal((await lifecycle.store.load()).attention, null)
  assert.deepEqual(actions, ['lifecycle-summary'])
})

test('unified stop drains in-flight transfer before stopping components or releasing ownership', async t => {
  let finish, entered
  const ready = new Promise(r => { entered = r })
  const actions = []
  const transfer = new TransferLifecycle({ driver: { invoke: action => {
    actions.push(action)
    return new Promise(r => { finish = () => r({ status: 0, stdout: JSON.stringify({ schema: 'memoh.delivery.lifecycle.v1', state: 'due', next_due_at: null, error_class: 'none' }) }); entered() })
  } } })
  const { lifecycle, alive, calls } = await fixture(t, { transfer })
  await lifecycle.start()
  const tick = lifecycle.tick(); await ready
  const stop = lifecycle.stop()
  lifecycle.transferHint('completion')
  assert.equal(alive.size, 2); assert.ok(lifecycle.release)
  finish(); await Promise.all([tick, stop])
  assert.deepEqual(actions, ['lifecycle-summary'])
  assert.deepEqual(calls.slice(-2), ['stop:connector', 'stop:herdr'])
  assert.equal(alive.size, 0); assert.equal(lifecycle.release, null)
})

test('shared transfer state gets one endpoint lease even across devices and sessions', async t => {
  const { directory } = await fixture(t)
  for (const name of ['one', 'two', 'shared-state']) await fs.mkdir(path.join(directory, name))
  const first = await leaseKeys({ deviceId: 'one', session: 'one', herdrConfigRoot: path.join(directory, 'one'), connector: { enrollmentFile: path.join(directory, 'one') }, transfer: {}, transferConfigDir: path.join(directory, 'config'), transferStateDir: path.join(directory, 'shared-state') })
  const second = await leaseKeys({ deviceId: 'two', session: 'two', herdrConfigRoot: path.join(directory, 'two'), connector: { enrollmentFile: path.join(directory, 'two') }, transfer: {}, transferConfigDir: path.join(directory, 'config'), transferStateDir: path.join(directory, 'shared-state') })
  const release = await acquireLeases(first, directory)
  try { await assert.rejects(acquireLeases(second, directory), /endpoint_already_owned/) }
  finally { await release() }
  const releaseNext = await acquireLeases(second, directory); await releaseNext()
})

const transferDecision = (state, error_class = 'none') => ({ schema: 'memoh.delivery.lifecycle.v1', state, next_due_at: null, error_class })
const transferResult = (action, value, status = 0) => ({ status, stdout: JSON.stringify(action === 'advance-results' ?
  { ...value, delivery_id: 'original-delivery', phase: 'uploading', offset: 3, admitted: true, registered: true, associated: false } : value) })

for (const action of ['lifecycle-summary', 'advance-results']) {
  for (const failure of [
    { name: 'due with exit 1', reason: 'transfer_command_outcome_unknown', result: () => transferResult(action, transferDecision('due'), 1) },
    { name: 'native timeout rejection', reason: 'transfer_command_outcome_unknown', reject: () => new TransferError('transfer_command_outcome_unknown') },
    { name: 'permission decision', reason: 'transfer_permission', result: () => transferResult(action, transferDecision('blocked', 'permission'), 1) },
    { name: 'native permission rejection', reason: 'transfer_permission', reject: () => new TransferError('transfer_permission') },
    { name: 'malformed JSON', reason: 'transfer_summary_output_invalid', result: () => ({ status: 0, stdout: '{' }) },
    { name: 'signaled process', reason: 'transfer_command_outcome_unknown', result: () => ({ status: null, signal: 'SIGTERM', stdout: '' }) },
  ]) {
    test(`stop drain preserves ${action} ${failure.name} before cleanup and across restart`, async t => {
      let finish, entered, completed = false
      const ready = new Promise(r => { entered = r })
      const actions = []
      const commandDriver = { invoke: async (requested, mayInvoke) => {
        assert.ok(mayInvoke()); actions.push(requested)
        if (completed) return transferResult(requested, transferDecision('idle'))
        if (requested !== action) return transferResult(requested, transferDecision('due'))
        return new Promise((resolve, reject) => {
          finish = () => { completed = true; if (failure.reject) reject(failure.reject()); else resolve(failure.result()) }
          entered()
        })
      } }
      const transfer = new TransferLifecycle({ driver: commandDriver })
      const f = await fixture(t, { transfer })
      const cleanupObservations = []
      const originalStop = f.driver.stop
      f.driver.stop = async component => {
        cleanupObservations.push({ component, attention: transfer.snapshot().attention, heldLease: Boolean(f.lifecycle.release) })
        await originalStop(component)
      }
      await f.lifecycle.start()
      const tick = f.lifecycle.tick(); await ready
      const stop = f.lifecycle.stop()
      const duplicateStop = f.lifecycle.stop()
      f.lifecycle.transferHint('completion')
      assert.equal(f.alive.size, 2); assert.ok(f.lifecycle.release)
      assert.equal(cleanupObservations.length, 0)
      finish(); await Promise.all([tick, stop, duplicateStop])
      const expectedActions = action === 'advance-results' ? ['lifecycle-summary', 'advance-results'] : ['lifecycle-summary']
      assert.deepEqual(actions, expectedActions)
      assert.deepEqual(cleanupObservations, ['connector', 'herdr'].map(component => ({ component, attention: failure.reason, heldLease: true })))
      assert.equal(transfer.snapshot().attention, failure.reason)
      assert.equal(f.lifecycle.state.phase, 'stopped')
      assert.equal((await f.store.load()).attention, null)
      assert.equal(f.alive.size, 0); assert.equal(f.lifecycle.release, null)

      const next = f.create({ transfer: new TransferLifecycle({ driver: commandDriver }) })
      await next.start(); await next.tick(); await next.stop()
      assert.deepEqual(actions, [...expectedActions, 'lifecycle-summary'])
      assert.equal((await f.store.load()).attention, null)
    })
  }
}

