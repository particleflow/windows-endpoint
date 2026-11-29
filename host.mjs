import * as fs from 'node:fs/promises'
import { writeSync, fsyncSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { EndpointError, validateConfig, validateDirectory, verifyBundle, isNativeRuntimeConfig, connectorConfigReference } from './endpoint.mjs'
import { deploymentLayout, deploymentReferences, hostReferenceLayout, errorDetails } from './deployment.mjs'
import { acquireLeases, leaseKey, LifecycleError, StateStore } from './lifecycle.mjs'
import { createExplicitRuntime, validateRuntimeRequest, RuntimeError } from './runtime.mjs'
import { nativePiCatalogHostOptions } from './pi-native-catalog-profile.mjs'
import { nativeCatalogPendingName } from './pi-native-catalog-transaction.mjs'
import { producerPendingName } from './producer-upgrade.mjs'

export const piNativeCatalogBindingVersion=1

export class HostError extends Error {
  constructor(code) { super(code); this.code = code }
}
const safeCode = error => error instanceof HostError || error instanceof LifecycleError || error instanceof EndpointError || error instanceof RuntimeError ? error.code :
  ['EACCES', 'EPERM', 'EROFS'].includes(error?.code) ? 'host_storage_permission_denied' : error?.code === 'ENOSPC' ? 'host_storage_full' : 'host_operation_failed'
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
async function regular(file, limit = Infinity) {
  const st = await fs.lstat(file)
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > limit) throw new HostError('host_input_unsafe')
  return fs.readFile(file, 'utf8')
}
async function ensureDirectory(directory) {
  try { await fs.mkdir(directory) } catch (error) { if (error.code !== 'EEXIST') throw error }
  await validateDirectory(directory)
}
function validatedStatus(value) {
  const fields = ['schema', 'owner', 'runId', 'pid', 'updatedAt', 'phase', 'health', 'attention', 'configuration', 'components', 'connection', 'componentLifecycle', 'transfer', 'evidence', 'ready', 'desktop', 'agent', 'transferAutomaticRecovery', 'log']
  // Earlier schema-1 observations lack control availability. Accept that exact
  // older shape as unknown, without inferring an open channel from a live PID.
  if (value && Object.hasOwn(value, 'control')) fields.push('control')
  if (value && Object.hasOwn(value, 'piCatalog')) fields.push('piCatalog')
  if (value && Object.hasOwn(value, 'piCatalogDeferred')) fields.push('piCatalogDeferred')
  const code = item => item === null || typeof item === 'string' && /^[a-z_]{1,80}$/.test(item)
  const objectFields = (item, names) => item && typeof item === 'object' && Object.keys(item).sort().join(',') === names.sort().join(',')
  const invalid = () => { throw new HostError('host_status_invalid') }
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== fields.sort().join(',') || value.schema !== 1 || value.owner !== 'windows-endpoint-host' || !Number.isSafeInteger(value.updatedAt) || value.ready !== false || value.transferAutomaticRecovery !== false) invalid()
  if (!/^[a-f0-9-]{36}$/.test(value.runId) || !Number.isSafeInteger(value.pid) || value.pid < 1 || !['starting', 'running', 'stopping', 'stopped', 'failed', 'stop_failed'].includes(value.phase) || !['needs_attention', 'blocked', 'observed_fixture', 'observed_components'].includes(value.health) || !code(value.attention)) invalid()
  if (!['unverified', 'missing', 'loaded', 'invalid', 'changed_restart_required'].includes(value.configuration) || !['unavailable_unqualified', 'unavailable_missing', 'unavailable_invalid', 'synthetic_fixture', 'verified_local'].includes(value.components) || !['unverified', 'authorization_unverified', 'authorization_required', 'online_snapshot', 'offline', 'connecting', 'authenticating', 'stopped', 'needs_attention', 'recovering'].includes(value.connection)) invalid()
  if (!['host_process_only', 'synthetic_components', 'native_components'].includes(value.evidence) || value.desktop !== 'unavailable' || value.agent !== 'unavailable_unqualified' || !['unverified', 'recording', 'capacity_reached', 'write_failed'].includes(value.log)) invalid()
  if (Object.hasOwn(value, 'control') && !['unverified', 'stdin_open', 'stdin_closed'].includes(value.control)) invalid()
  if (Object.hasOwn(value, 'piCatalog') && !['unverified', 'updated', 'unchanged', 'unavailable', 'cancelled', 'conflict'].includes(value.piCatalog)) invalid()
  if (Object.hasOwn(value, 'piCatalogDeferred') && (!Number.isSafeInteger(value.piCatalogDeferred) || value.piCatalogDeferred < 0)) invalid()
  if (value.componentLifecycle !== null) {
    const c = value.componentLifecycle
    if (!objectFields(c, ['phase', 'attention', 'cleanupAttention', 'journal', 'restartsInWindow']) || !['stopped', 'starting', 'running', 'stopping', 'needs_attention'].includes(c.phase) || !code(c.attention) || !code(c.cleanupAttention) || !['unavailable', 'observed', 'unverified'].includes(c.journal) || !Number.isSafeInteger(c.restartsInWindow) || c.restartsInWindow < 0 || c.restartsInWindow > 100) invalid()
  }
  if (value.transfer !== 'not_included_pending_qualification' && (!objectFields(value.transfer, ['state', 'attention', 'active']) || !['stopped', 'unverified', 'due', 'idle', 'waiting', 'blocked', 'needs_attention', 'retry_hint'].includes(value.transfer.state) || !code(value.transfer.attention) || typeof value.transfer.active !== 'boolean')) invalid()
  return value
}

