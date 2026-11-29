import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { catalog, managedEnvironment, programPaths, transferLocations, isNativeRuntimeConfig, connectorConfigReference, requireNativeRuntime } from './endpoint.mjs'
import { NativeRuntimeConnector } from './native-connector.mjs'
import { handoffPayload, validHandoffRecord, handoffObservation } from './handoff.mjs'
import { validSessionContinuation } from './session-continuation.mjs'

const execFileAsync = promisify(execFile)
async function defaultKillTree(pid, timeout = 10000) {
  if (!Number.isSafeInteger(pid) || pid < 1) return
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe')
    await execFileAsync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout })
    return
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* Already exited. */ }
}
// Internal foreground lifecycle. No business dispatch, transfer implementation,
// network service, OS startup registration, credential editing or second watchdog.
export class LifecycleError extends Error {
  constructor(code) { super(code); this.code = code }
}
function demand(ok, code) { if (!ok) throw new LifecycleError(code) }
const restartHistoryLimit = 100
function code(error) { return error instanceof LifecycleError ? error.code : 'lifecycle_operation_failed' }
function connectorFailure(error) {
  return new LifecycleError(typeof error?.code === 'string' && /^(native_connector|connector)_[a-z_]+$/.test(error.code) ? error.code : 'connector_operation_failed')
}
async function readFile(file, limit = 262144) {
  const s = await fs.lstat(file)
  demand(s.isFile() && !s.isSymbolicLink() && s.nlink === 1 && s.size <= limit, 'unsafe_lifecycle_input')
  return fs.readFile(file, 'utf8')
}
async function readJSON(file) { return JSON.parse(await readFile(file)) }
// Windows named pipes are used only as OS lifetime leases; no commands/data are
// accepted. Their handles disappear on process death, without PID/file stealing.
// Unix socket leases support development tests; stale Unix sockets fail closed.
export async function acquireLeases(keys, directory) {
  const handles = []
  try {
    for (const key of [...new Set(keys)].sort()) {
      const id = createHash('sha256').update(key.toLowerCase()).digest('hex').slice(0, 32)
      const address = process.platform === 'win32' ? `\\\\.\\pipe\\memoh-endpoint-${id}` : path.join(directory, `${id}.sock`)
      const handle = net.createServer({ pauseOnConnect: true }, socket => socket.destroy())
      await new Promise((resolve, reject) => {
        handle.once('error', error => reject(error.code === 'EADDRINUSE' ? new LifecycleError('endpoint_already_owned') : error))
        handle.listen({ path: address, exclusive: true }, resolve)
      })
      handles.push(handle)
    }
  } catch (error) {
    await Promise.all(handles.map(h => new Promise(resolve => h.close(resolve))))
    throw error
  }
  return async () => Promise.all(handles.map(h => new Promise(resolve => h.close(resolve))))
}

