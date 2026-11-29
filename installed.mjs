// References to user-selected official installations. No installer, updater,
// credential reader, registration database or user-maintained version manifest.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EndpointError, catalog, validateConfig, validateDirectory, programPaths, managedEnvironment, digest, transferLocations, validateTransferConfiguration, isNativeRuntimeConfig, componentRoots, connectorConfigReference, connectorPackageRoot, requireNativeRuntime } from './endpoint.mjs'
import { readSessionHistory, observeExistingSession } from './session-diagnostics.mjs'
import { sessionCheckpoint } from './session-continuation.mjs'

const demand = (ok, code) => { if (!ok) throw new EndpointError(code) }
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
async function regular(file) {
  await validateDirectory(path.dirname(file))
  const s = await fs.lstat(file)
  demand(s.isFile() && !s.isSymbolicLink() && s.nlink === 1, 'installation_file_invalid')
  return s
}
async function json(file) {
  await regular(file)
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { throw new EndpointError('installation_metadata_invalid') }
}
export async function probe(file, args, env) {
  demand(process.platform === 'win32' && process.arch === 'x64', 'runtime_windows_x64_required')
  const {stdout} = await promisify(execFile)(file, args, {env, encoding:'utf8', maxBuffer:65536, windowsHide:true})
  return stdout.trim()
}
function version(value) {
  demand(typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value), 'installation_version_invalid')
  return value.split('.').map(Number)
}
function minimum(value, floor) {
  const a = version(value), b = version(floor)
  demand(a[0] > b[0] || a[0] === b[0] && (a[1] > b[1] || a[1] === b[1] && a[2] >= b[2]), 'installation_version_too_old')
}
export async function inspectHerdr(herdr, env, run = probe) {
  await regular(herdr)
  const version = (await run(herdr, ['--version'], env)).replace(/^herdr /, '')
  minimum(version, catalog.installationSources.herdr.minimum)
  const help = await run(herdr, ['--help'], env)
  demand(['--session', 'server', 'status'].every(flag => help.includes(flag)), 'installation_herdr_protocol_missing')
  return version
}

export async function resolveNativeHerdr(config) {
  const binary = config.programs.herdr, release = path.dirname(binary), releases = path.dirname(release), standalone = path.dirname(releases)
  if (path.basename(releases) !== 'releases' || path.basename(standalone) !== 'standalone' || path.basename(path.dirname(standalone)) !== 'packages') return binary
  demand(path.basename(binary).toLowerCase() === 'herdr.exe', 'herdr_active_installation_invalid')
  await validateDirectory(releases)
  const current = path.join(standalone, 'current')
  demand((await fs.lstat(current)).isSymbolicLink(), 'herdr_active_installation_invalid')
  const selected = await fs.realpath(current)
  await validateDirectory(selected)
  demand(same(path.dirname(selected), releases), 'herdr_active_installation_invalid')
  return path.join(selected, path.basename(binary))
}
export async function validateInstalledConfiguration(config, { inspectHistoryOnly = false, sessionContinuation = null } = {}) {
  requireNativeRuntime(config)
  validateConfig(config)
  for (const directory of componentRoots(config)) await validateDirectory(directory, { workspace: directory === config.sourceRoot })
  await regular(path.join(config.herdrConfigRoot, 'config.toml'))
  const file = connectorConfigReference(config)
  let before
  try { before = await regular(file) }
  catch (error) { if (error.code === 'ENOENT') throw new EndpointError('connector_authentication_required'); throw error }
  // Presence is not authenticated NAS identity. Only the official Runtime
  // loader reads the enrollment and validates its native credential format.
  demand(before.size > 0, 'connector_authentication_required')
  const herdr = await resolveNativeHerdr(config)
  const herdrSource = same(herdr, config.programs.herdr) ? 'explicit_official_installation' : 'official_current_selection'
  const resolved = { ...config, programs: { ...config.programs, herdr, connectorPackage: connectorPackageRoot(config) } }
  validateConfig(resolved)
  await regular(resolved.programs.herdr)
  // Existing historical panes may contain live/unknown work. Do not import or
  // resume them merely because this config names their official state root.
  const history = await readSessionHistory(config)
  if (!inspectHistoryOnly) {
    try { await sessionCheckpoint(config, sessionContinuation ? { sessionContinuation } : null) }
    catch (error) { throw new EndpointError(error.code || 'session_continuation_unavailable') }
  }
  return { config: resolved, herdrSource, history }
}

export function compareProducerTarget(config, target) {
  validateConfig(config)
  const a = target?.agent, p = programPaths(config)
  demand(target?.device_id === config.deviceId && target.instance_id === config.instanceId && target.session === config.session && same(target.bash_path, p.git), 'producer_target_mismatch')
  demand(a?.execution_mode === 'pi-json-v1' && typeof a.provider === 'string' && a.provider.length > 0 && typeof a.model === 'string' && a.model.length > 0 && same(a.config_dir, config.piConfigDir), 'producer_agent_profile_mismatch')
  demand(!a.path || same(a.path, managedEnvironment(config).PATH), 'producer_path_mismatch')
  return { state: 'configuration_matches', invocation: 'not_executed' }
}

