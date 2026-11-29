import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { validateDirectory, programPaths, managedEnvironment, connectorConfigReference, transferLocations } from './endpoint.mjs'
import { NativeDriver } from './lifecycle.mjs'
import { boundedRead } from './session-diagnostics.mjs'

const hash = s => createHash('sha256').update(s).digest('hex')
const demand = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }) }
export const recoveryConfigurationHash = (configRaw, runtimeRaw) => hash(JSON.stringify([configRaw,runtimeRaw]))

// Read-only equality gate before a transaction publishes a new inode. No ACL
// copying/repair or inherited-ACE exception: unsupported replacement stays inert.
export async function verifyReplacementSecurity(before, replacement) {
  demand(process.platform === 'win32' && process.arch === 'x64', 'producer_upgrade_windows_required')
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'))
  try {
    const result = await promisify(execFile)(powershell,['-NoLogo','-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./host-recovery.ps1',import.meta.url)),
      '-ReplacementFile',replacement,'-ReplacedFile',before],{env,windowsHide:true,shell:false,timeout:15000,maxBuffer:16384,encoding:'utf8'})
    demand(JSON.parse(result.stdout).replacementSecurityUnchanged === true, 'producer_upgrade_security_changed')
  } catch { demand(false, 'producer_upgrade_security_unverified') }
}

