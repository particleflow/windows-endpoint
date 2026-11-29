import { setTimeout as sleep } from 'node:timers/promises'
// Connect the existing transaction journal to the portable foreground program.
// Official Agent installations stay external.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { validateConfig, validateDirectory, isNativeRuntimeConfig, isWindowsUNCWorkspacePath, requireNativeRuntime, samePath } from './endpoint.mjs'
import { DeploymentTransactions, DeploymentError, deploymentLayout, hostReferenceLayout, readDeploymentState } from './deployment.mjs'
import { boundedRead } from './session-diagnostics.mjs'
import { captureSessionContinuation, verifySessionContinuation, sessionCheckpoint } from './session-continuation.mjs'
import { validateRuntimeRequest } from './runtime.mjs'
import { verifyCandidate, verifyRecordedCandidate, stageCandidate, programProfileHash } from './candidate.mjs'
import { attemptEvidence, nativeRecoveryEvidence } from './host-recovery.mjs'
import { inspectInstalled } from './installed.mjs'
import { nativePiCatalogHostOptions, prepareNativePiCatalogReference } from './pi-native-catalog-profile.mjs'
import { nativeCatalogPendingName, publishNativeCatalogReference } from './pi-native-catalog-transaction.mjs'

const demand = (ok, code) => { if (!ok) throw new DeploymentError(code) }
const sha256 = value => createHash('sha256').update(value).digest('hex')
const hashValue = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Explicit stopped transaction: install only a nonsecret native resource
// reference in the ALREADY selected profile. Never repair/start/replace a Pi.
export async function prepareNativePiCatalog({root,requestId,providerId,intervalMs=60000}, {checkpoint=async()=>{},...options}={}) {
  demand(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId||'') &&
    /^[A-Za-z0-9_.-]{1,100}$/.test(providerId||'') && Number.isSafeInteger(intervalMs) && intervalMs>0 && intervalMs<=2147483647,'deployment_pi_catalog_arguments_invalid')
  const manager=await programDeployment(root,options)
  manager.preparingNativeCatalog=true
  return manager.locked(async()=>{
    await manager.unchanged()
    demand(!await exists(path.join(manager.lifecycleDirectory,'profile-switch-pending.json')),'deployment_profile_switch_recovery_required')
    const state=await manager.read()
    demand(state.pending===null&&state.current!==null,'deployment_recovery_required')
    const verified=await manager.verifyOwned(state,state.current)
    const reason=await manager.work()
    if(reason)return {state:'deferred',reason,businessReplayed:false}
    const packageRoot=path.join(manager.layout.packages,state.current)
    const settingsFile=path.join(manager.config.piConfigDir,'settings.json'),modelsFile=path.join(manager.config.piConfigDir,'models.json')
    const settingsOriginal=await optional(settingsFile),modelsRaw=await optional(modelsFile)
    demand(modelsRaw!==null,'catalog_existing_provider_required')
    const plan=await prepareNativePiCatalogReference({profileDir:manager.config.piConfigDir,packageRoot,manifest:verified.manifest,
      settingsRaw:settingsOriginal??'{}',modelsRaw,providerId,intervalMs})
    const selectionRaw=await boundedRead(manager.file,262144),lifecycleRaw=await optional(manager.lifecycleStore.file,262144)
    const record={requestId,selected:state.current,profileDir:manager.config.piConfigDir,providerId,intervalMs,
      settingsSha256:settingsOriginal===null?null:sha256(settingsOriginal),modelsSha256:sha256(modelsRaw),
      configurationSha256:sha256(manager.configRaw),lifecycleSha256:lifecycleRaw===null?null:sha256(lifecycleRaw),selectionSha256:sha256(selectionRaw)}
    const assertUnchanged=async()=>{
      await manager.unchanged();await manager.workBaseline?.();await manager.retained?.reobserve()
      demand(!await exists(path.join(manager.lifecycleDirectory,'profile-switch-pending.json')),'deployment_profile_switch_recovery_required')
      demand(await boundedRead(manager.file,262144)===selectionRaw&&await optional(manager.lifecycleStore.file,262144)===lifecycleRaw&&
        await optional(settingsFile)===settingsOriginal&&await boundedRead(modelsFile)===modelsRaw,'catalog_native_preparation_changed')
      await manager.verifyOwned(state,state.current)
    }
    const result=await publishNativeCatalogReference({lifecycleDirectory:manager.lifecycleDirectory,plan,record,assertUnchanged,checkpoint})
    return {state:result,providerId,profile:manager.config.piConfigDir,activation:'future_pi_invocations_only',processStarted:false,businessReplayed:false}
  })
}

// Preparing is not a permit to switch profile or start work. The owner must
// complete the later offline transition with the original evidence intact.
export async function prepareProfileSwitch({ root, requestId, profile, configurationSha256, lifecycleSha256, continuationSha256, attemptsSha256 }, { checkpoint = async () => {} } = {}) {
  demand(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId || '') &&
    [configurationSha256, lifecycleSha256, continuationSha256, attemptsSha256].every(hashValue), 'deployment_profile_switch_arguments_invalid')
  const manager = await programDeployment(root)
  demand(isNativeRuntimeConfig(manager.config), 'deployment_profile_switch_native_required')
  const next = validateConfig({ ...manager.config, piConfigDir: profile })
  demand(next.piConfigDir !== manager.config.piConfigDir && hostReferenceLayout(root, next).compatible, 'deployment_profile_switch_target_invalid')
  await validateDirectory(profile)
  return manager.locked(async () => {
    await manager.unchanged()
    const selection = await manager.read()
    demand(selection.pending === null && selection.current !== null, 'deployment_profile_switch_reader_unqualified')
    await manager.owned(selection, selection.current)
    // The selected normal launcher must already contain these exact guards;
    // a previous release would otherwise ignore the preparation marker.
    for (const name of ['endpoint.mjs', 'program-deployment.mjs', 'host.mjs']) {
      const current = await boundedRead(fileURLToPath(new URL(`./${name}`, import.meta.url)), 262144)
      const selected = await boundedRead(path.join(manager.layout.packages, selection.current, name), 262144)
      demand(current === selected, 'deployment_profile_switch_reader_unqualified')
    }
    const stateRaw = await boundedRead(manager.lifecycleStore.file, 262144)
    const state = await manager.lifecycleStore.load()
    demand(!state.handoff, 'deployment_profile_switch_checkpoint_required')
    const continuation = await sessionCheckpoint(manager.config, state)
    const attempts = await attemptEvidence(manager.config)
    demand(sha256(manager.configRaw) === configurationSha256 && sha256(stateRaw) === lifecycleSha256 &&
      sha256(JSON.stringify(continuation)) === continuationSha256 && attempts === attemptsSha256, 'deployment_profile_switch_evidence_changed')
    const record = { schema: 1, state: 'prepared', requestId, configurationSha256, lifecycleSha256, continuationSha256, attemptsSha256, profile,
      authority: 'preparation_only', started: false, businessReplayed: false }
    const file = path.join(manager.lifecycleDirectory, 'profile-switch-pending.json')
    const desired = JSON.stringify(record) + '\n'
    const existing = await optional(file, 16384)
    if (existing !== null) {
      demand(existing === desired, 'deployment_profile_switch_pending_conflict')
      return { state: 'already_prepared', requestId, businessReplayed: false }
    }
    await checkpoint('before_prepare')
    await manager.unchanged()
    demand(await boundedRead(manager.lifecycleStore.file, 262144) === stateRaw && await attemptEvidence(manager.config) === attempts, 'deployment_profile_switch_evidence_changed')
    const h = await fs.open(file, 'wx')
    try { await h.writeFile(desired); await h.sync() } finally { await h.close() }
    await checkpoint('prepared')
    await manager.unchanged()
    demand(await boundedRead(manager.lifecycleStore.file, 262144) === stateRaw && await attemptEvidence(manager.config) === attempts, 'deployment_profile_switch_evidence_changed')
    return { state: 'prepared', requestId, businessReplayed: false }
  })
}

