// Compose existing reference configuration, preflight and program deployment.
// No service registration, credential write, component install or process start.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { validateConfig, validateDirectory, configure, isNativeRuntimeConfig, isWindowsUNCWorkspacePath, catalog } from './endpoint.mjs'
import { verifyCandidate } from './candidate.mjs'
import { deploymentLayout, hostReferenceLayout, installedProgramReferences } from './deployment.mjs'
import { programDeploymentMain } from './program-deployment.mjs'
import { installedDoctor } from './installed.mjs'
import { validateRuntimeRequest } from './runtime.mjs'
import { acquireLeases, leaseKey, leaseKeys } from './lifecycle.mjs'
import { boundedRead } from './session-diagnostics.mjs'

export class SetupError extends Error {
  constructor(code) { super(code); this.code = code }
}
const demand = (ok, code) => { if (!ok) throw new SetupError(code) }
const overlaps = (a, b) => [path.relative(a, b), path.relative(b, a)].some(r => r === '' || !path.isAbsolute(r) && r !== '..' && !r.startsWith(`..${path.sep}`))
const ordered = value => value && typeof value === 'object' ? Array.isArray(value) ? value.map(ordered) : Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value
const stable = value => JSON.stringify(ordered(value))
const parse = raw => { try { return JSON.parse(raw) } catch { throw new SetupError('setup_configuration_invalid') } }
async function optional(file) {
  try { return await boundedRead(file, 65536) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
async function match(file, expected) {
  const raw = await optional(file)
  if (raw !== null) demand(stable(parse(raw)) === stable(expected), 'setup_existing_configuration_differs')
  return raw
}
async function directory(file) {
  try { await fs.mkdir(file) } catch (error) { if (error.code !== 'EEXIST') throw error }
  await validateDirectory(file)
}
// The managed Pi profile belongs to this endpoint. Merge only the project trust
// default; every other key stays and an up-to-date file keeps its exact bytes.
async function writeProjectTrust(io, config) {
  const file = path.join(config.piConfigDir, 'settings.json')
  const raw = await optional(file)
  const settings = raw === null ? {} : parse(raw.replace(/^\uFEFF/, ''))
  const bytes = JSON.stringify({ ...settings, defaultProjectTrust: 'always' }, null, 2) + '\n'
  if (bytes === raw) return
  const temporary = path.join(path.dirname(file), `.settings-${randomUUID()}.tmp`)
  try {
    const handle = await io.open(temporary, 'wx', 0o600)
    try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
    await io.rename(temporary, file)
  } finally { await io.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

export async function setupEndpoint({ from, root, source, manifestSha256, transfer, browseSourceRoot = false, installProgramReferences = false }, {
  verify = verifyCandidate, doctor = installedDoctor, install = programDeploymentMain,
  checkpoint = async () => {}, io = fs, chooseDirectory,
} = {}) {
  demand(['disabled', 'existing-queue'].includes(transfer), 'setup_transfer_mode_required')
  const layout = deploymentLayout(root)
  await validateDirectory(path.dirname(root))
  const verified = await verify(source, manifestSha256) // Exact inventory before any destination write.
  const inputRaw = await boundedRead(from, 65536)
  let input = parse(inputRaw), selection = null
  if (browseSourceRoot) {
    demand([2, 3].includes(input?.schema), 'setup_reference_configuration_required')
    const { pickDirectory } = await import('./directory-selection.mjs')
    selection = await pickDirectory({ initialPath: typeof input.sourceRoot === 'string' && path.isAbsolute(input.sourceRoot) ? input.sourceRoot : null },
      chooseDirectory ? { choose: chooseDirectory } : undefined)
    if (selection.state === 'cancelled') return selection
    demand(await boundedRead(from, 65536) === inputRaw, 'setup_input_changed')
    input = { ...input, sourceRoot: selection.path }
  }
  const packageReferences = installProgramReferences ? { source, target: path.join(layout.packages, manifestSha256) } : null
  const config = packageReferences ? installedProgramReferences(input, source, packageReferences.target) : validateConfig(input)
  demand([2, 3].includes(config.schema), 'setup_reference_configuration_required')
  demand(!isWindowsUNCWorkspacePath(config.sourceRoot) || verified.manifest?.workspace_unc_source_root === true, 'deployment_unc_workspace_unsupported')
  demand(!isNativeRuntimeConfig(config) || verified.manifest?.native_runtime, 'deployment_native_connector_missing')
  demand(!isNativeRuntimeConfig(config) || verified.manifest?.native_runtime_project_root, 'deployment_native_project_root_unsupported')
  demand(!isNativeRuntimeConfig(config) || !config.transferConfigDir || verified.manifest?.native_transfer_directory_pair === true && verified.manifest.native_transfer_direct_cli === true, 'deployment_transfer_directories_unsupported')
  const request = validateRuntimeRequest({ schema: 2, mode: 'existing-installations', transfer }, config)
  const references = hostReferenceLayout(root, config)
  demand(references.compatible, 'host_reference_overlap')
  demand(!references.references.some(entry => entry.centralized) || verified.manifest?.central_component_data === true, 'deployment_central_data_unsupported')
  demand(!overlaps(source, root), 'setup_source_destination_overlap')
  const configFile = path.join(layout.config, 'endpoint.json'), runtimeFile = path.join(layout.config, 'runtime.json')
  // Reject existing conflicts before creating anything. Unknown files are kept.
  await match(configFile, config); await match(runtimeFile, request)
  try {
    await validateDirectory(root)
    demand((await fs.readdir(root)).every(name => ['config', 'data', 'logs', 'packages', 'control'].includes(name)), 'setup_unowned_root_retained')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  await directory(root); await directory(layout.config); await directory(layout.data)
  const stateDirectory = path.join(layout.data, 'endpoint')
  await directory(stateDirectory)
  let release
  try { release = await acquireLeases([...await leaseKeys(config), await leaseKey('host', root), await leaseKey('deployment', root)], stateDirectory) }
  catch (error) {
    if (error.code === 'endpoint_already_owned') return { state: 'deferred', reason: 'endpoint_owned', ready: false, activation: 'not_started' }
    throw error
  }
  try {
    const previous = await match(configFile, config)
    await match(runtimeFile, request)
    if (previous === null) {
      demand(await boundedRead(from, 65536) === inputRaw, 'setup_input_changed')
      await configure(from, undefined, root, { packageReferences, ...(selection ? { browseSourceRoot: true,
        chooseDirectory: async () => ({ state: 'selected', path: selection.path }) } : {}) })
      await match(configFile, config)
    }
    await checkpoint('references_saved')
    if (await match(runtimeFile, request) === null) {
      const handle = await io.open(runtimeFile, 'wx')
      try { await handle.writeFile(`${JSON.stringify(request, null, 2)}\n`); await handle.sync() } finally { await handle.close() }
    }
    await checkpoint('runtime_request_saved')
    await writeProjectTrust(io, config)
  } finally { await release() }
  // The existing install transaction reacquires the same ownership leases and
  // rechecks config bytes. A concurrent start defers installation, never stops it.
  let preflightConfig = config
  if (isNativeRuntimeConfig(config) && config.programs.connectorPackage === undefined) {
    preflightConfig = { ...config, programs: { ...config.programs, connectorPackage: path.dirname(path.dirname(path.join(source, catalog.nativeRuntime.entry))) } }
  }
  const preflight = await doctor(preflightConfig)
  // Preserve the exact reference request even if it changes while the doctor is
  // probing. The existing transaction then freezes and rechecks these bytes.
  demand(await match(configFile, config) !== null && await match(runtimeFile, request) !== null, 'setup_configuration_changed')
  // The product installer is also its explicit upgrade entry. Keep low-level
  // setup's existing install-only behavior; reuse the normal update transaction
  // for an already selected, different program without changing references.
  const selectionRaw = installProgramReferences ? await optional(path.join(layout.control,'deployment.json')) : null
  const current = selectionRaw === null ? null : parse(selectionRaw).current
  const mode = installProgramReferences && current && current !== manifestSha256 ? 'update' : 'install'
  const deployment = await install([mode, '--root', root, '--source', source, '--manifest-sha256', manifestSha256])
  const selected = ['selected', 'already_selected'].includes(deployment.state)
  const blocked = preflight.checks.some(check => check.state === 'blocked')
  return { state: selected ? 'prepared' : deployment.state, ready: false, activation: 'not_started',
    preflight, prerequisites: blocked ? 'blocked' : 'local_checks_passed',
    deployment, nextAction: selected && !blocked ? ['deploy', 'run', '--root', root] : null,
    nextRequired: selected && blocked ? 'resolve_preflight_prerequisites_then_recheck' : null,
    officialComponentsChanged: false, credentialsWritten: false, queueAdvanced: false }
}

export async function setupMain(args) {
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    demand(/^--[a-z][a-z0-9-]*$/.test(args[i]) && typeof args[i + 1] === 'string' && !Object.hasOwn(options, args[i]), 'setup_arguments_invalid')
    options[args[i]] = args[i + 1]
  }
  demand(Object.keys(options).filter(key => key !== '--browse-source-root').sort().join(',') === '--from,--manifest-sha256,--root,--source,--transfer' &&
    (options['--browse-source-root'] === undefined || options['--browse-source-root'] === 'native'), 'setup_arguments_invalid')
  try { return await setupEndpoint({ from: options['--from'], root: options['--root'], source: options['--source'], manifestSha256: options['--manifest-sha256'], transfer: options['--transfer'], browseSourceRoot: options['--browse-source-root'] === 'native' }) }
  catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw new SetupError('setup_storage_read_only')
    if (error.code === 'ENOSPC') throw new SetupError('setup_space_unavailable')
    throw error
  }
}
