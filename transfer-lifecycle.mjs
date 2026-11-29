import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { transferLocations, transferEnvironment } from './endpoint.mjs'
import { validateTransferRegistration } from './installed.mjs'
import { TransferContractError, parseLifecycleSummary, parseAdvanceDecision, deadlineMilliseconds } from './transfer-contract.mjs'

export class TransferError extends Error {
  constructor(code) { super(code); this.code = code }
}

export function transferCommand(config, action) {
  if (!['lifecycle-summary', 'advance-results'].includes(action)) throw new TransferError('transfer_action_rejected')
  return { file: path.join(transferLocations(config).root, 'transferqueue.exe'), args: ['-action', action] }
}

// Activated only through the explicit runtime request and verified inventory.
// This finite command adapter never creates a queue or replays an Agent task.
export class NativeTransferDriver {
  constructor(config, { inheritedEnvironment = process.env } = {}) {
    this.config = structuredClone(config)
    this.env = transferEnvironment(this.config, inheritedEnvironment)
  }
  async invoke(action, mayInvoke = () => true) {
    const command = transferCommand(this.config, action)
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new TransferError('runtime_windows_x64_required')
    try { await validateTransferRegistration(this.config) }
    catch (error) {
      const reason = ['EACCES', 'EPERM'].includes(error.code) ? 'permission' : error.code === 'transfer_credential_missing' ? 'authentication' : 'configuration'
      throw new TransferError(`transfer_${reason}`)
    }
    // This cancellation is emitted only before execFile: no child was spawned.
    if (!mayInvoke()) throw new TransferError('transfer_stopping')
    const options = { env: this.env, cwd: this.config.sourceRoot, encoding: 'utf8',
      timeout: 125000, windowsHide: true, shell: false }
    try {
      const result = await promisify(execFile)(command.file, command.args, options)
      return { status: 0, stdout: result.stdout }
    } catch (error) {
      // A real nonzero exit can still carry a typed producer decision. Timeouts,
      // signals, output overflow and spawn failures are unknown, never retryable
      // by inference from stderr. execFile settles after the owned child closes.
      if (!error.killed && !error.signal && Number.isInteger(error.code)) return { status: error.code, stdout: error.stdout }
      throw new TransferError('transfer_command_outcome_unknown')
    }
  }
}

// One in-memory projection of producer state, no transfer IDs, durable work or
// independent timer. Only EndpointLifecycle.tick drives this controller. The
// producer journals own all durable work.
export class TransferLifecycle {
  constructor({ driver, clock = Date.now }) {
    this.driver = driver; this.clock = clock
    this.stopping = true; this.state = 'stopped'; this.nextCheck = null
    this.active = null; this.attention = null
    this.decision = null; this.pendingHint = false
  }
  start() {
    if (this.active) throw new TransferError('transfer_action_active')
    this.stopping = false; this.state = 'unverified'; this.attention = null
    this.decision = null; this.nextCheck = 0
    this.pendingHint = true
  }
  hint(kind) {
    if (!['completion', 'network', 'owner'].includes(kind)) throw new TransferError('transfer_hint_rejected')
    if (!this.stopping) this.pendingHint = true
  }
  snapshot() {
    return { state: this.state, attention: this.attention,
      decision: this.decision, nextCheckAt: this.nextCheck === null ? null : new Date(this.nextCheck).toISOString(),
      active: Boolean(this.active), businessCompletion: 'not_inferred', evidence: this.driver instanceof NativeTransferDriver ? 'native_cli_decisions' : 'consumer_unit_boundary' }
  }
  fail(reason) {
    this.attention = reason; this.state = 'needs_attention'; this.nextCheck = this.clock()
  }
  accept(decision, status) {
    this.decision = decision
    const now = this.clock()
    // Includes the reported PR56 corruption trap: due + exit 1 must NOT be
    // transformed into a new immediate advance on every endpoint tick.
    if (![0, 1].includes(status) || (status !== 0 && ['due', 'idle'].includes(decision.state))) {
      this.fail('transfer_command_outcome_unknown'); return
    }
    this.attention = null
    if (['unknown', 'blocked'].includes(decision.state)) {
      this.fail(`transfer_${decision.error_class === 'none' ? 'unknown' : decision.error_class}`)
      if (decision.state === 'blocked') this.state = 'blocked'
      return
    }
    this.state = decision.state
    if (decision.state === 'waiting') this.nextCheck = deadlineMilliseconds(decision.next_due_at)
    else this.nextCheck = now + (decision.state === 'idle' ? 30000 : 1000)
  }
  async read(action) {
    const observedAt = this.clock()
    const result = await this.driver.invoke(action, () => !this.stopping)
    if (!result || result.signal || result.error || result.timedOut || !Number.isInteger(result.status)) throw new TransferError('transfer_command_outcome_unknown')
    const parse = action === 'lifecycle-summary' ? parseLifecycleSummary : parseAdvanceDecision
    this.accept(parse(result.stdout, observedAt), result.status)
    return this.decision
  }
  async tick() {
    if (this.active) return this.active
    this.active = this.tickOnce()
    try { return await this.active } finally { this.active = null }
  }
  async tickOnce() {
    if (this.stopping || ((!this.pendingHint || this.state === 'waiting') && this.clock() < this.nextCheck)) return this.snapshot()
    // Coalesce hints already received. Hints arriving during a finite invocation
    // stay pending for the next endpoint tick, never start a parallel command.
    this.pendingHint = false
    try {
      await this.read('lifecycle-summary')
      if (!this.stopping && this.state === 'due') await this.read('advance-results')
    } catch (error) {
      if (!(error instanceof TransferError || error instanceof TransferContractError)) throw error
      if (!(this.stopping && error.code === 'transfer_stopping')) this.fail(error.code)
    }
    return this.snapshot()
  }
  requestStop() { this.stopping = true; this.pendingHint = false }
  async stop() {
    this.requestStop()
    if (this.active) await this.active
    this.state = 'stopped'; this.nextCheck = null
  }
}