export class StateStore {
  constructor(directory, identity, { io = fs, checkpoint = async () => {} } = {}) {
    this.directory = directory; this.identity = identity; this.file = path.join(directory, 'lifecycle.json')
    this.io = io; this.checkpoint = checkpoint; this.writes = Promise.resolve()
  }
  serialize(operation) {
    const pending = this.writes.then(operation)
    this.writes = pending.catch(() => {})
    return pending
  }
  async load() {
    demand(path.isAbsolute(this.directory), 'canonical_state_root_required')
    const directory = await fs.realpath(this.directory)
    let data, missing = false
    try { data = await readJSON(path.join(directory, path.basename(this.file))) } catch (cause) { if (cause.code !== 'ENOENT') throw Object.assign(new LifecycleError('lifecycle_state_unreadable'), {cause}); missing = true }
    if (missing) return { schema: 1, identity: this.identity, phase: 'stopped', restarts: [], attention: null }
    demand(data && typeof data === 'object' && !Array.isArray(data), 'lifecycle_state_mismatch')
    demand([1, 2].includes(data.schema) && data.identity === this.identity && Array.isArray(data.restarts) && data.restarts.length <= restartHistoryLimit && data.restarts.every(t => Number.isSafeInteger(t) && t >= 0), 'lifecycle_state_mismatch')
    demand(['stopped', 'starting', 'running', 'stopping', 'needs_attention'].includes(data.phase) && (data.attention === null || /^[a-z_]{1,80}$/.test(data.attention)), 'lifecycle_state_mismatch')
    demand(data.sessionContinuation === undefined || validSessionContinuation(data.sessionContinuation), 'lifecycle_state_mismatch')
    if (data.producerUpgrade !== undefined) {
      const p = data.producerUpgrade
      demand(p && Object.keys(p).sort().join(',') === 'planSha256,requestId,schema' && p.schema === 1 &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(p.requestId) && /^[a-f0-9]{64}$/.test(p.planSha256), 'lifecycle_producer_upgrade_mismatch')
    }
    if (data.infrastructureRecovery !== undefined) {
      const r = data.infrastructureRecovery
      demand(r && Object.keys(r).sort().join(',') === 'attempts,businessReplayed,configuration,fromState,previousAttention,previousPhase,run,schema' &&
        r.schema === 1 && ['attempts','configuration','fromState'].every(k => /^[a-f0-9]{64}$/.test(r[k])) && /^[a-f0-9-]{36}$/.test(r.run) &&
        (['needs_attention', 'stopped'].includes(r.previousPhase) && ['herdr_observation_unknown', 'connector_stop_unknown'].includes(r.previousAttention) || r.previousPhase === 'running' && r.previousAttention === null) &&
        r.businessReplayed === false, 'lifecycle_recovery_mismatch')
    }
    demand(data.schema === 1 ? data.handoff === undefined : validHandoffRecord(data.handoff) && data.handoff.payload.native.device_id === this.identity, 'lifecycle_handoff_mismatch')
    return data
  }
  save(data) {
    const { schema, identity, phase, attention, restarts, handoff, producerUpgrade, infrastructureRecovery, sessionContinuation } = data
    const snapshot = Object.fromEntries(Object.entries({ schema, identity, phase, attention, restarts, handoff, producerUpgrade, infrastructureRecovery, sessionContinuation }).filter(([, value]) => value !== undefined))
    return this.serialize(async () => {
      const current = await this.load()
      // Ordinary lifecycle saves cannot erase or regress an ack written while
      // their state snapshot was in flight. Only the methods below mutate it.
      if (current.handoff) { snapshot.schema = 2; snapshot.handoff = current.handoff }
      else demand(snapshot.handoff === undefined && snapshot.schema === 1, 'lifecycle_handoff_write_required')
      await this.write(snapshot)
    })
  }
  async write(data) {
    // Existing journal and publication mechanism; no second task/request ledger.
    const raw = `${JSON.stringify(data)}\n`
    demand(Buffer.byteLength(raw) <= 262144, 'lifecycle_state_too_large')
    try { await readFile(this.file) } catch (e) { if (e.code !== 'ENOENT') throw e }
    await this.checkpoint('before_write')
    const temporary = path.join(this.directory, `.lifecycle-${randomUUID()}.tmp`)
    const h = await this.io.open(temporary, 'wx')
    try {
      try { await h.writeFile(raw); await h.sync() } finally { await h.close() }
      await this.checkpoint('file_synced'); await this.io.rename(temporary, this.file)
    } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error }
    await this.checkpoint('published')
  }
  async handoffStatus(requestId) {
    return handoffObservation((await this.load()).handoff, requestId)
  }
  async recordHandoff(value) {
    // Internal journal operation, called only by its existing lease owner.
    // No CLI/stdin mutation route is exposed until caller identity is resolved.
    const checked = handoffPayload(value)
    return this.serialize(async () => {
      const current = await this.load(), requestId = checked.payload.request_id
      demand(checked.payload.native.device_id === this.identity, 'handoff_identity_mismatch')
      if (current.handoff) {
        demand(current.handoff.request_id === requestId, 'handoff_request_pending')
        demand(current.handoff.payload_sha256 === checked.sha256, 'handoff_content_conflict')
        return handoffObservation(current.handoff, requestId)
      }
      const record = { schema: 1, request_id: requestId, payload_sha256: checked.sha256, payload: checked.payload, state: 'recorded_unverified' }
      try { await this.write({ ...current, schema: 2, handoff: record }) }
      catch (cause) { throw Object.assign(new LifecycleError('handoff_persistence_unknown'), { cause }) }
      return handoffObservation(record, requestId)
    })
  }
  markHandoffUnknown(requestId, payloadHash) {
    return this.serialize(async () => {
      const current = await this.load(), record = current.handoff
      demand(record && record.request_id === requestId && record.payload_sha256 === payloadHash, 'handoff_content_conflict')
      if (record.state !== 'outcome_unknown') {
        const next = { ...record, state: 'outcome_unknown' }
        try { await this.write({ ...current, handoff: next }) }
        catch (cause) { throw Object.assign(new LifecycleError('handoff_persistence_unknown'), { cause }) }
        return handoffObservation(next, requestId)
      }
      return handoffObservation(record, requestId)
    })
  }

}

