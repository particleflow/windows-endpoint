import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ForegroundHost, runForeground } from '../host.mjs'
import { NativeDriver, EndpointLifecycle, LifecycleError, StateStore, acquireLeases, leaseKeys } from '../lifecycle.mjs'
import { TransferLifecycle } from '../transfer-lifecycle.mjs'

const [root, scenario] = process.argv.slice(2)
const notify = value => { if (process.connected) process.send({ fixture: value }) }
let driver, releaseAdvance, releaseReady, releaseConfig, activeHost
if (scenario === 'capacity-recovery') {
  const openLog = ForegroundHost.prototype.openRunLog
  ForegroundHost.prototype.openRunLog = async function () {
    await openLog.call(this)
    activeHost = this
  }
}
async function fillOrdinaryLog() {
  for (let i = 0; i < 130; i++) await activeHost.logEvent({ event:'fixture_padding', data:'x'.repeat(512) })
  notify({event:'log_padding_done'})
}
let failStop = scenario === 'stop-failure'
let failObservation = scenario === 'observation-recheck'
let injected, resumeKill, failPings = 0
const control = message => {
  if (message.fixture?.inject) {
    injected = message.fixture.inject
    if (['kill-error','kill-pending'].includes(injected)) failPings = 3
    if (['log-write','status-write','ledger-write'].includes(injected)) driver.status = {state:'offline', lastError:'connection_error'}
  }
  if (message.fixture === 'fill_ordinary_log') void fillOrdinaryLog()
  if (message.fixture === 'exit_herdr') driver?.children.get('herdr')?.child.send({action:'crash'})
  if (message.fixture === 'resume-kill') resumeKill?.()
  if (scenario === 'fatal-error' && message.fixture === 'uncaught_exception') throw new TypeError('SYNTHETIC-SECRET-MUST-NOT-ENTER-HOST-LOG')
  if (message.fixture === 'crash_connector') driver?.children.get('connector')?.child.send({ action: 'crash' })
  if (message.fixture?.status) driver.status = { state: 'needs_attention', ...message.fixture.status }
  if (message.fixture === 'authentication_failure') driver?.children.get('connector')?.child.send({ action: 'auth_failure' })
  if (message.fixture === 'release_advance') releaseAdvance?.()
  if (message.fixture === 'release_ready') releaseReady?.()
  if (message.fixture === 'release_config') releaseConfig?.()
  if (message.fixture === 'allow_stop') failStop = false
  if (message.fixture === 'allow_observation') { failObservation = false; notify({ event: 'observation_available' }) }
}
process.on('message', control)

function failWrite(kind, pathname) {
  if (injected !== kind) return
  injected = null; notify({event:'injected',kind})
  throw Object.assign(new Error('fixture write failed'), {code:'EIO', syscall:'write', path:pathname})
}
if (scenario === 'write-failure') {
  const rename = fs.rename, open = fs.open
  fs.rename = async (source, target) => {
    if (target.endsWith('host-status.json')) failWrite('status-write','fixture-status')
    if (target.endsWith('lifecycle.json')) failWrite('ledger-write','fixture-ledger')
    return rename(source,target)
  }
  fs.open = async (...args) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.jsonl')) {
      const writeFile = handle.writeFile.bind(handle)
      handle.writeFile = (...values) => { failWrite('log-write','fixture-log'); return writeFile(...values) }
    }
    return handle
  }
  syncBuiltinESMExports()
}
const tickHost = ForegroundHost.prototype.tick
ForegroundHost.prototype.tick = async function () {
  if (this.phase === 'running' && resumeKill) notify({event:'tick_during_kill'})
  return tickHost.call(this)
}

if (scenario === 'early-input') {
  // Deterministic test barrier at the real asynchronous config-read boundary.
  // This fixture-only override is not exposed by CLI/config/environment.
  const configRaw = ForegroundHost.prototype.configRaw
  ForegroundHost.prototype.configRaw = async function () {
    await new Promise(resolve => { releaseConfig = resolve; notify({ event: 'config_waiting' }) })
    return configRaw.call(this)
  }
}