export class ForegroundHost {
  constructor({ root, emit = () => {}, createTestRuntime = null, inheritedHostLease = null, runStart = Date.now(), piCatalogBinding = null, piNativeCatalog=null, requestedPiCatalogProvider=null }) {
    if(piCatalogBinding!==null)throw new HostError('host_pi_catalog_file_sync_retired')
    this.root = root; this.layout = deploymentLayout(root)
    this.stateDirectory = path.join(this.layout.data, 'endpoint')
    this.stopFile = path.join(this.stateDirectory, 'stop-request.json')
    this.statusFile = path.join(this.stateDirectory, 'host-status.json')
    this.logDirectory = path.join(this.layout.logs, 'endpoint-host')
    this.configFile = path.join(this.layout.config, 'endpoint.json')
    this.runtimeFile = path.join(this.layout.config, 'runtime.json')
    this.emit = emit; this.createTestRuntime = createTestRuntime
    this.inheritedHostLease = inheritedHostLease
    this.piNativeCatalog=piNativeCatalog;this.requestedPiCatalogProvider=requestedPiCatalogProvider
    this.runId = randomUUID(); this.runStart = runStart; this.phase = 'starting'; this.attention = null
    this.stopReason = null; this.control = 'unverified'
    this.stopTrigger = null; this.fatalOrigin = null; this.fatalType = null
    this.configuration = 'unverified'; this.components = 'unavailable_unqualified'; this.connection = 'unverified'
    this.release = null; this.runtime = null; this.stopRequested = false
    this.active = null; this.starting = null; this.closing = null; this.publishing = null
    this.logState = 'unverified'; this.lastEvent = null; this.initialized = false; this.publishedOnce = false
  }
  logLine(event) { return `${JSON.stringify({ schema: 1, runId: this.runId, at: Date.now(), ...event })}\n` }
  componentDiagnostics() { return this.runtime?.driver?.diagnostics?.() || [] }
  async recordError(error, event = 'operation_failed') {
    this.tickHadError = true
    const details = errorDetails(error)
    const key = JSON.stringify({ event, ...details })
    if (key === this.lastError) return
    if (await this.logEvent({event, ...details})) this.lastError = key
  }
  async logEvent(event) {
    if (!this.logHandle) return
    try { await this.logHandle.writeFile(this.logLine(event)); await this.logHandle.sync(); return true }
    catch (error) { if (this.phase !== 'running') throw error; this.logState = 'write_failed'; this.publishedOnce = false }
  }
  attachProcessDiagnostics() {
    this.onFatal = (_error, origin) => {
      this.fatalOrigin = origin === 'unhandledRejection' ? 'unhandled_rejection' : 'uncaught_exception'
      this.fatalType = 'Error'
      try { if (['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError'].includes(_error?.name)) this.fatalType = _error.name } catch { /* Inspecting a thrown value must not replace the original failure. */ }
    }
    this.onProcessExit = exitCode => {
      // Observation only: no catch/restart, lease release or component stop.
      // TerminateProcess/SIGKILL/power loss cannot run this hook.
      try {
        const line = this.logLine({ event: 'process_exit', exitCode, stopTrigger: this.stopTrigger,
          fatalOrigin: this.fatalOrigin, fatalType: this.fatalType, cleanup: 'not_confirmed_by_process_exit', components: this.componentDiagnostics() })
        writeSync(this.logHandle.fd, line); fsyncSync(this.logHandle.fd)
      } catch { /* Diagnostic failure must not change the original exit. */ }
    }
    process.on('uncaughtExceptionMonitor', this.onFatal); process.on('exit', this.onProcessExit)
  }
  async closeLog() {
    process.off('uncaughtExceptionMonitor', this.onFatal); process.off('exit', this.onProcessExit)
    await this.logHandle?.close()
  }
  snapshot() {
    const runtime = this.runtime?.snapshot()
    // A later config observation must not replace a terminating input/I/O error.
    const attention = this.stopReason || (this.phase === 'running' ? this.pendingAttention : null) || this.attention || runtime?.attention || runtime?.cleanupAttention || null
    const connection = attention === 'connector_authentication_required' ? 'authorization_required' : runtime?.connection || this.connection
    return { schema: 1, owner: 'windows-endpoint-host', runId: this.runId, pid: process.pid, updatedAt: Date.now(),
      phase: this.phase, control: this.control, health: attention ? 'needs_attention' : this.configuration !== 'loaded' || !this.runtime ? 'blocked' : this.createTestRuntime ? 'observed_fixture' : 'observed_components',
      attention, configuration: this.configuration, components: this.components, connection,
      componentLifecycle: runtime ? { phase: runtime.phase, attention: runtime.attention, cleanupAttention: runtime.cleanupAttention, journal: runtime.journal, restartsInWindow: runtime.restartsInWindow } : null,
      transfer: runtime?.transfer && typeof runtime.transfer === 'object' ? { state: runtime.transfer.state, attention: runtime.transfer.attention, active: runtime.transfer.active } : 'not_included_pending_qualification',
      evidence: this.createTestRuntime ? 'synthetic_components' : this.components === 'verified_local' ? 'native_components' : 'host_process_only',
      ready: false, desktop: 'unavailable', agent: 'unavailable_unqualified', transferAutomaticRecovery: false, log: this.logState,
      ...(this.piNativeCatalog ? { piCatalog:'unverified', piCatalogDeferred:0 } : {}) }
  }
  async configRaw(file = this.configFile) {
    try {
      await validateDirectory(this.layout.config)
      return await regular(file)
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  publish(rebuilding = false) {
    if (this.publishing) return this.publishing
    const operation = (async () => {
      const snapshot = validatedStatus(this.snapshot())
      if (!this.initialized) { this.emit(snapshot); return }
      const event = JSON.stringify({ log: snapshot.log, phase: snapshot.phase, control: snapshot.control, health: snapshot.health, attention: snapshot.attention, configuration: snapshot.configuration, components: snapshot.components, connection: snapshot.connection,
        componentPhase: snapshot.componentLifecycle?.phase || null, restarts: snapshot.componentLifecycle?.restartsInWindow || 0, transferState: snapshot.transfer?.state || null, transferReason: snapshot.transfer?.attention || null,
        stopTrigger: this.stopTrigger, connectionReason: this.runtime?.snapshot()?.connectionReason || null, componentDiagnostics: this.componentDiagnostics(), ...(snapshot.piCatalog ? { piCatalog: snapshot.piCatalog, piCatalogDeferred: snapshot.piCatalogDeferred } : {}) })
      if (!rebuilding && this.publishedOnce && event === this.lastEvent) return
      const temporary = path.join(this.stateDirectory, `.host-status-${randomUUID()}.tmp`)
      try {
        const handle = await fs.open(temporary, 'wx')
        try { await handle.writeFile(`${JSON.stringify(snapshot)}\n`); await handle.sync() } finally { await handle.close() }
        await fs.rename(temporary, this.statusFile)
        this.publishedOnce = true
      } catch (error) {
        this.publishedOnce = false
        await fs.unlink(temporary).catch(() => {})
        await this.recordError(error, 'status_write_skipped')
      }
      if (rebuilding || event !== this.lastEvent) {
        await this.logEvent(JSON.parse(event))
        this.lastEvent = event
        this.emit(this.snapshot())
      }
    })()
    this.publishing = operation
    operation.then(() => { this.publishing = null }, () => { this.publishing = null })
    return operation
  }
  async start() {
    this.starting = this.startOwned()
    try { await this.starting } finally { this.starting = null }
    if (this.stopTrigger === 'stop_requested' && this.stopRequested && !this.closing) await this.stop()
  }
  async acquireHost() {
    await validateDirectory(this.root)
    await ensureDirectory(this.layout.data); await ensureDirectory(this.stateDirectory)
    await ensureDirectory(this.layout.logs); await ensureDirectory(this.logDirectory)
    this.release = this.inheritedHostLease || await acquireLeases([await leaseKey('host', this.root)], this.stateDirectory)
    if (!this.inheritedHostLease) this.runStart = Date.now()
  }
  async pendingTransactions() {
    const pending = []
    for (const [marker, reason] of [['profile-switch-pending.json','profile_switch_recovery_required'], [nativeCatalogPendingName,'pi_catalog_recovery_required'], [producerPendingName,'producer_recovery_required']]) {
      try { await fs.lstat(path.join(this.stateDirectory, marker)); pending.push(reason) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return pending
  }
  async consumeRequest() {
    const claimed = path.join(this.stateDirectory, `stop-request-${this.runId}.json`)
    try { await fs.rename(this.stopFile, claimed) }
    catch (error) { if (error.code !== 'ENOENT') await this.recordError(error); return false }
    try {
      const value = JSON.parse(await regular(claimed))
      if (!value || Object.keys(value).length !== 1 || !Number.isSafeInteger(value.issuedAt) || value.issuedAt < 0) throw new HostError('host_stop_request_invalid')
      return value.issuedAt >= this.runStart
    } catch {
      const error = new HostError('host_stop_request_invalid')
      if (this.logHandle) await this.recordError(error)
      else await fs.appendFile(path.join(this.logDirectory,'preflight.jsonl'),this.logLine({reason:error.code}))
      return false
    }
    finally { await fs.unlink(claimed) }
  }
  async startOwned() {
    if (!this.release) await this.acquireHost()
    this.initialized = true
    await this.openRunLog()
    const pending = await this.pendingTransactions().catch(async error => { await this.recordError(error); return [] })
    this.pendingAttention = pending.length ? 'host_' + pending[0] : null
    for (const reason of pending) await this.logEvent({ reason: 'host_' + reason })
    if (await this.consumeRequest()) { this.stopTrigger = 'stop_requested'; this.stopRequested = true; return }
    await this.startRuntime()
    this.phase = 'running'
    await this.publish()
  }
  async startRuntime() {
    try {
      const raw = this.config ? null : await this.configRaw()
      if (await this.consumeRequest()) { this.stopTrigger = 'stop_requested'; this.stopRequested = true; return }
      if (!this.config) {
        if (raw === null) { this.configuration = 'missing'; throw new HostError('host_configuration_missing') }
        let config
        try { config = validateConfig(JSON.parse(raw)) } catch { throw new HostError('host_configuration_invalid') }
        if (config.schema === 1) {
          const expected = deploymentReferences(this.root, { manifestSha256: config.manifestSha256, nasOrigin: config.nasOrigin, deviceId: config.deviceId, runtimeId: config.runtimeId, instanceId: config.instanceId, session: config.session })
          for (const key of ['sourceRoot','herdrConfigRoot','herdrStateRoot','agenvoConfigDir','piConfigDir','transferConfigDir','transferStateDir']) {
            if (!samePath(config[key], expected[key])) throw new HostError('host_configuration_root_mismatch')
          }
          try { await verifyBundle(config.bundleRoot, config.manifestSha256) }
          catch (error) { this.components = error.code === 'ENOENT' ? 'unavailable_missing' : 'unavailable_invalid' }
        }
        this.config = config; this.configuration = 'loaded'
      }
      const config = this.config
      const incompatible = config.schema === 1 ? [] : hostReferenceLayout(this.root, config).references.filter(ref => !ref.compatible).map(ref => ref.role)
      this.attention = incompatible.length ? 'host_reference_overlap' : null
      const piBlocked = incompatible.some(role => role === 'piConfigDir' || role.startsWith('programs.pi'))
      const packageRoot = path.dirname(fileURLToPath(import.meta.url))
      if (!piBlocked) {
        try {
          let manifest
          try { manifest = JSON.parse(await regular(path.join(packageRoot,'candidate.json'))) } catch (error) { if (error.code !== 'ENOENT') throw error }
          this.piNativeCatalog = (await nativePiCatalogHostOptions({config,packageRoot,manifest,requestedProviderId:this.requestedPiCatalogProvider})).piNativeCatalog
        } catch (error) { this.attention ||= safeCode(error); await this.recordError(error) }
      }
      const runtimeRaw = this.request ? null : await this.configRaw(this.runtimeFile)
      if (runtimeRaw !== null) this.request = validateRuntimeRequest(JSON.parse(runtimeRaw), config)
      if (!this.createTestRuntime && !this.request) throw new HostError('runtime_input_missing')
      const transferBlocked = incompatible.some(role => role.startsWith('transfer'))
      const request = transferBlocked ? { ...this.request, transfer: 'disabled' } : this.request
      const runtime = this.createTestRuntime ? await this.createTestRuntime({config,stateDirectory:this.stateDirectory,piNativeCatalog:this.piNativeCatalog}) :
        await createExplicitRuntime({config,stateDirectory:this.stateDirectory,request,
          connectorEnabled:!piBlocked && !incompatible.some(role => role === 'connector.enrollmentFile' || role === 'programs.connectorPackage' || role === 'programs.node' || role === 'sourceRoot'),
          piCatalogEntry:this.piNativeCatalog && path.join(packageRoot,'pi-native-catalog-profile.mjs')})
      this.runtime = runtime
      try {
        await runtime.start({onQualified: () => {}, onRecovery: () => this.publish(true), checkpoint: async () => {
          if (await this.consumeRequest()) { this.stopRequested = true; this.stopTrigger = 'stop_requested' }
          if (this.stopRequested) throw new LifecycleError('startup_cancelled')
        }})
      } catch (error) { this.runtime = null; throw error }
      this.components = this.createTestRuntime ? 'synthetic_fixture' : 'verified_local'
    } catch (error) {
      if (this.stopRequested) return
      this.attention = safeCode(error)
      if (!this.config && this.configuration !== 'missing') this.configuration = 'invalid'
      await this.recordError(error)
    }
  }
  async openRunLog() {
    if (this.logHandle) return
    this.logHandle = await fs.open(path.join(this.logDirectory, `${this.runId}.jsonl`), 'ax')
    this.attachProcessDiagnostics(); this.logState = 'recording'
    await this.publish()
  }
  async tick() {
    if (this.active) return this.active
    this.active = (async () => {
      if (this.stopRequested || this.phase !== 'running') return
      if (await this.consumeRequest()) return 'stop_requested'
      if (this.runtime) await this.runtime.tick()
      else await this.startRuntime()
    })()
    try { return await this.active } finally { this.active = null }
  }
  async stop(reason = null) {
    this.stopRequested = true
    if (reason) this.stopReason ||= reason
    if (this.closing) return this.closing
    this.closing = this.stopOwned()
    try { return await this.closing } finally { this.closing = null }
  }
  async stopOwned() {
    this.phase = 'stopping'
    this.attention ||= this.runtime?.snapshot().attention
    const runtimeStop = this.runtime?.stop()
    const stopped = runtimeStop?.then(() => null, error => error)
    await this.publishing?.catch(() => {})
    if (this.logHandle) await this.publish().catch(() => {})
    if (this.starting) await this.starting.catch(error => { this.attention ||= safeCode(error) })
    if (this.active) await this.active.catch(error => { this.attention ||= safeCode(error) })
    const failure = await stopped
    const attention = this.snapshot().attention
    this.attention = failure ? safeCode(failure) : null
    this.phase = failure ? 'failed' : 'stopped'
    await this.publishing?.catch(() => {})
    await this.publish().catch(() => {})
    try {
      if (this.logHandle) {
        try { await this.logEvent({ event: 'foreground_result', returnCode: failure ? 2 : 0,
          stopTrigger: this.stopTrigger, phase: this.phase, attention, components: this.componentDiagnostics() }) }
        finally { await this.closeLog() }
      } else if (this.release) {
        await fs.appendFile(path.join(this.logDirectory, 'preflight.jsonl'), this.logLine({at:this.runStart, reason:this.snapshot().attention}))
      }
    } finally { if (this.release) { await this.release(); this.release = null } }
    return true
  }
}

export async function readHostStatus(root) {
  const layout = deploymentLayout(root)
  await validateDirectory(root)
  const directory = path.join(layout.data, 'endpoint')
  await validateDirectory(directory)
  const value = validatedStatus(JSON.parse(await regular(path.join(directory, 'host-status.json'), 32768)))
  // Cached disk data never proves a process or a PC capability is alive.
  return { ...value, control: value.control ?? 'unverified', observation: 'cached', ready: false, transferAutomaticRecovery: false }
}

export async function runForeground({ root, input = process.stdin, output = process.stdout, createTestRuntime = null, inheritedHostLease = null, runStart = Date.now(), piCatalogBinding = null, piNativeCatalog=null, requestedPiCatalogProvider=null, recoveryError, tickMs = 1000 }) {
  let resolveDone, stopping = false, timer, buffer = ''
  const report = error => { void host.recordError(error).catch(() => {}) }
  const done = new Promise(resolve => { resolveDone = resolve })
  const emit = value => {
    try { if (!output.destroyed && output.writable) output.write(`${JSON.stringify(value)}\n`) } catch (error) { report(error) }
  }
  const host = new ForegroundHost({ root, emit, createTestRuntime, inheritedHostLease, runStart, piCatalogBinding, piNativeCatalog, requestedPiCatalogProvider })
  host.control = input.readableEnded || input.destroyed ? 'stdin_closed' : 'stdin_open'
  const stop = async (reason, trigger = 'stop_command') => {
    host.stopTrigger ||= trigger
    // Capture an error even when an earlier clean stop is already draining.
    if (reason) host.stopReason ||= reason
    if (stopping) return
    stopping = true
    try {
      if (host.phase !== 'stopped') await host.stop(reason)
      clearInterval(timer)
      resolveDone(reason || host.phase === 'failed' ? 2 : 0)
    } catch {
      emit({ error: 'host_shutdown_failed', ready: false })
      clearInterval(timer)
      resolveDone(2)
    }
  }
  const sigint = () => { void stop(null, 'sigint') }, sigterm = () => { void stop(null, 'sigterm') }
  const onData = chunk => {
    for (const part of chunk.toString('utf8').split(/(?<=\n)/)) {
      buffer += part
      if (!part.endsWith('\n')) continue
      const line = buffer; buffer = ''
      let value
      try { value = JSON.parse(line) } catch { value = null }
      if (!value || Object.keys(value).length !== 1 || !['status', 'stop'].includes(value.action)) { report(new HostError('host_control_input_invalid')); continue }
      if (value.action === 'stop') void stop()
      else emit(host.snapshot())
    }
  }
  const onEnd = () => { host.control = 'stdin_closed' }
  const onOutputError = report
  input.on('data', onData); input.once('end', onEnd); output.on('error', onOutputError)
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm)
  const start = async () => {
    try { await host.start() }
    catch (error) {
      if (error.code === 'endpoint_already_owned') return stop(error.code, 'startup_failed')
      host.attention = safeCode(error)
      await host.recordError(error).catch(report)
      await host.publish().catch(report)
    }
  }
  try {
    await start()
    if (recoveryError) await host.recordError(recoveryError).catch(report)
    if (host.stopRequested && host.stopTrigger === 'stop_requested') await stop(null, host.stopTrigger)
    if (!host.stopRequested) {
      timer = setInterval(() => {
        if (host.starting || host.active || host.publishing || stopping) return
        host.tickHadError = false
        const beat = host.phase === 'starting' ? start : () => host.tick()
        void beat().then(async request => {
          if (request || host.stopRequested && host.stopTrigger === 'stop_requested') return stop(null, request || host.stopTrigger)
          await host.publish()
          if (!host.tickHadError && host.publishedOnce) host.lastError = null
        }).catch(error => host.recordError(error)).catch(report)
      }, tickMs)
    }
    return await done
  } finally {
    clearInterval(timer)
    input.off('data', onData); input.off('end', onEnd); input.pause()
    output.off('error', onOutputError)
    process.off('SIGINT', sigint); process.off('SIGTERM', sigterm)
  }
}

export async function readHostHandoff(root, requestId) {
  const layout = deploymentLayout(root)
  await validateDirectory(root); await validateDirectory(layout.config)
  const config = validateConfig(JSON.parse(await regular(path.join(layout.config, 'endpoint.json'))))
  return new StateStore(path.join(layout.data, 'endpoint'), config.deviceId).handoffStatus(requestId)
}

export async function hostMain(args) {
  const [command, option, root, ...extra] = args
  if (command === 'handoff-status' && option === '--root' && typeof root === 'string' && extra.length === 2 && extra[0] === '--request-id') {
    try { process.stdout.write(`${JSON.stringify(await readHostHandoff(root, extra[1]))}\n`); return 0 }
    catch (error) { throw new HostError(error.code?.startsWith('handoff_') ? error.code : safeCode(error)) }
  }
  const catalogOption = command === 'run' && extra.length === 2 && extra[0] === '--pi-catalog-provider' && /^[A-Za-z0-9_.-]{1,100}$/.test(extra[1])
  if (!['run', 'status'].includes(command) || option !== '--root' || typeof root !== 'string' || extra.length && !catalogOption) throw new HostError('host_arguments_invalid')
  if (command === 'run') {
    let recoveryError
    try {
      if ((await new ForegroundHost({ root }).pendingTransactions()).length) {
        const { programDeployment, recoverHostTransactions } = await import('./program-deployment.mjs')
        recoveryError = await recoverHostTransactions(await programDeployment(root))
      }
    } catch (error) { recoveryError = error }
    return runForeground({ root, requestedPiCatalogProvider:catalogOption?extra[1]:null, recoveryError })
  }
  process.stdout.write(`${JSON.stringify(await readHostStatus(root))}\n`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const code = await hostMain(process.argv.slice(2)); if (process.argv[2] === 'run') process.exit(code) }
  catch (error) { process.stderr.write(`${JSON.stringify({ error: safeCode(error), ready: false })}\n`); process.exitCode = 2 }
}