// Program-only inspection reuses the exact version/protocol checks below. It
// never opens a credential, user profile or task/session directory.
export async function inspectPrograms(config, run = probe, resolvedHerdr = false) {
  requireNativeRuntime(config)
  validateConfig(config)
  config = { ...config, programs: { ...config.programs, connectorPackage: connectorPackageRoot(config) } }
  if (!resolvedHerdr) config = { ...config, programs: { ...config.programs, herdr: await resolveNativeHerdr(config) } }
  validateConfig(config)
  const p = programPaths(config)
  const pi = await json(path.join(config.programs.piPackage, 'package.json'))
  const connector = await json(path.join(config.programs.connectorPackage, 'package.json'))
  try { await regular(path.join(config.programs.connectorPackage, 'dist/endpoint-host-api.mjs')) }
  catch (error) { if (error.code === 'ENOENT') throw new EndpointError('native_runtime_project_root_unsupported'); throw error }
  demand(pi.name === '@earendil-works/pi-coding-agent' && connector.name === '@memohai/runtime', 'installation_package_mismatch')
  const launcher = path.join(p.piBin, 'pi')
  await regular(launcher)
  const relativeEntry = path.relative(p.piBin, p.pi).split(path.sep).join('/')
  demand(!path.isAbsolute(relativeEntry) && (await fs.readFile(launcher, 'utf8')).includes(`$basedir/${relativeEntry}`), 'installation_pi_launcher_mismatch')
  for (const name of ['node', 'node.exe']) {
    const sibling = path.join(p.piBin, name)
    try { await fs.lstat(sibling); demand(same(sibling, p.node), 'installation_node_resolution_mismatch') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  for (const file of [p.node, p.pi, p.connector, p.git, path.join(p.gitRoot, 'cmd/git.exe'), path.join(p.piBin, 'pi.cmd')]) await regular(file)
  const env = managedEnvironment(config)
  const call = (file, args) => run(file, args, env)
  const versions = { node: (await call(p.node, ['--version'])).replace(/^v/, ''), herdr: await inspectHerdr(p.herdr, env, run), pi: await call(p.node, [p.pi, '--version']) }
  versions.connector = await call(p.node, [p.connector, 'version'])
  minimum(versions.node, catalog.installationSources.node.minimum)
  minimum(versions.pi, catalog.installationSources.pi.minimum)
  demand(versions.pi === pi.version && versions.connector === connector.version && versions.connector === catalog.nativeRuntime.version, 'installation_package_protocol_mismatch')
  const piHelp = await call(p.node, [p.pi, '--help'])
  for (const flag of ['--mode', '--session-dir', '--session-id', '--provider', '--model']) demand(piHelp.includes(flag), 'installation_pi_protocol_missing')
  const runtimeHelp = await call(p.node, [p.connector, 'run', '--help'])
  for (const flag of ['run', '--config', '--log']) demand(runtimeHelp.includes(flag), 'installation_connector_protocol_invalid')
  // Resolve the real official launcher in the same controlled environment the
  // host supplies. Positional values never become shell source or a new shim.
  const resolution = 'set -e; case "$(uname -s)" in MINGW*|MSYS*) ;; *) exit 91;; esac; for t in base64 cygpath sha256sum wc mkdir mv rm rmdir; do command -v "$t" >/dev/null || exit 92; done; printf "%s\\n" "$(cygpath -w "$(command -v pi)")"; pi --version'
  const lines = (await call(p.git, ['--noprofile', '--norc', '-c', resolution])).split(/\r?\n/)
  demand(lines.length === 2 && same(lines[0], path.join(p.piBin, 'pi')) && lines[1] === versions.pi, 'installation_pi_resolution_mismatch')
  versions.git = await call(path.join(p.gitRoot, 'cmd/git.exe'), ['--version'])
  demand(/^git version \d+\.\d+\.\d+\.windows\.\d+$/.test(versions.git), 'installation_git_protocol_missing')
  return { versions, config }
}

export async function inspectInstalled(config, run = probe, { inspectHistoryOnly = false, sessionContinuation = null } = {}) {
  const resolved = await validateInstalledConfiguration(config, { inspectHistoryOnly, sessionContinuation })
  const observed = await inspectPrograms(resolved.config, run, true)
  return { ...observed, herdrSource: resolved.herdrSource, history: resolved.history }
}

export async function installedDoctor(config, target = null, { run = probe, observe = observeExistingSession } = {}) {
  validateConfig(config)
  const native = isNativeRuntimeConfig(config)
  const checks = [], result = { schema: 1, ready: false, mode: native ? 'native-runtime-existing-installations' : 'retired-history-only', versions: null, checks,
    producer: 'not_checked', transfer: 'not_included_pending_qualification', update: 'official_owner; stop_and_recheck; task_handoff_unimplemented', credentialsRead: false,
    herdrReference: { source: native ? 'explicit_official_installation' : 'retired_reference', migration: null } }
  if (native) result.identityBinding = 'declared_configuration; authenticated_server_binding_unverified'
  result.history = await readSessionHistory(config)
  result.sessionObservation = { state: 'not_queried', ownership: 'not_acquired', stopAuthority: false, serverIdentity: 'not_verified' }
  if (!native) {
    checks.push({ check: 'legacy_execution', state: 'blocked', code: 'legacy_execution_retired' })
    return result // Saved snapshot only; no legacy config/auth/status read or child.
  }
  try {
    const inspected = await inspectInstalled(config, run, { inspectHistoryOnly: true })
    result.versions = inspected.versions
    result.history = inspected.history
    checks.push({ check: 'installation_paths_versions_protocol', state: 'passed' })
    result.sessionObservation = await observe(inspected)
    if (config.transfer) {
      await inspectInstalledTransfer(config)
      checks.push({ check: 'existing_transfer_reference', state: 'passed' })
      result.transfer = 'existing_reference_checked; original_file_credential_retained; native_control_file_principal_mapping_unverified'
    }
    if (target) { result.producer = compareProducerTarget(inspected.config, target).state; checks.push({ check: 'producer_configuration', state: 'passed' }) }
  } catch (error) { checks.push({ check: 'installation_preflight', state: 'blocked', code: error instanceof EndpointError ? error.code : error.code === 'ENOENT' ? 'installation_input_missing' : 'installation_input_unavailable' }) }
  // The existing file credential remains bound to its original recorded principal
  // and producer configuration bytes. Local paths and payload checks do not authenticate a mapping
  // from native control identity. This diagnostic never alters the authorized
  // original queue consumer or substitutes a Runtime key for its credential.
  if (config.transfer) checks.push({ check: 'native_control_file_principal_mapping', state: 'blocked', code: 'native_file_principal_mapping_unverified' })
  return result
}

// The existing producer owns the package, credentials and queue. Its build
// receipt checks selected local bytes; it is not a signed release certificate.
export async function validateTransferRegistration(config) {
  requireNativeRuntime(config)
  validateConfig(config)
  demand(config.transfer, 'transfer_reference_required')
  const locations = transferLocations(config)
  await validateDirectory(locations.root)
  await validateTransferConfiguration(config)
  const direct = Object.hasOwn(config, 'transferConfigDir')
  const registryFile = path.join(config.herdrConfigRoot, 'plugins.json')
  let registry
  try { registry = await json(registryFile) }
  catch (error) { if (!direct || error.code !== 'ENOENT') throw error; registry = [] }
  const plugins = Array.isArray(registry) ? registry.filter(p => p.plugin_id === 'memoh.delivery') : []
  const plugin = plugins[0]
  if (direct) {
    demand(Array.isArray(registry) && plugins.length <= 1, 'runtime_transfer_mapping_invalid')
    if (plugin) demand(plugin.enabled === false, 'runtime_legacy_plugin_must_be_disabled')
  } else demand(plugins.length === 1 && plugin.enabled === true && plugin.version === catalog.components.transfer.version && same(plugin.plugin_root, locations.root) && same(plugin.manifest_path, path.join(locations.root, 'herdr-plugin.toml')), 'runtime_transfer_mapping_invalid')
  return locations
}

export async function inspectInstalledTransfer(config) {
  const locations = await validateTransferRegistration(config)
  const proof = await json(path.join(locations.root, 'SHA256SUMS.json'))
  const names = ['README.md', 'herdr-plugin.toml', 'transfer.example.json', 'transferqueue-cli.test.exe', 'transferqueue.exe', 'transferqueue.test.exe', 'verify-fixtures.ps1']
  demand(proof.source_commit === catalog.components.transfer.revision && proof.arch === 'amd64' && Array.isArray(proof.files) && proof.files.length === names.length && proof.files.every(f => f && Object.keys(f).sort().join(',') === 'name,sha256' && names.includes(f.name) && /^[a-f0-9]{64}$/.test(f.sha256)) && new Set(proof.files.map(f => f.name)).size === names.length, 'transfer_provenance_mismatch')
  demand(JSON.stringify((await fs.readdir(locations.root)).sort()) === JSON.stringify([...names, 'SHA256SUMS.json'].sort()), 'transfer_inventory_mismatch')
  for (const f of proof.files) {
    const file = path.join(locations.root, f.name)
    await regular(file)
    demand(await digest(file) === f.sha256, 'transfer_payload_changed')
  }
  return { source: proof.source_commit }
}