// Retain the old complete files before any later change. This archive is not
// authority for activation or evidence that NAS admission is paused.
export async function archiveProfileSwitch({ root, requestId }, { checkpoint = async () => {} } = {}) {
  demand(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId || ''), 'deployment_profile_switch_arguments_invalid')
  const manager = await programDeployment(root)
  demand(isNativeRuntimeConfig(manager.config), 'deployment_profile_switch_native_required')
  return manager.locked(async () => {
    await manager.unchanged()
    const markerFile = path.join(manager.lifecycleDirectory, 'profile-switch-pending.json')
    const markerRaw = await boundedRead(markerFile)
    let marker
    try { marker = JSON.parse(markerRaw) } catch { throw new DeploymentError('deployment_profile_switch_journal_invalid') }
    const fields = ['schema','state','requestId','configurationSha256','lifecycleSha256','continuationSha256','attemptsSha256','profile','authority','started','businessReplayed']
    demand(marker && Object.keys(marker).sort().join(',') === fields.sort().join(',') && marker.schema === 1 && marker.state === 'prepared' &&
      marker.requestId === requestId && marker.authority === 'preparation_only' && marker.started === false && marker.businessReplayed === false &&
      [marker.configurationSha256,marker.lifecycleSha256,marker.continuationSha256,marker.attemptsSha256].every(hashValue), 'deployment_profile_switch_journal_invalid')
    const stateRaw = await boundedRead(manager.lifecycleStore.file, 262144), state = await manager.lifecycleStore.load()
    demand(!state.handoff, 'deployment_profile_switch_checkpoint_required')
    const continuation = await sessionCheckpoint(manager.config, state)
    demand(sha256(manager.configRaw) === marker.configurationSha256 && sha256(stateRaw) === marker.lifecycleSha256 &&
      sha256(JSON.stringify(continuation)) === marker.continuationSha256 &&
      await attemptEvidence(manager.config) === marker.attemptsSha256, 'deployment_profile_switch_evidence_changed')
    const archive = path.join(manager.lifecycleDirectory, 'profile-switch-history')
    await directory(archive)
    const check = async () => {
      await manager.unchanged()
      demand(await boundedRead(markerFile) === markerRaw && await boundedRead(manager.lifecycleStore.file, 262144) === stateRaw &&
        await attemptEvidence(manager.config) === marker.attemptsSha256, 'deployment_profile_switch_evidence_changed')
    }
    for (const [name, bytes] of [['configuration', manager.configRaw], ['lifecycle', stateRaw]]) {
      const target = path.join(archive, `${requestId}.${name}.json`)
      const temp = path.join(archive, `.${requestId}.${name}.tmp`)
      // A crash after link and before unlink leaves two names for our one
      // verified inode. Remove only that exact owned temporary name.
      const targetStat = await fs.lstat(target).catch(e => { if (e.code === 'ENOENT') return null; throw e })
      const tempStat = await fs.lstat(temp).catch(e => { if (e.code === 'ENOENT') return null; throw e })
      if (targetStat && tempStat) {
        demand(targetStat.isFile() && tempStat.isFile() && !targetStat.isSymbolicLink() && !tempStat.isSymbolicLink() &&
          targetStat.ino !== 0 && targetStat.dev === tempStat.dev && targetStat.ino === tempStat.ino && targetStat.nlink === 2 && tempStat.nlink === 2 &&
          targetStat.size === Buffer.byteLength(bytes), 'deployment_profile_switch_archive_conflict')
        const handle = await fs.open(temp, 'r')
        try { demand(await handle.readFile('utf8') === bytes && (await handle.stat()).ino === tempStat.ino, 'deployment_profile_switch_archive_conflict') }
        finally { await handle.close() }
        await check()
        const again = await fs.lstat(temp)
        demand(again.isFile() && !again.isSymbolicLink() && again.dev === tempStat.dev && again.ino === tempStat.ino && again.nlink === 2, 'deployment_profile_switch_archive_conflict')
        await fs.unlink(temp)
      }
      const existing = await optional(target, 262144)
      if (existing !== null) { demand(existing === bytes, 'deployment_profile_switch_archive_conflict'); continue }
      await check()
      const retained = await optional(temp, 262144)
      if (retained !== null) demand(retained === bytes, 'deployment_profile_switch_archive_conflict')
      else {
        const h = await fs.open(temp, 'wx')
        try { await h.writeFile(bytes); await h.sync() } finally { await h.close() }
      }
      // No overwrite of an existing archive, even if a foreign writer races.
      await fs.link(temp, target)
      await checkpoint(`linked_${name}`)
      await fs.unlink(temp)
      await checkpoint(`archived_${name}`)
      await check()
    }
    await check()
    return { state: 'old_files_archived', requestId, businessReplayed: false, nasEvidence: 'not_checked' }
  })
}