const code = await runForeground({ root, tickMs: 100, createTestRuntime: async ({ config, stateDirectory }) => {
  notify({ event: 'runtime_configuration', session: config.session })
  const children = new Map()
  const orphanFixture = scenario === 'orphan-recovery' ? JSON.parse(await fs.readFile(root + '/orphan-fixture.json', 'utf8')) : null
  function observesOrphan() {
    if (!orphanFixture) return false
    try { process.kill(orphanFixture.pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error }
  }
  driver = {
    children, config:{schema:3}, herdrVersion:'0.9.5', status: { state: 'online', lastError: '' },
    validate: async () => {},
    alive: component => Boolean(children.get(component) && !children.get(component).exited),
    reclaimOrphanHerdr: () => NativeDriver.prototype.reclaimOrphanHerdr.call({marker:root+'/timeout-marker',config,herdr:process.execPath}),
    hostStatus: () => ({ running: scenario === 'orphan-timeout' || observesOrphan() || driver.alive('herdr'), version: '0.9.5', endpoint_compatible: true }),
    ownedHostStatus: async () => {
      if (failPings > 0) { failPings--; throw new Error('fixture_probe_failed') }
      if (failObservation) throw new LifecycleError('herdr_observation_unknown')
      return driver.hostStatus()
    },
    connectorStatus: async () => driver.status,
    start: async component => {
      const child = fork(fileURLToPath(new URL('./host-component.mjs', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] })
      const owned = { child, exited: false }
      owned.done = new Promise(resolve => { child.once('exit', () => { owned.exited = true; resolve() }); child.once('error', () => { owned.exited = true; resolve() }) })
      owned.ready = new Promise(resolve => child.once('message', resolve))
      child.on('message', value => { if (component === 'connector') driver.status = value })
      children.set(component, owned)
      notify({ event: 'component_started', component, pid: child.pid })
      await Promise.race([owned.ready,owned.done.then(()=>{throw new LifecycleError('fixture_startup_exited')})])
      if (scenario === 'startup-drain' && component === 'herdr') await new Promise(resolve => {releaseReady=resolve;notify({event:'ready_waiting'})})
    },
    waitReady: NativeDriver.prototype.waitReady,
    recoverConnector: NativeDriver.prototype.recoverConnector,
    stop: async component => {
      if (component === 'herdr' && injected === 'kill-error') {
        injected = null; throw Object.assign(new Error('fixture stop failed'), {code:'EIO', syscall:'kill', path:'fixture-herdr'})
      }
      if (component === 'herdr' && injected === 'kill-pending') {
        injected = null; notify({event:'kill_pending'}); await new Promise(resolve => { resumeKill = resolve })
        throw Object.assign(new Error('fixture late kill failure'), {code:'EIO',syscall:'kill'})
      }
      if (scenario === 'concurrent-stop' && component === 'connector') {
        await new Promise(resolve => { releaseReady = resolve; notify({event:'stopping_connector'}) })
      }
      if (failStop && component === 'connector') throw new LifecycleError('connector_stop_unknown')
      const owned = children.get(component)
      if (!owned || owned.exited) return
      owned.child.send({ action: 'stop' })
      await owned.done
      notify({ event: 'component_stopped', component })
    },
  }
  const transfer = new TransferLifecycle({ driver: { invoke: async action => {
      if (scenario.startsWith('transfer-source-') && injected) {
        injected = null
        throw Object.assign(new Error('fixture transfer read'), {code:'EIO',syscall:'read'})
      }
      notify({ event: 'transfer_action', action })
    const result = { schema: 'memoh.delivery.lifecycle.v1', state: 'idle', next_due_at: null, error_class: 'none' }
    if (scenario === 'unknown-transfer') { result.state = 'unknown'; result.error_class = 'unknown' }
    if (scenario === 'drain-failure') {
      result.state = 'due'
      if (action === 'advance-results') {
        await new Promise(resolve => { releaseAdvance = resolve; notify({ event: 'advance_waiting' }) })
        return { status: 1, stdout: JSON.stringify({ ...result, delivery_id: 'original-delivery', phase: 'uploading', offset: 3, admitted: true, registered: true, associated: false }) }
      }
    }
    return { status: 0, stdout: JSON.stringify(result) }
  } } })
  if (scenario.startsWith('transfer-source-')) {
    const tick = transfer.tick.bind(transfer)
    transfer.tick = () => { if (injected) transfer.hint('owner'); return tick() }
  }
  return new EndpointLifecycle({ driver, transfer, store: new StateStore(stateDirectory, config.deviceId), acquire: async () => acquireLeases(await leaseKeys(config), stateDirectory) })
} })
process.removeListener('message', control)
process.exitCode = code
if (process.connected) process.disconnect()