// Fingerprint only the existing attempt directory. No second task ledger and no
// claim that these receipts prove completed work. Unknown files block.
async function scanAttempts(config, archivedAt) {
  const root = path.join(config.sourceRoot, '.memoh-computer', 'attempts')
  const files = [], archived = []
  async function walk(directory, prefix = '', historical = false) {
    await validateDirectory(directory, { workspace: true })
    for (const entry of (await fs.readdir(directory, {withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
      demand(!entry.isSymbolicLink(), 'host_recovery_attempt_unsafe')
      const name = prefix + entry.name, file = path.join(directory,entry.name)
      let wasPresent = historical
      if (!prefix && archivedAt !== undefined) {
        const metadata = await fs.lstat(file, {bigint:true})
        demand(!metadata.isSymbolicLink() && metadata.birthtimeNs > 0n, 'host_recovery_attempt_unsafe')
        wasPresent = metadata.birthtimeNs <= archivedAt
      }
      if (entry.isDirectory()) await walk(file,name+'/',wasPresent)
      else {
        const text = await boundedRead(file, Infinity, { workspace: true }), raw = await fs.readFile(file)
        demand(raw.toString('utf8') === text, 'host_recovery_attempt_changed')
        const record = [name,hash(raw)]
        files.push(record)
        if (wasPresent) archived.push(record)
      }
    }
  }
  try { await fs.lstat(root) } catch (error) {
    if (error.code === 'ENOENT') return {all:hash('absent'),prefix:hash('absent')}
    throw error
  }
  await walk(root)
  return {all:hash(JSON.stringify(files)),prefix:hash(JSON.stringify(archived))}
}

export async function attemptEvidence(config) {
  return (await scanAttempts(config)).all
}

export async function archivedAttemptPrefixMatches(config, expected, archivedAt) {
  demand(typeof archivedAt === 'bigint' && archivedAt > 0n, 'host_recovery_attempt_unsafe')
  // Timestamps only identify whole attempt candidates. The original digest
  // still authenticates every historical filename and its bytes.
  const {all,prefix} = await scanAttempts(config, archivedAt)
  return all === expected || prefix === expected || expected === hash('absent') && prefix === hash('[]')
}

// Classify only observed generations. A shared binary/session label is not
// ownership. A broken/reused parent chain never establishes unrelated work.
export function classifyRecoveryProcesses(records, {oldPid, currentSession, runStart, recoveryPid}) {
  const byId = new Map(records.map(p=>[p.id,p])), excluded = []
  const refuse = (reason,p) => ({absent:false,reason,excluded,blocked:p ? {pid:p.id,role:p.role,sessionMatches:p.windowsSession === currentSession} : undefined})
  if(byId.has(oldPid)) return refuse('original_host_pid_present',byId.get(oldPid))
  const callers = new Set(), callerSeen = new Set()
  let caller=byId.get(recoveryPid)
  for(let n=0;caller && n<64;n++) {
    const parent=byId.get(caller.parent)
    if(!parent || callerSeen.has(parent.id) || parent.id === oldPid || !Number.isSafeInteger(parent.created) || !Number.isSafeInteger(caller.created) || parent.created > caller.created) break
    callerSeen.add(parent.id); callers.add(parent.id); caller=parent
  }
  function externalChain(process) {
    // A real link FROM the recovery invoker also proves an older caller's
    // generation when that caller's own parent has since exited. This is not
    // permission to exclude an arbitrary older PID or an original reference.
    if(process.created < runStart && callers.has(process.id)) return true
    const seen = new Set([process.id]); let child = process
    for(let n=0;n<64;n++) {
      const parent=byId.get(child.parent)
      if(!parent || seen.has(parent.id) || parent.id === oldPid || !Number.isSafeInteger(parent.created) || !Number.isSafeInteger(child.created) || parent.created > child.created) return false
      seen.add(parent.id)
      // Existing host code publishes its first starting event before it can
      // spawn any component. A live, older ancestor cannot be its new child.
      // At least one actual parent link is required, even for an older leaf.
      if(parent.created < runStart) return true
      child=parent
    }
    return false
  }
  function observedOriginalAncestry(process) {
    const seen=new Set(); let child=process
    for(let n=0;n<64;n++) {
      if(child.parent === oldPid) return true
      const parent=byId.get(child.parent)
      if(!parent || seen.has(parent.id) || !Number.isSafeInteger(parent.created) || !Number.isSafeInteger(child.created) || parent.created > child.created) return false
      seen.add(parent.id)
      if(parent.originalReference || parent.scope === 'same') return true
      child=parent
    }
    return false
  }
  for(const p of records) {
    if(p.role === 'other') continue
    if(p.role === 'unknown' || p.windowsSession !== currentSession) return refuse('process_identity_unknown',p)
    if(p.originalReference || p.scope === 'same') return refuse('original_process_reference',p)
    if(observedOriginalAncestry(p)) return refuse('original_process_reference',p)
    // A pre-run, concrete JS entry outside the configured component/project
    // roots is not a managed host component. Its business association may be
    // unknown; that is not permission to stop it or replay/complete any task.
    if(p.role === 'node' && p.scope === 'external_entry' && Number.isSafeInteger(p.created) && Number.isSafeInteger(runStart) && runStart > 0 && p.created > 0 && p.created < runStart) {
      excluded.push({pid:p.id,role:p.role,reason:'preexisting_generic_entry_not_managed_component',businessRelationship:'not_inferred'})
      continue
    }
    if(!Number.isSafeInteger(runStart) || runStart <= 0 || !externalChain(p)) return refuse('process_ancestry_unknown_or_related',p)
    if(p.role === 'herdr' && p.scope !== 'different_session' || p.role === 'pi' && !['different_task_root','interactive'].includes(p.scope) || p.role === 'node' && !['other_program','external_entry'].includes(p.scope) || p.role === 'connector' && p.scope !== 'different_enrollment') return refuse('process_scope_unknown',p)
    excluded.push({pid:p.id,role:p.role,reason:'verified_external_ancestry_and_scope'})
  }
  return {absent:true,excluded}
}

export async function recoveryRunStart(logDirectory, status) {
  const eligible = row => row.schema === 1 && row.runId === status.runId && Number.isSafeInteger(row.at) && row.at <= status.updatedAt
  for (const [file, single] of [[`${status.runId}.jsonl`, true], ['preflight.jsonl', false]]) {
    try {
      const source = path.join(logDirectory, file)
      await validateDirectory(logDirectory)
      const stat = await fs.lstat(source)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null
      const handle = await fs.open(source)
      try {
        for await (const line of handle.readLines()) {
          const row = JSON.parse(line)
          if (eligible(row) && (!single || row.phase === 'starting')) return row.at
          if (single) return null
        }
      } finally { await handle.close() }
    } catch (error) { if (error.code !== 'ENOENT') return null }
  }
  return null
}

export async function nativeRecoveryEvidence({config,status,files,producerRoots}) {
  demand(process.platform === 'win32' && process.arch === 'x64','host_recovery_windows_required')
  const driver = new NativeDriver(config)
  const markerRead = async () => {
    try { return await boundedRead(driver.marker,80) } catch(error) { if(error.code === 'ENOENT') return null; throw error }
  }
  const marker = await markerRead()
  demand(marker === null || /^\d+:\d+$/.test(marker),'host_recovery_herdr_marker_unknown')
  const p = programPaths(config), powershell = path.join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  // Reuse the official Runtime's Windows PowerShell environment rule: a
  // PowerShell 7 parent must not redirect PS5 built-in module resolution.
  const env = Object.fromEntries(Object.entries(managedEnvironment(config)).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'))
  const producerArguments = producerRoots ? ['-ProducerPath',path.join(producerRoots[0],'transferqueue.exe'),'-NextProducerPath',path.join(producerRoots[1],'transferqueue.exe'),
    '-TransferStateRoot',transferLocations(config).state,'-TransferConfigRoot',transferLocations(config).config] : []
  const extraArguments = files.additional?.length ? ['-AdditionalEvidenceJson',JSON.stringify(files.additional)] : []
  let evidence
  try {
    const result = await promisify(execFile)(powershell,['-NoLogo','-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./host-recovery.ps1',import.meta.url)),
      '-LifecycleFile',files.state,'-ConfigurationFile',files.config,'-RuntimeFile',files.runtime,'-StatusFile',files.status,
      '-OldProcessId',String(status.pid),'-RecoveryProcessId',String(process.pid),'-NodePath',p.node,'-HerdrPath',p.herdr,
      '-PiEntry',p.pi,'-EnrollmentFile',connectorConfigReference(config),'-HostRoot',files.root,'-SourceRoot',config.sourceRoot,'-HerdrSession',config.session,'-RuntimeEntry',p.connector,'-HerdrSessionRoot',path.join(config.herdrConfigRoot,'sessions',config.session),...producerArguments,...extraArguments],
    {cwd:config.sourceRoot,env,windowsHide:true,shell:false,timeout:15000,maxBuffer:262144,encoding:'utf8'})
    evidence = JSON.parse(result.stdout)
  } catch(error) {
    let stage = 'not_observed'
    try { const value = JSON.parse(error.stderr); if (['file_owner','process_inventory','process_absence'].includes(value.stage)) stage = value.stage } catch {}
    throw Object.assign(new Error('host_recovery_process_evidence_unavailable'),{code:'host_recovery_process_evidence_unavailable',evidenceStage:stage})
  }
  const runStart = await recoveryRunStart(path.join(files.root,'logs/endpoint-host'),status)
  const classified=classifyRecoveryProcesses(evidence.processes || [],{oldPid:status.pid,currentSession:evidence.currentSession,runStart,recoveryPid:process.pid})
  if(evidence.ownerVerified !== true || evidence.oldHostAbsent !== true || !classified.absent) {
    const failure=Object.assign(new Error('host_recovery_process_evidence_unavailable'),{code:'host_recovery_process_evidence_unavailable',evidenceStage:'process_absence'})
    failure.processReason=classified.reason; failure.blockingProcess=classified.blocked; throw failure
  }
  // A residual marker is not an active Windows pipe, but a still-present PID
  // (including reuse) or changed marker is not evidence of an absent owner.
  if(marker !== null) {
    const markerPid = Number(marker.split(':')[0])
    demand(Number.isSafeInteger(markerPid) && markerPid > 0 && !evidence.processes.some(p=>p.id === markerPid),'host_recovery_herdr_marker_owner_present')
  }
  demand((await driver.hostStatus()).running === false,'host_recovery_herdr_present')
  demand(await markerRead() === marker,'host_recovery_herdr_marker_changed')
  if (producerRoots) demand(evidence.producerAbsent === true, 'host_recovery_producer_present_or_unknown')
  return {ownerVerified:true,oldHostAbsent:true,referencedProcessesAbsent:true,herdrAbsent:true,...(producerRoots ? {producerAbsent:true} : {}),excludedProcesses:classified.excluded}
}