// Local transaction only. An operator still owns the paused NAS gate and its
// target CAS; the pending marker stays in place until that separate handoff.
export async function commitProfileSwitch({ root, requestId, rollback = false }, { inspect = inspectInstalled, observe = nativeRecoveryEvidence, checkpoint = async () => {} } = {}) {
  demand(typeof rollback === 'boolean', 'deployment_profile_switch_arguments_invalid')
  demand(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(requestId || ''), 'deployment_profile_switch_arguments_invalid')
  const manager = await programDeployment(root)
  demand(isNativeRuntimeConfig(manager.config), 'deployment_profile_switch_native_required')
  return manager.locked(async () => {
    const markerFile = path.join(manager.lifecycleDirectory, 'profile-switch-pending.json')
    const markerRaw = await boundedRead(markerFile)
    let marker
    try { marker = JSON.parse(markerRaw) } catch { throw new DeploymentError('deployment_profile_switch_journal_invalid') }
    const fields = ['schema','state','requestId','configurationSha256','lifecycleSha256','continuationSha256','attemptsSha256','profile','authority','started','businessReplayed']
    demand(marker && Object.keys(marker).sort().join(',') === fields.sort().join(',') && marker.schema === 1 && marker.state === 'prepared' && marker.requestId === requestId &&
      marker.authority === 'preparation_only' && marker.started === false && marker.businessReplayed === false &&
      [marker.configurationSha256,marker.lifecycleSha256,marker.continuationSha256,marker.attemptsSha256].every(hashValue), 'deployment_profile_switch_journal_invalid')
    const history = path.join(manager.lifecycleDirectory, 'profile-switch-history')
    const oldConfigRaw = await boundedRead(path.join(history, `${requestId}.configuration.json`), 262144)
    const oldStateRaw = await boundedRead(path.join(history, `${requestId}.lifecycle.json`), 262144)
    demand(sha256(oldConfigRaw) === marker.configurationSha256 && sha256(oldStateRaw) === marker.lifecycleSha256, 'deployment_profile_switch_archive_conflict')
    const oldConfig = validateConfig(JSON.parse(oldConfigRaw)), oldState = JSON.parse(oldStateRaw)
    demand(isNativeRuntimeConfig(oldConfig) && oldState.identity === oldConfig.deviceId && oldState.phase === 'stopped' && oldState.attention === null && !oldState.handoff, 'deployment_profile_switch_checkpoint_required')
    const oldCheckpoint = await sessionCheckpoint(oldConfig, oldState)
    demand(sha256(JSON.stringify(oldCheckpoint)) === marker.continuationSha256, 'deployment_profile_switch_checkpoint_required')
    const newConfig = validateConfig({ ...oldConfig, piConfigDir: marker.profile })
    demand(hostReferenceLayout(root, newConfig).compatible && newConfig.piConfigDir !== oldConfig.piConfigDir, 'deployment_profile_switch_target_invalid')
    await validateDirectory(newConfig.piConfigDir)
    const newContinuation = await captureSessionContinuation(newConfig)
    demand(newContinuation.ordinary && newContinuation.configuration === oldCheckpoint.configuration && newContinuation.snapshot === oldCheckpoint.snapshot, 'deployment_profile_switch_evidence_changed')
    const newState = { ...oldState, sessionContinuation: newContinuation }
    // Previous infrastructure proof belongs to the old config. Its exact bytes
    // remain in the immutable archive; it cannot authorize the new generation.
    delete newState.infrastructureRecovery
    const newConfigRaw = JSON.stringify(newConfig, null, 2) + '\n', newStateRaw = JSON.stringify(newState) + '\n'
    const statusFile = path.join(manager.lifecycleDirectory, 'host-status.json')
    const statusRaw = await boundedRead(statusFile, 32768), status = JSON.parse(statusRaw)
    demand(status.schema === 1 && status.owner === 'windows-endpoint-host' && status.phase === 'stopped' && status.attention === null && Number.isSafeInteger(status.pid) && status.pid > 0, 'deployment_profile_switch_host_unverified')
    const inspected = await inspect(oldConfig, undefined, { inspectHistoryOnly: true })
    if (observe === nativeRecoveryEvidence) demand(path.resolve(process.execPath).toLowerCase() === path.resolve(inspected.config.programs.node).toLowerCase(), 'deployment_profile_switch_host_unverified')
    const files = { root, config: manager.configFile, runtime: manager.runtimeFile, state: manager.lifecycleStore.file, status: statusFile }
    const check = async () => {
      demand(await boundedRead(markerFile) === markerRaw && await boundedRead(statusFile, 32768) === statusRaw &&
        await boundedRead(manager.runtimeFile, 65536) === manager.runtimeRaw && await attemptEvidence(oldConfig) === marker.attemptsSha256 &&
        await boundedRead(path.join(history, `${requestId}.configuration.json`), 262144) === oldConfigRaw &&
        await boundedRead(path.join(history, `${requestId}.lifecycle.json`), 262144) === oldStateRaw, 'deployment_profile_switch_evidence_changed')
      await verifySessionContinuation(oldConfig, oldState.sessionContinuation)
      const c = await boundedRead(manager.configFile, 65536), s = await boundedRead(manager.lifecycleStore.file, 262144)
      demand([oldConfigRaw, newConfigRaw].includes(c) && [oldStateRaw, newStateRaw].includes(s), 'deployment_profile_switch_evidence_changed')
      const evidence = await observe({ config: inspected.config, status, files })
      demand(evidence?.oldHostAbsent === true && evidence.referencedProcessesAbsent === true && evidence.herdrAbsent === true, 'deployment_profile_switch_host_unverified')
      return { c, s }
    }
    const publish = async (file, before, after, phase) => {
      if (before === after) return
      const temp = path.join(path.dirname(file), `.profile-switch-${randomUUID()}.tmp`)
      const handle = await fs.open(temp, 'wx')
      try { await handle.writeFile(after); await handle.sync() } finally { await handle.close() }
      await checkpoint(`${phase}_file_synced`)
      const current = await check()
      demand((file === manager.configFile ? current.c : current.s) === before, 'deployment_profile_switch_evidence_changed')
      await fs.rename(temp, file)
      await checkpoint(`${phase}_published`)
      await check()
    }
    const initial = await check()
    if (rollback) {
      await publish(manager.lifecycleStore.file, initial.s, oldStateRaw, 'lifecycle')
      const afterState = await check()
      await publish(manager.configFile, afterState.c, oldConfigRaw, 'configuration')
    } else {
      await publish(manager.configFile, initial.c, newConfigRaw, 'configuration')
      const afterConfig = await check()
      await publish(manager.lifecycleStore.file, afterConfig.s, newStateRaw, 'lifecycle')
    }
    const result = await check()
    const expectedConfig = rollback ? oldConfigRaw : newConfigRaw, expectedState = rollback ? oldStateRaw : newStateRaw
    demand(result.c === expectedConfig && result.s === expectedState, 'deployment_profile_switch_evidence_changed')
    return { state: rollback ? 'local_profile_rolled_back' : 'local_profile_prepared', requestId, nasEvidence: 'not_checked', businessReplayed: false, configurationSha256: sha256(expectedConfig), lifecycleSha256: sha256(expectedState) }
  })
}
async function optional(file, limit) {
  try { return await boundedRead(file, limit) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// Called by the existing trusted local owner maintenance process. The reader
// must use that process's authenticated Memoh owner client, never CLI receipts.
// No bearer token, remote write/retry, enrollment or new listener lives here.
export function createOwnerAdmissionReader({ sdk, client, botId }) {
  demand(client && /^[a-f0-9-]{36}$/.test(botId || '') &&
    ['getUsersMe','getBotsByBotIdWorkspaceTargets','getUsersMeRuntimesByIdAdmission'].every(name => typeof sdk?.[name] === 'function'), 'deployment_profile_switch_owner_client_required')
  return async ({ ownerId, runtimeId, targetId }) => {
    const get = async (name, path) => {
      let result
      try { result = await sdk[name]({ client, ...(path ? { path } : {}), signal: AbortSignal.timeout(10000), throwOnError: true }) }
      catch { throw new DeploymentError('deployment_profile_switch_owner_observation_unknown') }
      demand(result?.response?.status === 200 && !result.error && result.data && typeof result.data === 'object', 'deployment_profile_switch_owner_observation_unknown')
      return result.data
    }
    const user = await get('getUsersMe')
    demand(user.id === ownerId && user.is_active !== false && user.membership_is_active !== false && user.principal_is_active !== false, 'deployment_profile_switch_owner_binding_changed')
    const targets = await get('getBotsByBotIdWorkspaceTargets', { bot_id: botId })
    const matches = Array.isArray(targets.targets) ? targets.targets.filter(target => target.target_id === targetId) : []
    demand(matches.length === 1 && matches[0].runtime_id === runtimeId && matches[0].provider === 'memoh' && matches[0].kind === 'remote', 'deployment_profile_switch_owner_binding_changed')
    const admission = await get('getUsersMeRuntimesByIdAdmission', { id: runtimeId })
    return { ownerId: user.id, runtimeId, targetId, admission }
  }
}

// Recovery after an uncertain owner PUT: query only, and adopt CAS facts only
// when the atomic snapshot names the intended local profile and original pause.
export async function reconcileProfileSwitchWithOwner(options, { sdk, client, botId, checkpoint } = {}) {
  const readOwnerState = createOwnerAdmissionReader({ sdk, client, botId })
  const manager = await programDeployment(options.root)
  const observed = await readOwnerState(options), g = observed.admission
  demand(g?.connection_id === options.runtimeId && g.device_id === options.runtimeId && g.instance_id === options.instanceId &&
    g.request_id === options.pauseRequestId && g.scope === 'owner_connection_instance' && g.paused === true &&
    g.agent_config_dir === manager.config.piConfigDir && hashValue(g.config_sha256) && hashValue(g.target_fingerprint) &&
    typeof g.revision === 'string' && /^[1-9][0-9]{0,18}$/.test(g.revision) && typeof options.previousRevision === 'string' &&
    /^[1-9][0-9]{0,18}$/.test(options.previousRevision) && BigInt(g.revision) === BigInt(options.previousRevision) + 1n,
  'deployment_profile_switch_owner_binding_changed')
  return reconcileProfileSwitch({ ...options, revision: g.revision, configSha256: g.config_sha256, targetFingerprint: g.target_fingerprint }, { readOwnerState, checkpoint })
}

export async function reconcileProfileSwitch({ root, requestId, direction, ownerId, targetId, runtimeId, instanceId, pauseRequestId,
  previousRevision, revision, configSha256, targetFingerprint, localConfigSha256, localLifecycleSha256 }, { readOwnerState, checkpoint = async () => {} } = {}) {
  demand(typeof readOwnerState === 'function', 'deployment_profile_switch_owner_client_required')
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value) && value !== '00000000-0000-0000-0000-000000000000'
  const decimal = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n
  demand([requestId,ownerId,targetId,runtimeId,pauseRequestId].every(uuid) && ['commit','rollback'].includes(direction) &&
    typeof instanceId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(instanceId) && [configSha256,targetFingerprint,localConfigSha256,localLifecycleSha256].every(hashValue) &&
    decimal(previousRevision) && decimal(revision) && BigInt(revision) === BigInt(previousRevision) + 1n, 'deployment_profile_switch_reconciliation_invalid')
  const manager = await programDeployment(root)
  demand(isNativeRuntimeConfig(manager.config) && runtimeId === manager.config.runtimeId && instanceId === manager.config.instanceId, 'deployment_profile_switch_reconciliation_invalid')
  return manager.locked(async () => {
    const pending = path.join(manager.lifecycleDirectory, 'profile-switch-pending.json')
    const history = path.join(manager.lifecycleDirectory, 'profile-switch-history')
    const completed = path.join(history, `${requestId}.completed-pending.json`)
    const pendingRaw = await optional(pending), completedRaw = await optional(completed)
    demand(pendingRaw !== null || completedRaw !== null, 'deployment_profile_switch_checkpoint_required')
    demand(completedRaw === null || pendingRaw === null, 'deployment_profile_switch_pending_conflict')
    const markerRaw = pendingRaw ?? completedRaw, marker = JSON.parse(markerRaw)
    demand(marker.schema === 1 && marker.state === 'prepared' && marker.requestId === requestId && marker.authority === 'preparation_only' &&
      marker.started === false && marker.businessReplayed === false &&
      [marker.configurationSha256,marker.lifecycleSha256,marker.continuationSha256,marker.attemptsSha256].every(hashValue), 'deployment_profile_switch_journal_invalid')
    const oldConfigRaw = await boundedRead(path.join(history, `${requestId}.configuration.json`), 262144)
    const oldStateRaw = await boundedRead(path.join(history, `${requestId}.lifecycle.json`), 262144)
    demand(sha256(oldConfigRaw) === marker.configurationSha256 && sha256(oldStateRaw) === marker.lifecycleSha256, 'deployment_profile_switch_archive_conflict')
    const oldConfig = validateConfig(JSON.parse(oldConfigRaw))
    const expected = { ...oldConfig, piConfigDir: direction === 'commit' ? marker.profile : oldConfig.piConfigDir }
    demand(JSON.stringify(manager.config) === JSON.stringify(expected), 'deployment_profile_switch_evidence_changed')
    const receipt = { schema: 1, requestId, direction, ownerId, targetId, runtimeId, instanceId, pauseRequestId, previousRevision, revision,
      configSha256, targetFingerprint, localConfigSha256, localLifecycleSha256, pendingSha256: sha256(markerRaw), businessReplayed: false }
    const receiptFile = path.join(history, `${requestId}.owner-reconciliation.json`), desired = JSON.stringify(receipt) + '\n'
    const receiptRaw = await optional(receiptFile)
    demand(receiptRaw === null || receiptRaw === desired, 'deployment_profile_switch_pending_conflict')
    const checkLocal = async () => {
      await manager.unchanged()
      const raw = await boundedRead(manager.lifecycleStore.file, 262144), state = await manager.lifecycleStore.load()
      demand(state.phase === 'stopped' && state.attention === null && !state.handoff && sha256(manager.configRaw) === localConfigSha256 &&
        sha256(raw) === localLifecycleSha256 && await attemptEvidence(oldConfig) === marker.attemptsSha256, 'deployment_profile_switch_evidence_changed')
      await verifySessionContinuation(manager.config, state.sessionContinuation)
      demand(await boundedRead(path.join(history, `${requestId}.configuration.json`), 262144) === oldConfigRaw &&
        await boundedRead(path.join(history, `${requestId}.lifecycle.json`), 262144) === oldStateRaw &&
        await optional(pendingRaw === null ? completed : pending, 16384) === markerRaw, 'deployment_profile_switch_evidence_changed')
    }
    const checkRemote = async () => {
      // This projection is produced by authenticated owner GETs (owned runtime,
      // its target mount and admission). No PUT is dispatched on any outcome.
      let observed
      try { observed = await readOwnerState({ ownerId, runtimeId, targetId }) }
      catch { throw new DeploymentError('deployment_profile_switch_owner_observation_unknown') }
      const g = observed?.admission
      demand(observed?.ownerId === ownerId && observed.runtimeId === runtimeId && observed.targetId === targetId &&
        g?.connection_id === runtimeId && g.device_id === runtimeId && g.instance_id === instanceId && g.request_id === pauseRequestId &&
        g.scope === 'owner_connection_instance' && g.paused === true && g.revision === revision &&
        g.config_sha256 === configSha256 && g.target_fingerprint === targetFingerprint && g.agent_config_dir === manager.config.piConfigDir, 'deployment_profile_switch_owner_binding_changed')
    }
    await checkLocal(); await checkRemote(); await checkLocal()
    if (receiptRaw === null) {
      const temporary = path.join(history, `.owner-reconciliation-${randomUUID()}.tmp`)
      const handle = await fs.open(temporary, 'wx')
      try { await handle.writeFile(desired); await handle.sync() } finally { await handle.close() }
      await checkpoint('owner_receipt_synced')
      await checkLocal(); await checkRemote()
      demand(await optional(receiptFile) === null, 'deployment_profile_switch_pending_conflict')
      await fs.rename(temporary, receiptFile)
    }
    await checkpoint('owner_receipt_published')
    await checkLocal(); await checkRemote(); await checkLocal()
    demand(await boundedRead(receiptFile) === desired, 'deployment_profile_switch_pending_conflict')
    if (pendingRaw !== null) {
      demand(await optional(completed) === null, 'deployment_profile_switch_pending_conflict')
      await fs.rename(pending, completed)
    }
    await checkpoint('profile_reconciled')
    return { state: 'profile_reconciled', requestId, admission: 'still_paused', revision, started: false, businessReplayed: false }
  })
}
async function exists(file) {
  try { await fs.lstat(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
async function directory(file) {
  try { await fs.mkdir(file) } catch (error) { if (error.code !== 'EEXIST') throw error }
  await validateDirectory(file)
}
const describe = (result, retained = null) => ({ ...result, evidence: 'endpoint_program_transaction', activation: 'explicit_foreground_only',
  officialComponentsChanged: false, queueAdvanced: false,
  ...(retained ? { taskHistory: 'preserved_unreconciled', retainedAttemptEvidenceSha256: retained.attempts, businessReplayed: false, stopAuthority: false } : {}) })

// Tokenize the parsed JSON's strings and delimiters so escaped keys and nested
// objects cannot redirect the edit. JSON.parse uses the last duplicate key.
function replacePluginRoot(raw, next) {
  const tokens = [...raw.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:]/g)]
  let depth = 0, transfer = false, value
  for (let i = 0; i < tokens.length; i++) {
    const [token] = tokens[i]
    if (token === '{' || token === '[') depth++
    else if (token === '}' || token === ']') {
      if (--depth === 1) transfer = false
    } else if (tokens[i + 1]?.[0] === ':' && token.startsWith('"')) {
      const key = JSON.parse(token)
      if (depth === 1 && key === 'transfer') { transfer = true; value = undefined }
      if (depth === 2 && transfer && key === 'pluginRoot') value = tokens[i + 2]
    }
  }
  demand(value?.[0].startsWith('"'), 'deployment_configuration_invalid')
  const output = raw.slice(0, value.index) + JSON.stringify(next.transfer.pluginRoot) + raw.slice(value.index + value[0].length)
  demand(isDeepStrictEqual(JSON.parse(output), next), 'deployment_configuration_invalid')
  return output
}

export class ProgramDeployment extends DeploymentTransactions {
  async locked(operation) {
    return super.locked(async()=>{
      demand(this.preparingNativeCatalog===true||!await exists(path.join(this.lifecycleDirectory,nativeCatalogPendingName)),'deployment_pi_catalog_recovery_required')
      return operation()
    })
  }
  async verifyOwned(state, expectedHash) {
    const record = state.packages.find(item => item.hash === expectedHash)
    demand(record, 'deployment_package_not_owned')
    const verified = await verifyRecordedCandidate(path.join(this.layout.packages, expectedHash), record)
    demand(verified.manifest.native_runtime, 'deployment_native_connector_missing')
    if (this.config.transferConfigDir) demand(verified.manifest.native_transfer_directory_pair === true && verified.manifest.native_transfer_direct_cli === true, 'deployment_transfer_directories_unsupported')
    return verified
  }
  async owned(state, expectedHash) {
    await this.verifyOwned(state, expectedHash)
    return state.packages.find(item => item.hash === expectedHash)
  }
  managedSelectionConfig(state) {
    const transfer = hash => path.join(this.layout.packages, hash, 'transfer')
    if (!state.current || !state.packages.some(({hash}) => samePath(this.config.transfer?.pluginRoot, transfer(hash)))) return null
    const pluginRoot = transfer(state.current)
    return samePath(pluginRoot, this.config.transfer.pluginRoot) ? this.config :
      validateConfig({ ...this.config, transfer: { ...this.config.transfer, pluginRoot } })
  }
  async settleSelection(state) {
    const next = this.managedSelectionConfig(state)
    if (!next || next === this.config) return
    const { raw, continuation } = this.workEvidence
    const binding = (await captureSessionContinuation(next)).binding
    const saved = raw === null ? null : JSON.parse(raw)
    const checkpoint = saved?.sessionContinuation
    const nextRaw = replacePluginRoot(this.configRaw, next)
    const temp = path.join(path.dirname(this.configFile), `.endpoint-${randomUUID()}.tmp`)
    const handle = await fs.open(temp, 'wx')
    try { await handle.writeFile(nextRaw); await handle.sync() } finally { await handle.close() }
    await this.workBaseline()
    demand((await fs.readFile(this.configFile)).equals(Buffer.from(this.configRaw)), 'deployment_configuration_changed')
    // Publish the checkpoint first. The same selection can verify that binding
    // if interrupted while the original reference is still on disk.
    if (checkpoint && checkpoint.binding !== binding) {
      checkpoint.binding = binding
      await this.lifecycleStore.write(saved)
      this.workEvidence.raw = `${JSON.stringify(saved)}\n`
      if (this.retained) this.retained.stateRaw = this.workEvidence.raw
    }
    await this.workBaseline()
    await fs.rename(temp, this.configFile)
    this.configRaw = nextRaw
    this.config = next
    this.workEvidence.continuation = { ...continuation, binding }
    if (this.retained) Object.assign(this.retained, { continuation: this.workEvidence.continuation, bindingConfig: next })
  }
  herdrMarker() {
    return this.config.session === 'default' ? path.join(this.config.herdrConfigRoot, 'herdr.sock') :
      path.join(this.config.herdrConfigRoot, 'sessions', this.config.session, 'herdr.sock')
  }
  async freezeWork(state, marker) {
    if (this.workBaseline) { await this.workBaseline(); return }
    const raw = await optional(this.lifecycleStore.file, 262144)
    const original = raw === null ? { schema: 1, identity: this.config.deviceId, phase: 'stopped', restarts: [], attention: null } : JSON.parse(raw)
    demand(JSON.stringify(original) === JSON.stringify(state), 'deployment_retained_work_changed')
    const attempts = await attemptEvidence(this.config)
    const evidence = this.workEvidence = { raw, continuation: await captureSessionContinuation(this.config) }
    this.workBaseline = async () => {
      await this.unchanged()
      demand(await optional(this.lifecycleStore.file, 262144) === evidence.raw && await attemptEvidence(this.config) === attempts, 'deployment_retained_work_changed')
      demand(await optional(this.herdrMarker(), 80) === marker, 'deployment_herdr_marker_changed')
      await verifySessionContinuation(this.config, evidence.continuation)
      await this.retained?.unchanged()
    }
    await this.workBaseline()
  }
  async retainedHistory(state, requireHerdrAbsent, bindingConfig, continuation) {
    if (!isNativeRuntimeConfig(this.config)) return 'task_handoff_unverified'
    const attempts = await attemptEvidence(this.config)
    const files = { root: this.root, config: this.configFile, runtime: this.runtimeFile,
      state: this.lifecycleStore.file, status: path.join(this.lifecycleDirectory, 'host-status.json') }
    const stateRaw = await optional(files.state, 262144), statusRaw = await optional(files.status, 32768)
    if (stateRaw === null || statusRaw === null) return 'task_handoff_unverified'
    demand(JSON.stringify(JSON.parse(stateRaw)) === JSON.stringify(state), 'deployment_retained_work_changed')
    const status = JSON.parse(statusRaw)
    if (status.schema !== 1 || status.owner !== 'windows-endpoint-host' || 
        !/^[a-f0-9-]{36}$/.test(status.runId) || !Number.isSafeInteger(status.pid) || status.pid < 1 || !Number.isSafeInteger(status.updatedAt)) return 'task_handoff_unverified'
    const inspected = await this.inspect(this.config, undefined, { inspectHistoryOnly: true })
    if (this.observe === nativeRecoveryEvidence && path.resolve(process.execPath).toLowerCase() !== path.resolve(inspected.config.programs.node).toLowerCase()) return 'task_handoff_unverified'
    const retained = { attempts, continuation, bindingConfig, stateRaw }
    const unchanged = async () => {
      await this.unchanged()
      demand(await boundedRead(files.state, 262144) === retained.stateRaw && await boundedRead(files.status, 32768) === statusRaw &&
        await attemptEvidence(this.config) === attempts, 'deployment_retained_work_changed')
      await verifySessionContinuation(retained.bindingConfig, retained.continuation)
    }
    // Preserve the FIRST comparison through both work checks and every atomic
    // selector publication. A later observation cannot silently adopt a change.
    if (this.retained) await this.retained.unchanged()
    await unchanged()
    const observed = await this.observe({ config: inspected.config, status, files })
    const absent = evidence => evidence?.oldHostAbsent === true &&
      evidence.referencedProcessesAbsent === true && (!requireHerdrAbsent || evidence.herdrAbsent === true)
    demand(absent(observed), 'deployment_retained_processes_unknown')
    await unchanged()
    const reobserve = async () => {
      await unchanged()
      const current = await this.observe({ config: inspected.config, status, files })
      demand(absent(current), 'deployment_retained_processes_unknown')
      await unchanged()
    }
    Object.assign(retained, { unchanged, reobserve })
    this.retained ||= retained
    return null
  }
  async projectRoot(verified) {
    const unc = isWindowsUNCWorkspacePath(this.config.sourceRoot)
    // Check reader capability before attempting platform-specific path checks.
    if (unc) demand(verified.manifest.workspace_unc_source_root === true, 'deployment_unc_workspace_unsupported')
    const central = hostReferenceLayout(this.root, this.config).references.some(entry => entry.centralized)
    if (!isNativeRuntimeConfig(this.config) && !unc && !central) return
    if (central) demand(verified.manifest.central_component_data === true, 'deployment_central_data_unsupported')
    // Once a stable product entry is installed, selecting an older program
    // without its CLI protocol would strand dependency/recovery commands.
    if (await optional(path.join(this.layout.control,'installation.json')) !== null)
      demand(verified.manifest.stable_installation_entry === 1, 'deployment_stable_entry_unsupported')
    if (!isNativeRuntimeConfig(this.config)) return
    demand(verified.manifest.native_runtime, 'deployment_native_connector_missing')
    demand(verified.manifest.native_runtime_project_root, 'deployment_native_project_root_unsupported')
  }
  async selectionCheck(state, target, mode) {
    // Check the version to be selected, not the preserved previous inventory.
    // Otherwise adding this requirement would also prevent upgrading the old
    // home-mapped version to the corrected program.
    await this.projectRoot(await this.verifyOwned(state, target))
    return super.selectionCheck(state, target, mode)
  }
  async unchanged() {
    demand(await optional(this.configFile) === this.configRaw && await optional(this.runtimeFile) === this.runtimeRaw, 'deployment_configuration_changed')
  }
  async work(_profile, recovering) {
    await this.unchanged()
    if (await exists(path.join(this.lifecycleDirectory, 'profile-switch-pending.json'))) return 'deployment_profile_switch_recovery_required'
    await this.workBaseline?.()
    const state = await this.lifecycleStore.load()
    if (state.handoff) return 'host_handoff_unverified'
    let bindingConfig = this.config, continuation
    try { continuation = await sessionCheckpoint(bindingConfig, state) }
    catch (error) {
      if (error.code !== 'session_data_identity_changed' || !recovering) return error.code || 'session_continuation_unavailable'
      bindingConfig = this.managedSelectionConfig(recovering)
      if (!bindingConfig || bindingConfig === this.config) return error.code
      try { continuation = await sessionCheckpoint(bindingConfig, state) }
      catch (failure) { return failure.code || 'session_continuation_unavailable' }
    }
    // A task-owner handoff is still required for execution migration. A verified
    // unchanged recovery baseline can instead retain history verbatim across a
    // stopped program-only switch; it does not claim a Pi task ended.
    const marker = await optional(this.herdrMarker(), 80)
    const retainedMarker = marker !== null && isNativeRuntimeConfig(this.config)
    if (marker !== null && !/^\d+:\d+$/.test(marker)) return 'external_component_state_unverified'
    const attempts = path.join(this.config.sourceRoot, '.memoh-computer/attempts')
    let nonempty = false
    if (await exists(attempts)) {
      await validateDirectory(attempts, { workspace: true })
      const handle = await fs.opendir(attempts)
      try { nonempty = !!(await handle.read()) } finally { await handle.close() }
    }
    if (nonempty || retainedMarker) {
      const reason = await this.retainedHistory(state, retainedMarker, bindingConfig, continuation)
      if (reason) return reason
    }
    // Windows herdr.sock is a PID:nonce marker, not the named-pipe listener.
    // Only the existing native recovery/identity/process/status proof can retain
    // it across a program-only switch. Never remove it or infer task completion.
    await this.freezeWork(state, marker)
    return null
  }
}

export async function programDeployment(root, { prepare = false, io = fs, checkpoint, inspect = inspectInstalled, observe = nativeRecoveryEvidence } = {}) {
  const layout = deploymentLayout(root)
  await validateDirectory(root); await validateDirectory(layout.config)
  const configFile = path.join(layout.config, 'endpoint.json'), runtimeFile = path.join(layout.config, 'runtime.json')
  const configRaw = await optional(configFile)
  demand(configRaw !== null, 'deployment_configuration_missing')
  let config
  try { config = JSON.parse(configRaw) }
  catch { throw new DeploymentError('deployment_configuration_invalid') }
  requireNativeRuntime(config) // Before runtime-file reads, preparation or selector writes.
  const runtimeRaw = await optional(runtimeFile)
  try { validateConfig(config); if (runtimeRaw !== null) validateRuntimeRequest(JSON.parse(runtimeRaw), config) }
  catch { throw new DeploymentError('deployment_configuration_invalid') }
  demand(hostReferenceLayout(root, config).compatible, 'deployment_reference_overlap')
  // The same root convention as ForegroundHost. No external directory is made.
  const lifecycleDirectory = path.join(layout.data, 'endpoint')
  if (prepare) {
    const existing = await fs.readdir(root)
    if (existing.includes('control') || existing.includes('packages')) {
      // Existing or interrupted ownership is inspected, never repaired/adopted.
      await validateDirectory(lifecycleDirectory); await validateDirectory(layout.logs)
    } else {
      demand(existing.every(name => ['config', 'data', 'logs'].includes(name)), 'deployment_unowned_root_retained')
      await directory(layout.data); await directory(lifecycleDirectory); await directory(layout.logs)
    }
  } else { await validateDirectory(lifecycleDirectory) }
  const manager = new ProgramDeployment({ root, config, lifecycleDirectory, io, checkpoint,
    verify: verifyCandidate, stage: stageCandidate,
    qualify: async (_directory, _hash, verified) => {
      // Older candidates cannot consume native config. Refuse before selection
      // rather than activating an old entry and discovering it on next launch.
      demand(verified?.manifest?.native_runtime, 'deployment_native_connector_missing')
      if (config.transferConfigDir) demand(verified?.manifest?.native_transfer_directory_pair === true && verified.manifest.native_transfer_direct_cli === true, 'deployment_transfer_directories_unsupported')
      return { schema: 1, stateProfileSha256: programProfileHash }
    } })
  Object.assign(manager, { configFile, runtimeFile, configRaw, runtimeRaw })
  // Source-only test injection, not a public config/CLI proof provider.
  Object.assign(manager, { inspect, observe })
  manager.checkpoint = async phase => {
    await checkpoint?.(phase)
    if (phase === 'journal_file_synced') {
      await manager.retained?.reobserve()
      await manager.workBaseline?.()
    }
  }
  return manager
}

async function recoverOrRollback(marker, recover, rollback) {
  let result, failure
  try { result = await recover() }
  catch (error) { failure = error }
  if (await exists(marker)) return rollback()
  if (failure) throw failure
  return result
}

export function recoverPendingProfile({ root, requestId }, hooks) {
  const marker = path.join(deploymentLayout(root).data, 'endpoint', 'profile-switch-pending.json')
  const run = rollback => commitProfileSwitch({ root, requestId, rollback }, hooks)
  return recoverOrRollback(marker, () => run(false), () => run(true))
}

export async function recoverHostTransactions(manager) {
  let failure
  for (const [name, recover] of [
    ['profile-switch-pending.json', ({ requestId }) => recoverPendingProfile({ root: manager.root, requestId })],
    [nativeCatalogPendingName, ({ record }) => prepareNativePiCatalog({ root: manager.root, ...record })],
  ]) {
    try {
      const marker = JSON.parse(await optional(path.join(manager.lifecycleDirectory, name)))
      if (marker !== null) await recover(marker)
    } catch (error) { failure ||= error }
  }
  return failure
}

export async function runSelectedProgram(root, { input = process.stdin, output = process.stdout, requestedPiCatalogProvider=null, piCatalogBinding=null } = {}) {
  demand(piCatalogBinding===null,'deployment_pi_catalog_file_sync_retired')
  let manager, recoveryError
  try { manager = await programDeployment(root) }
  catch (error) { recoveryError = error }
  const layout = deploymentLayout(root)
  const read = async () => manager ? manager.read() : readDeploymentState(layout, JSON.parse(await optional(path.join(layout.control,'deployment.json'))).owner)
  let state = await read().catch(error => { throw recoveryError || error })
  if (manager) {
    try { if (state.pending) await manager.recover() }
    catch (error) { recoveryError = error }
    const transactionError = await recoverHostTransactions(manager)
    recoveryError ||= transactionError
    state = await read()
  }
  const current = state.current
  demand(current !== null, 'deployment_not_installed')
  const owned = state.packages.find(item => item.hash === current)
  demand(owned, 'deployment_package_not_owned')
  const packageRoot = path.join(layout.packages,current)
  const verified = await verifyRecordedCandidate(packageRoot,owned)
  try { await manager?.projectRoot(verified) }
  catch (error) { recoveryError ||= error }
  const { runForeground, piNativeCatalogBindingVersion } = await import(pathToFileURL(path.join(packageRoot,'host.mjs')))
  if (requestedPiCatalogProvider && piNativeCatalogBindingVersion !== 1) recoveryError ||= new DeploymentError('deployment_pi_native_catalog_unsupported')
  return runForeground({ root, input, output, requestedPiCatalogProvider, recoveryError })
}

export async function programDeploymentMain(args) {
  const [action, ...rest] = args, options = {}
  for (let i = 0; i < rest.length; i += 2) {
    demand(/^--[a-z][a-z0-9-]*$/.test(rest[i]) && typeof rest[i + 1] === 'string' && !Object.hasOwn(options, rest[i]), 'deployment_arguments_invalid')
    options[rest[i]] = rest[i + 1]
  }
  const fields = ['install', 'update'].includes(action) ? ['--root', '--source', '--manifest-sha256'] : action === 'rollback' ? ['--root', '--manifest-sha256'] : action === 'prepare-pi-catalog' ? ['--root','--request-id','--provider'] : action === 'prepare-profile' ? ['--root', '--request-id', '--profile', '--configuration-sha256', '--lifecycle-sha256', '--continuation-sha256', '--attempts-sha256'] : ['archive-profile','commit-profile','rollback-profile'].includes(action) ? ['--root', '--request-id'] : ['--root']
  if (action === 'run' && Object.hasOwn(options, '--pi-catalog-provider')) {
    demand(/^[A-Za-z0-9_.-]{1,100}$/.test(options['--pi-catalog-provider']), 'deployment_arguments_invalid')
    fields.push('--pi-catalog-provider')
  }
  if(action==='prepare-pi-catalog'&&Object.hasOwn(options,'--interval-ms'))fields.push('--interval-ms')
  demand(['install', 'update', 'rollback', 'recover', 'status', 'stop', 'run', 'prepare-pi-catalog', 'prepare-profile', 'archive-profile', 'commit-profile', 'rollback-profile'].includes(action) && Object.keys(options).sort().join(',') === fields.sort().join(','), 'deployment_arguments_invalid')
  const root = options['--root'], target = options['--manifest-sha256']
  if (action === 'stop') {
    const { ForegroundHost } = await import('./host.mjs')
    const host = new ForegroundHost({root})
    const issuedAt = host.runStart
    const acquire = () => host.acquireHost().catch(error => { if (error.code !== 'endpoint_already_owned') throw error })
    await acquire()
    if (!host.release) {
      const temporary = path.join(host.stateDirectory, `.stop-request-${host.runId}.tmp`)
      try {
        await fs.writeFile(temporary, JSON.stringify({issuedAt}), {flag:'wx'})
        await fs.rename(temporary, host.stopFile)
      } finally { await fs.rm(temporary,{force:true}) }
      while (!host.release) { await sleep(100); await acquire() }
    }
    try {
      await fs.rm(host.stopFile,{force:true})
      const {phase,attention} = JSON.parse(await optional(path.join(host.stateDirectory,'lifecycle.json'),262144)) ?? {phase:'stopped',attention:null}
      return {phase,attention}
    } finally { await host.release() }
  }
  if (action === 'prepare-profile') return prepareProfileSwitch({ root, requestId: options['--request-id'], profile: options['--profile'], configurationSha256: options['--configuration-sha256'], lifecycleSha256: options['--lifecycle-sha256'], continuationSha256: options['--continuation-sha256'], attemptsSha256: options['--attempts-sha256'] })
  if (action === 'archive-profile') return archiveProfileSwitch({ root, requestId: options['--request-id'] })
  if (action === 'commit-profile') return commitProfileSwitch({ root, requestId: options['--request-id'] })
  if (action === 'rollback-profile') return commitProfileSwitch({ root, requestId: options['--request-id'], rollback: true })
  if(action==='prepare-pi-catalog')return prepareNativePiCatalog({root,requestId:options['--request-id'],providerId:options['--provider'],intervalMs:options['--interval-ms']===undefined?60000:Number(options['--interval-ms'])})
  if (action === 'run') return { hostExitCode: await runSelectedProgram(root,{requestedPiCatalogProvider:options['--pi-catalog-provider']??null}) }
  if (action === 'status') {
    const config = validateConfig(JSON.parse(await boundedRead(path.join(deploymentLayout(root).config, 'endpoint.json'), 65536)))
    if (!isNativeRuntimeConfig(config)) {
      const state = await readDeploymentState(deploymentLayout(root), config.deviceId)
      return { state: 'retired-history-only', selected: state.current, previous: state.previous, pending: state.pending,
        ownedPackages: state.packages.map(p => p.hash), executionPermitted: false, evidence: 'saved_deployment_journal_only' }
    }
  }
  const manager = await programDeployment(root, { prepare: action === 'install' })
  if (action === 'status') return describe(await manager.inventory())
  if (action === 'recover') return describe(await manager.recover(), manager.retained)
  if (action === 'install') {
    const initialized = await manager.initialize()
    if (initialized.state === 'deferred') return describe(initialized)
  }
  if (action === 'update' && (await manager.read()).pending?.kind === 'switch') {
    const recovered = await manager.recover()
    if (recovered.state === 'deferred') return describe(recovered, manager.retained)
  }
  if (action !== 'rollback') {
    const staged = await manager.stage(options['--source'], target)
    if (staged.state === 'deferred') return describe(staged)
  }
  return describe(await manager.select(target, action), manager.retained)
}