export class NativeDriver {
  constructor(config, { qualify, inheritedEnvironment = process.env, piCatalogEntry = null } = {}) {
    this.config = config
    this.qualify = qualify
    // Environment is fully cleaned by the shared product function, not the plan
    // overlay. Extra environment injection is not exposed to product callers.
    this.env = managedEnvironment(config, inheritedEnvironment)
    this.children = new Map()
    this.previousChildren = new Map() // At most one previous owned generation per component, diagnostics only.
    const programs = programPaths(config)
    this.node = programs.node
    for (const key of Object.keys(this.env)) {
      if (/^MEMOH_PI_CATALOG_(NODE|ENTRY)$/i.test(key)) delete this.env[key]
    }
    if (piCatalogEntry) {
      this.env.MEMOH_PI_CATALOG_NODE = this.node
      this.env.MEMOH_PI_CATALOG_ENTRY = piCatalogEntry
    }
    this.herdr = programs.herdr
    this.connector = programs.connector
    this.nativeConnector = isNativeRuntimeConfig(config) ? new NativeRuntimeConnector({ node: this.node, entry: this.connector,
      enrollmentFile: connectorConfigReference(config), cwd: config.sourceRoot, env: this.env,
      deviceId: config.deviceId, runtimeId: config.runtimeId, version: catalog.nativeRuntime.version }) : null
    this.marker = config.session === 'default' ? path.join(config.herdrConfigRoot, 'herdr.sock') : path.join(config.herdrConfigRoot, 'sessions', config.session, 'herdr.sock')
  }
  async validate(state) {
    requireNativeRuntime(this.config)
    demand(process.platform === 'win32' && process.arch === 'x64' && typeof this.qualify === 'function', 'qualified_windows_driver_required')
    demand(await this.qualify(state) === true, 'component_qualification_failed')
  }
  diagnostics() {
    const project = (component, c) => c ? { component, pid: c.process.pid || null,
      exitObserved: c.exitObserved, exitCode: c.exitCode ?? null, signal: c.signal ?? null,
      processError: c.error, stderrBytes: c.stderrBytes || 0, stderrCode: c.stderrBytes ? 'unclassified_stderr' : null } : null
    const records = [...this.children].map(([component, c]) => ({ ...project(component, c), previousExit: project(component, this.previousChildren.get(component)) }))
    const native = this.nativeConnector?.diagnostics()
    if (native) records.push(native)
    return records
  }
  pingHerdr(timeoutMs = 3000) {
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\${this.marker}` : this.marker
    return new Promise((resolve, reject) => {
      let settled = false, buffer = ''
      const socket = net.createConnection(address)
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        fn(value)
      }
      const timer = setTimeout(() => finish(reject, new LifecycleError('herdr_observation_unknown')), timeoutMs)
      socket.once('connect', () => {
        socket.write('{"id":"endpoint-ping","method":"ping","params":{}}\n')
      })
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8')
        const nl = buffer.indexOf('\n')
        if (nl < 0) return
        try {
          const msg = JSON.parse(buffer.slice(0, nl))
          const r = msg?.result
          if (msg?.id !== 'endpoint-ping' || msg?.error || !r || typeof r.version !== 'string' || (r.type !== undefined && r.type !== 'pong')) {
            finish(reject, new LifecycleError('herdr_observation_unknown')); return
          }
          const compatible = Number.isInteger(r.capabilities?.endpoint_protocol_generation) && r.capabilities.endpoint_protocol_generation >= 1
          finish(resolve, { running: true, version: r.version, protocol: r.protocol, endpoint_compatible: compatible })
        } catch {
          finish(reject, new LifecycleError('herdr_observation_unknown'))
        }
      })
      socket.once('error', error => {
        if (['ENOENT', 'ECONNREFUSED'].includes(error?.code)) finish(resolve, { running: false })
        else finish(reject, new LifecycleError('herdr_observation_unknown'))
      })
      socket.once('end', () => finish(reject, new LifecycleError('herdr_observation_unknown')))
      socket.once('close', () => finish(reject, new LifecycleError('herdr_observation_unknown')))
    })
  }
  async hostStatus() { return this.pingHerdr() }
  async ownedHostStatus() {
    demand(this.alive('herdr'), 'herdr_owner_exited')
    return this.hostStatus()
  }
  async reclaimOrphanHerdr() {
    try {
      const marker = /^(\d+):(\d+)$/.exec((await readFile(this.marker)).trim())
      const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
      const script = `$ErrorActionPreference='Stop'; $p=Get-Process -Id $env:ORPHAN_PID; try {
        $null=$p.Handle; $w=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p.Id)
        $argsPattern='(?:^|\\s)--session\\s+'+[regex]::Escape($env:ORPHAN_SESSION)+'\\s+server(?:\\s|$)'
        if (!$w.CreationDate -or $w.ExecutablePath -ne $env:ORPHAN_IMAGE -or $w.CommandLine -cnotmatch $argsPattern -or [DateTimeOffset]::new($w.CreationDate).ToUnixTimeMilliseconds() -gt [long]$env:ORPHAN_LATEST) {exit 1}
        & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $p.Id /T /F; exit $LASTEXITCODE
      } finally {$p.Dispose()}`
      await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true,
        env: { ...process.env, ORPHAN_PID: marker[1], ORPHAN_LATEST: String(BigInt(marker[2]) / 1000000n + 5000n), ORPHAN_IMAGE: this.herdr, ORPHAN_SESSION: this.config.session } })
    } catch { throw new LifecycleError('existing_herdr_requires_handoff') }
  }
  // An error can mean a failed kill, not a failed spawn. Until exit is observed
  // an allocated child still owns its slot and must remain eligible for cleanup.
  alive(component) { if (component === 'connector' && this.nativeConnector) return this.nativeConnector.alive(); const c = this.children.get(component); return Boolean(c && !c.exited) }
  confirmedExit(component) {
    if (component === 'connector' && this.nativeConnector) return this.nativeConnector.confirmedExit()
    const c = this.children.get(component)
    return Boolean(c && c.exitObserved === true && c.exited && !c.error)
  }
  async start(component) {
    requireNativeRuntime(this.config)
    demand(!this.alive(component), 'component_already_owned')
    if (component === 'connector' && this.nativeConnector) {
      try { await this.nativeConnector.start(); return } catch (error) { throw connectorFailure(error) }
    }
    demand(component === 'herdr', 'component_unsupported')
    demand(!(await this.hostStatus()).running, 'existing_herdr_requires_handoff')
    const file = this.herdr
    const args = ['--session', this.config.session, 'server']
    const processHandle = spawn(file, args, { env: this.env, cwd: this.config.sourceRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    const c = { process: processHandle, startedAt: Date.now(), exited: false, exitObserved: false, error: false, exitCode: null, signal: null, stderrBytes: 0 }
    c.done = new Promise(resolve => {
      processHandle.once('exit', (exitCode, signal) => { c.exitObserved = true; c.exited = true; c.exitCode = exitCode; c.signal = signal; resolve() })
      processHandle.on('error', () => {
        c.error = true
        // Failed spawn has no PID and no later exit event. A post-spawn error
        // must not resolve done or discard the still-owned process handle.
        if (processHandle.pid === undefined) { c.exited = true; resolve() }
      })
    })
    processHandle.stdout.resume()
    // Drain without retaining arbitrary child text (which can contain keys or
    // task content). Persist only byte count and actual exit metadata via host.
    processHandle.stderr.on('data', chunk => { c.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, c.stderrBytes + chunk.length) })
    this.previousChildren.set(component, this.children.get(component)); this.children.set(component, c)
  }
  connectorStatus() { return this.nativeConnector?.status() ?? null }
  async waitReady(component, checkpoint, onRecovery) {
    let misses = 0
    for (;;) {
      await checkpoint?.()
      demand(this.alive(component), `${component}_startup_exited`)
      const owned = component === 'connector' && this.nativeConnector ? this.nativeConnector.record : this.children.get(component)
      demand(!owned?.error, `${component}_process_error`)
      if (component === 'herdr') {
        if (await healthyHerdr(this,this.hostStatus)) return
        if (++misses === 3) {
          await onRecovery?.(); await this.stop(component, true); await sleep(5000)
          await checkpoint?.(); await this.start(component); misses = 0
        }
      } else {
        const status = await this.connectorStatus()
        if (['connecting','authenticating','online','offline'].includes(status?.state)) return
        demand(!['needs_attention','stopped'].includes(status?.state), 'connector_startup_exited')
      }
      await sleep(100)
    }
  }
  endConnectorTree(record) {
    if (this.nativeConnector.record === record && !record.exited && !record.exitObserved) return defaultKillTree(record.process.pid, 0)
  }
  async recoverConnector() { requireNativeRuntime(this.config); return this.stop('connector', true) }
  async stop(component, rebuilding = false) {
    if (component === 'connector' && this.nativeConnector) {
      try { await this.nativeConnector.stop(rebuilding ? null : 15000); return }
      catch (error) {
        const pid = this.nativeConnector.record?.process?.pid
        if (this.nativeConnector.alive() && pid) {
          await defaultKillTree(pid, rebuilding ? 0 : 10000)
          await this.nativeConnector.waitClosed(rebuilding ? null : undefined)
          return
        }
        throw connectorFailure(error)
      }
    }
    const c = this.children.get(component)
    if (!c) return
    if (this.alive(component)) {
      demand(component === 'herdr', 'component_unsupported')
      if (c.process.pid) await defaultKillTree(c.process.pid, rebuilding ? 0 : 10000)
      if (rebuilding) return c.done
      const timer = new AbortController()
      try {
        await Promise.race([c.done, sleep(10000, undefined, { signal: timer.signal }).then(() => { throw new LifecycleError(`${component}_stop_unknown`) })])
      } finally { timer.abort() }
    }
  }
}

async function healthyHerdr(driver, observe) {
  try {
    const status = await observe.call(driver)
    return status.running && status.version === driver.herdrVersion && status.endpoint_compatible === true
  } catch { return false }
}

export class EndpointLifecycle {
  constructor({ driver, store, acquire, transfer = null, delay = sleep, connectorEnabled = true }) {
    this.driver = driver; this.store = store; this.acquire = acquire
    this.components = connectorEnabled ? ['herdr', 'connector'] : ['herdr']
    this.transfer = transfer
    this.delay = delay
    this.active = null; this.stopping = false; this.release = null
    this.observedConnection = 'unverified'
    this.pingMisses = 0
  }
  snapshot() {
    return { schema: 1, phase: this.state?.phase || 'stopped', attention: this.state?.attention || null, restartsInWindow: this.state?.restarts.length || 0, ready: false,
      cleanupAttention: this.cleanupError ? code(this.cleanupError) : null, journal: this.journalError ? 'unavailable' : this.state ? 'observed' : 'unverified',
      connection: this.observedConnection, connectionReason: this.connectionReason, agent: 'official_restore_semantics_retained', desktop: 'interactive_session_unverified', transfer: this.transfer?.snapshot() || 'lifecycle_interface_pending',
      lifecycle: { foreground: true, singleInstance: Boolean(this.release), componentRecovery: 'fixed_backoff', transferAutomaticRecovery: false, lockedDesktop: 'no_desktop_readiness_claim', loggedOut: 'not_running_no_autostart' } }
  }
  async save() {
    try { await this.store.save(this.state); this.journalError = null }
    catch (error) {
      this.journalError = error
      const failure = new LifecycleError('lifecycle_state_write_failed')
      failure.cause = error
      throw failure
    }
  }
  async cleanupOwned() {
    this.cleanupError = null
    try { await this.transfer?.stop() } catch (error) { this.cleanupError = error }
    for (const component of ['connector', 'herdr']) {
      try { await this.driver.stop(component) }
      catch (error) { this.cleanupError ??= error }
    }
    if (this.cleanupError) throw this.cleanupError
  }
  async start(options = {}) {
    demand(!this.starting && !this.release, 'endpoint_already_owned')
    this.stopping = false
    this.observedConnection = 'unverified'
    this.pingMisses = 0
    this.starting = this.startOwned(options)
    try { return await this.starting } finally { this.starting = null }
  }
  async startOwned({ onQualified, checkpoint, onRecovery } = {}) {
    this.onRecovery = onRecovery
    const check = async () => { await checkpoint?.(); demand(!this.stopping, 'startup_cancelled') }
    this.release = await this.acquire()
    try {
      this.state = await this.store.load()
      demand(!this.stopping, 'startup_cancelled')
      await this.driver.validate(this.state)
      if ((await this.driver.hostStatus()).running) await this.driver.reclaimOrphanHerdr()
      demand(!this.stopping, 'startup_cancelled')
    } catch (error) {
      await this.release(); this.release = null
      throw error
    }
    let target = 'herdr'
    try {
      this.state.phase = 'starting'; this.state.attention = null; await this.save()
      await onQualified?.()
      for (const component of this.components) {
        target = component
        await check(); await this.driver.start(component)
        await this.driver.waitReady(component,check,async () => { this.observedConnection = 'recovering'; await onRecovery?.() })
      }
      demand(!this.stopping, 'startup_cancelled')
      this.transfer?.start()
      this.state.phase = 'running'; await this.save()
      return this.snapshot()
    } catch (error) {
      if (!this.stopping && error.code !== 'startup_cancelled') {
        this.state.phase = 'running'; this.state.attention = code(error)
        this.transfer?.start()
        this.rebuildTarget = target
        return this.snapshot()
      }
      try { await this.cleanupOwned() } catch { /* Preserve startup failure. */ } finally {
        this.state.phase = 'stopped'; this.state.attention = null
        try { await this.save() } catch { /* journalError retains the write failure. */ } finally { await this.release(); this.release = null }
      }
      throw error
    }
  }
  async recover(component) {
    const nextBeat = async () => {
      if (!this.stopping) await new Promise(resolve => { this.resumeRecovery = resolve })
      demand(!this.stopping,'startup_cancelled')
    }
    this.rebuildTarget = component
    this.observedConnection = 'recovering'
    await this.onRecovery?.()
    if (this.stopping) return
    const stopForRebuild = async name => {
      let exitWon = false
      const stop = this.driver.stop(name,true).catch(error => { if (exitWon) this.lateError = error; else throw error })
      const original = name === 'connector' && this.driver.nativeConnector?.record
      let escalated = false
      const departed = new Promise(resolve => { this.observeExit = () => {
        if (original ? original.closed : !this.driver.alive(name)) { exitWon = true; resolve() }
        else if (original && !original.exited && !original.exitObserved && !escalated && this.driver.nativeConnector.record === original) {
          escalated = true
          Promise.resolve(this.driver.endConnectorTree(original)).catch(error => { this.lateError = error })
        }
      } })
      try { await Promise.race([stop,departed]) } finally { this.observeExit = null }
    }
    if (component === 'herdr') {
      await stopForRebuild('connector')
      if (this.driver.alive('herdr')) { await nextBeat(); await stopForRebuild('herdr') }
    } else await this.driver.recoverConnector()
    if (this.stopping) return
    await nextBeat()
    const waiting = this.recoveryWait = new AbortController()
    try { await this.delay(5000, undefined, { signal: waiting.signal }) }
    catch (error) { if (!this.stopping || !waiting.signal.aborted || error.name !== 'AbortError') throw error }
    finally { if (this.recoveryWait === waiting) this.recoveryWait = null }
    if (this.stopping) return
    await nextBeat()
    await this.driver.validate()
    if (this.stopping) return
    for (const name of component === 'herdr' ? this.components : ['connector']) {
      await nextBeat()
      this.pendingStart = this.driver.start(name)
      try { await this.pendingStart } finally { this.pendingStart = null }
      if (this.stopping) return
      const interrupted = new LifecycleError('herdr_owner_exited')
      try { await this.driver.waitReady(name, async () => {
        await nextBeat()
        demand(!this.stopping, 'startup_cancelled')
        if (name === 'connector' && !this.driver.alive('herdr')) { this.rebuildTarget = 'herdr'; throw interrupted }
      }) } catch (error) { if (error === interrupted) return; throw error }
      if (this.stopping) return
    }
    if (this.rebuildTarget !== component || !this.driver.alive('herdr')) { this.rebuildTarget = 'herdr'; return }
    this.rebuildTarget = null
    this.state.attention = null
    this.pingMisses = 0
    const current = await this.driver.connectorStatus()
    this.observedConnection = current?.state === 'online' ? 'online_snapshot' : current?.state || 'unverified'
  }
  async advanceRecovery(component) {
    this.observeExit?.()
    this.resumeRecovery?.(); this.resumeRecovery = null
    if (!this.rebuildError) this.rebuilding ??= this.recover(component).catch(error => { this.rebuildError = error }).finally(() => { this.rebuilding = null })
    await new Promise(resolve => setImmediate(resolve))
    if (this.rebuildError) { const error = this.rebuildError; this.rebuildError = null; throw error }
  }
  async tick() {
    if (this.active) return this.active
    this.active = (async () => {
      if (this.stopping || this.state?.phase !== 'running') return this.snapshot()
      if (this.transfer && !this.transfer.active) void this.transfer.tick().catch(error => { this.lateError ??= error })
      if (this.lateError) { const error = this.lateError; this.lateError = null; throw error }
      if (this.rebuildTarget) {
        if (this.rebuildTarget === 'connector') {
          if (!this.driver.alive('herdr')) this.rebuildTarget = 'herdr'
          else await this.driver.ownedHostStatus()
        }
        if (this.rebuildTarget) await this.advanceRecovery(this.rebuildTarget)
      } else {
      const previousConnection = this.observedConnection
      const s = await this.driver.connectorStatus()
      this.connectionReason = s?.lastError || null
      this.observedConnection = s?.state === 'online' ? 'online_snapshot' : s?.state || 'unverified'
      if (this.observedConnection === 'online_snapshot' && previousConnection !== 'online_snapshot') this.transfer?.hint('network')
      if (!this.driver.alive('herdr')) { this.pingMisses = 0; await this.advanceRecovery('herdr') }
      else if (this.components.includes('connector') && (!this.driver.alive('connector') || ['needs_attention', 'stopped'].includes(s?.state))) await this.advanceRecovery('connector')
      else {
        if (await healthyHerdr(this.driver,this.driver.ownedHostStatus)) this.pingMisses = 0
        else if (!this.stopping && (!this.driver.alive('herdr') || this.driver.confirmedExit?.('herdr') || ++this.pingMisses >= 3)) {
          this.pingMisses = 0
          await this.advanceRecovery('herdr')
        }
      }
      }
      return this.snapshot()
    })()
    try { return await this.active } finally { this.active = null }
  }
  async stop() {
    this.stopping = true
    this.recoveryWait?.abort()
    this.resumeRecovery?.(); this.resumeRecovery = null
    this.transfer?.requestStop()
    if (this.closing) return this.closing
    this.closing = this.stopOwned()
    try { return await this.closing } finally { this.closing = null }
  }
  transferHint(kind) {
    if (!this.stopping && this.release && this.state?.phase === 'running') this.transfer?.hint(kind)
  }
  async stopOwned() {
    let firstError
    if (this.starting) await this.starting.catch(() => {})
    if (this.active) {
      try { await this.active } catch (error) { firstError = error }
    }
    if (this.pendingStart) try { await this.pendingStart } catch (error) { firstError ??= error }
    if (!this.release) { if (firstError) throw firstError; return this.snapshot() }
    if (this.state) {
      this.state.phase = 'stopping'
      try { await this.save() } catch (error) { firstError ??= error }
    }
    try { await this.cleanupOwned() } catch (error) { firstError ??= error }
    this.observedConnection = 'stopped'
    if (this.state) {
      this.state.phase = 'stopped'
      this.state.attention = null
      try { await this.save() } catch (error) { firstError ??= error }
    }
    try { await this.release(); this.release = null } catch (error) { firstError ??= error }
    if (firstError) throw firstError
    return this.snapshot()
  }

}

// Lease keys use the path's real name; a missing tail stays under its closest existing parent.
export async function leaseKey(kind, file) {
  for (let current = path.resolve(file), rest = []; ; current = path.dirname(current)) {
    try { return `${kind}:${path.join(await fs.realpath(current), ...rest)}` }
    catch (error) { if (error.code !== 'ENOENT' || current === path.dirname(current)) throw error; rest.unshift(path.basename(current)) }
  }
}

export async function leaseKeys(config) {
  return [`device:${config.deviceId}`, `${await leaseKey('herdr', config.herdrConfigRoot)}:${config.session}`, await leaseKey('connector', isNativeRuntimeConfig(config) ? connectorConfigReference(config) : config.agenvoConfigDir),
    ...(config.transferStateDir || [2, 3].includes(config.schema) && config.transfer ? [await leaseKey('transfer', [2, 3].includes(config.schema) ? transferLocations(config).state : config.transferStateDir)] : [])]
}
