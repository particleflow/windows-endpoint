import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Delivery coordination only. No Agent, task scheduler, transfer loop or server.
const here = path.dirname(fileURLToPath(import.meta.url))
export const catalog = JSON.parse(await fs.readFile(path.join(here, 'dependencies.json'), 'utf8'))
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export class EndpointError extends Error {
  constructor(code) { super(code); this.code = code }
}
function requireThat(ok, code) { if (!ok) throw new EndpointError(code) }
function keys(value, required, optional = []) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 'invalid_object')
  requireThat(required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => [...required, ...optional].includes(k)), 'unknown_or_missing_field')
}
export function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
function overlaps(a, b) {
  return [path.relative(a, b), path.relative(b, a)].some(r => r === '' || (!path.isAbsolute(r) && r !== '..' && !r.startsWith(`..${path.sep}`)))
}
export function isWindowsUNCWorkspacePath(value) {
  if (typeof value !== 'string' || !value.startsWith('\\\\') || /^\\\\[?.]\\/.test(value)) return false
  const parts = value.slice(2).split('\\')
  if (parts.at(-1) === '') parts.pop()
  return parts.length >= 2 && parts.every(part => part && !/[<>:"/|?*\x00-\x1f]/.test(part) &&
    !['.', '..'].includes(part) && !/[. ]$/.test(part)) &&
    (value === path.win32.normalize(value) || value + '\\' === path.win32.normalize(value))
}
function absolute(value, workspace = false) {
  const unc = process.platform === 'win32' && workspace && isWindowsUNCWorkspacePath(value)
  requireThat(typeof value === 'string' && path.isAbsolute(value) && (value === path.normalize(value) || unc) && !/[\x00-\x1f]/.test(value), 'absolute_clean_path_required')
  if (process.platform === 'win32') requireThat(/^[a-z]:\\/i.test(value) && !value.slice(2).includes(':') || unc, 'local_drive_required')
  return value
}
async function regular(file) {
  const st = await fs.lstat(file)
  requireThat(st.isFile() && !st.isSymbolicLink() && st.nlink === 1, 'regular_private_copy_required')
  return st
}
async function canonical(file) {
  // Check every ancestor, including junctions; no package traversal through links.
  for (let p = file; ; p = path.dirname(p)) {
    requireThat(!(await fs.lstat(p)).isSymbolicLink(), 'reparse_point_rejected')
    if (p === path.dirname(p)) break
  }
}
export async function validateDirectory(directory, { workspace = false } = {}) {
  absolute(directory, workspace)
  await canonical(directory)
  requireThat((await fs.stat(directory)).isDirectory(), 'directory_required')
}
async function readJSON(file, limit = 65536) {
  requireThat((await regular(file)).size <= limit, 'json_too_large')
  try { return JSON.parse(await fs.readFile(file, 'utf8')) }
  catch { throw new EndpointError('invalid_json') }
}
export async function digest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function validateAPIBase(value) {
  // memoh.file-api-base.v3: inspect raw syntax before WHATWG URL can normalize
  // dot segments, an empty authority or a default port. HTTP and HTTPS are both
  // accepted for every host; scheme and private-network classification play no
  // part. Never rewrite the value used by transfer.json's raw-byte HostBinding.
  const code = 'api_base_invalid'
  requireThat(typeof value === 'string' && Buffer.byteLength(value) <= 2048 && !/[\x00-\x20\x7f?#%\\]/.test(value), code)
  const parts = value.match(/^https?:\/\/([^/]+)(\/.*)?$/)
  requireThat(parts && !parts[1].includes('@') && !parts[1].endsWith(':'), code)
  const port = parts[1].match(/:(\d+)$/)
  requireThat(!port || (Number(port[1]) >= 1 && Number(port[1]) <= 65535), code)
  const prefix = parts[2] || ''
  requireThat(!prefix.includes('//') && !prefix.endsWith('/') && prefix.split('/').every(segment => /^[A-Za-z0-9._~-]*$/.test(segment) && segment !== '.' && segment !== '..'), code)
  let url
  try { url = new URL(value) } catch { throw new EndpointError(code) }
  requireThat(url.hostname && !url.username && !url.password && !url.hostname.endsWith('.invalid'), code)
}

export function isNativeRuntimeConfig(config) { return config?.schema === 3 }
export function requireNativeRuntime(config) {
  requireThat(isNativeRuntimeConfig(config), 'config_version_unsupported')
}
export function connectorPackageRoot(config) {
  return config.programs.connectorPackage ?? path.dirname(path.dirname(path.join(here, catalog.nativeRuntime.entry)))
}
export function componentRoots(config) {
  return ['sourceRoot', 'herdrConfigRoot', 'herdrStateRoot', 'piConfigDir'].map(key => config[key])
}
export function connectorConfigReference(config) {
  return config.connector.enrollmentFile
}
export function installationReferences(config) {
  return [...componentRoots(config), ...Object.values(config.programs), connectorConfigReference(config),
    ...(config.transfer ? [config.transfer.pluginRoot,
      ...(Object.hasOwn(config, 'transferConfigDir') ? [config.transferConfigDir, config.transferStateDir] : [])] : [])]
}

export function validateConfig(config) {
  requireNativeRuntime(config)
  const roots = ['sourceRoot', 'herdrConfigRoot', 'herdrStateRoot', 'piConfigDir']
  keys(config, ['schema', 'programs', ...roots, 'deviceId', 'runtimeId', 'instanceId', 'session', 'connector'], ['transfer', 'transferConfigDir', 'transferStateDir'])
  keys(config.connector, ['kind', 'enrollmentFile'])
  requireThat(config.connector.kind === 'memoh-runtime', 'connector_kind_unsupported')
  absolute(config.connector.enrollmentFile)
  keys(config.programs, ['node', 'piPackage', 'piBin', 'gitRoot', 'herdr'], ['connectorPackage'])
  for (const key of roots) absolute(config[key], key === 'sourceRoot')
  for (const value of Object.values(config.programs)) absolute(value)
  requireThat(uuidPattern.test(config.deviceId) && uuidPattern.test(config.runtimeId) && idPattern.test(config.instanceId) && idPattern.test(config.session) && config.session !== 'default', 'dedicated_session_required')
  requireThat(config.deviceId === config.runtimeId, 'native_runtime_identity_mismatch')
  requireThat(path.basename(config.herdrConfigRoot) === 'herdr' && path.basename(config.herdrStateRoot) === 'herdr', 'herdr_root_name_required')
  const programs = programPaths(config)
  const programEntries = [ ['node', path.dirname(programs.node)], ['herdr', path.dirname(programs.herdr)], ['piPackage', config.programs.piPackage], ['piBin', config.programs.piBin], ['gitRoot', config.programs.gitRoot], ['connector', connectorPackageRoot(config)] ]
  const programRoots = programEntries.map(([, location]) => location)
  for (const key of roots) for (const [role, location] of programEntries) {
    const relative = path.relative(config.piConfigDir, location)
    const existingPiWithinProfile = key === 'piConfigDir' &&
      ['piPackage', 'piBin'].includes(role) && relative !== '' &&
      !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    requireThat(existingPiWithinProfile || !overlaps(config[key], location), 'data_program_overlap')
  }
  for (const location of [...roots.map(k => config[k]), ...programRoots]) requireThat(!overlaps(config.connector.enrollmentFile, location), 'connector_enrollment_overlap')
  for (let i = 0; i < roots.length; i++) for (let j = i + 1; j < roots.length; j++) requireThat(!overlaps(config[roots[i]], config[roots[j]]), 'component_data_overlap')
  if (config.transfer !== undefined) {
    keys(config.transfer, ['pluginRoot', 'nasOrigin'])
    absolute(config.transfer.pluginRoot)
    validateAPIBase(config.transfer.nasOrigin)
    for (const root of roots.map(k => config[k])) requireThat(!overlaps(root, config.transfer.pluginRoot), 'data_program_overlap')
    requireThat(!overlaps(config.connector.enrollmentFile, config.transfer.pluginRoot), 'connector_enrollment_overlap')
  }
  if (['transferConfigDir', 'transferStateDir'].some(key => Object.hasOwn(config, key))) {
    const locations = transferLocations(config)
    for (const [directory, ownRoot] of [[locations.config, 'herdrConfigRoot'], [locations.state, 'herdrStateRoot']]) {
      absolute(directory)
      for (const program of [...programRoots, locations.root]) requireThat(!overlaps(directory, program), 'data_program_overlap')
      requireThat(!overlaps(directory, config.connector.enrollmentFile), 'connector_enrollment_overlap')
      for (const key of roots) {
        if (key === ownRoot) {
          // Existing plugin subdirectories may remain under their Herdr root;
          // never select the entire root or an ancestor containing sessions.
          const relative = path.relative(config[key], directory)
          const child = relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
          requireThat(!overlaps(directory, config[key]) || child, 'component_data_overlap')
        } else requireThat(!overlaps(directory, config[key]), 'component_data_overlap')
      }
    }
    requireThat(!overlaps(locations.config, locations.state), 'component_data_overlap')
  }
  return config
}

export async function configure(from, to, root, { browseSourceRoot = false, chooseDirectory, packageReferences = null } = {}) {
  let input = await readJSON(from)
  requireNativeRuntime(input)
  if (browseSourceRoot) {
    const originalInput = JSON.stringify(input)
    const { pickDirectory } = await import('./directory-selection.mjs')
    const selection = await pickDirectory({ initialPath: typeof input.sourceRoot === 'string' && path.isAbsolute(input.sourceRoot) ? input.sourceRoot : null },
      chooseDirectory ? { choose: chooseDirectory } : undefined)
    if (selection.state === 'cancelled') return selection
    requireThat(JSON.stringify(await readJSON(from)) === originalInput, 'directory_picker_configuration_changed')
    input = { ...input, sourceRoot: selection.path }
  }
  if (packageReferences) {
    const { installedProgramReferences } = await import('./deployment.mjs')
    input = installedProgramReferences(input, packageReferences.source, packageReferences.target)
  }
  let config, layout
  if (root !== undefined) {
    const { deploymentLayout } = await import('./deployment.mjs')
    await validateDirectory(root)
    layout = deploymentLayout(root)
    requireThat(to === undefined, 'invalid_arguments')
    to = path.join(layout.config, 'endpoint.json')
    config = validateConfig(input)
  } else config = validateConfig(input)
  absolute(to)
  await canonical(path.dirname(to))
  const locations = installationReferences(config)
  if (layout) {
    const { hostReferenceLayout } = await import('./deployment.mjs')
    requireThat(hostReferenceLayout(root, config).compatible, 'host_reference_overlap')
  }
  requireThat(!locations.some(location => overlaps(location, to)), 'configuration_location_rejected')
  // Exclusive creation; upgrading never overwrites the references or credentials.
  const handle = await fs.open(to, 'wx')
  try { await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`); await handle.sync() }
  finally { await handle.close() }
  return { state: 'references_saved', credentialsRead: false,
    transferConfiguration: config.transfer ? {
      directory: transferLocations(config).config,
      networkPolicyFile: path.join(transferLocations(config).config, 'transfer-network.json'),
      networkPolicy: 'optional_existing_producer_configuration', validation: 'producer_on_invoke',
    } : null,
  }
}

export function programPaths(config) {
  const p = config.programs
  return { node: p.node, herdr: p.herdr, pi: path.join(p.piPackage, 'dist/bundle/cli.js'), connector: path.join(connectorPackageRoot(config), 'dist/cli.mjs'),
    git: path.join(p.gitRoot, 'bin/bash.exe'), piBin: p.piBin, gitRoot: p.gitRoot }
}
export function managedEnvironment(config, inherited = process.env) {
  const env = { ...inherited }
  // Keep the caller's ordinary OS environment but remove shell/runtime injection.
  for (const k of Object.keys(env)) {
    if (/^(PATH|NODE_OPTIONS|NODE_PATH|BASH_ENV|BASH_FUNC_.*|ENV|CDPATH|SHELLOPTS|BASHOPTS|HERDR_.*|XDG_CONFIG_HOME|XDG_STATE_HOME|AGENVO_.*|MEMOH_RUNTIME_.*|PI_CODING_AGENT_DIR)$/i.test(k)) delete env[k]
  }
  const system = path.join(inherited.SystemRoot || 'C:\\Windows', 'System32')
  const p = programPaths(config)
  requireThat(p.herdr, 'herdr_reference_unresolved')
  env.PATH = [path.dirname(p.node), path.dirname(p.herdr), p.piBin, path.join(p.gitRoot, 'bin'), path.join(p.gitRoot, 'usr/bin'), path.join(p.gitRoot, 'mingw64/bin'), path.join(p.gitRoot, 'cmd'), system, path.join(system, 'WindowsPowerShell/v1.0')].join(path.delimiter)
  env.HERDR_CONFIG_PATH = path.join(config.herdrConfigRoot, 'config.toml')
  env.XDG_CONFIG_HOME = path.dirname(config.herdrConfigRoot)
  env.XDG_STATE_HOME = path.dirname(config.herdrStateRoot)
  env.PI_CODING_AGENT_DIR = config.piConfigDir
  return env
}

// Shared reference checks only. The producer remains responsible for native
// storage permissions, authorization and queue integrity; never repair ACLs here.
export function transferLocations(config) {
  requireThat(config.transfer, 'transfer_reference_required')
  const explicit = ['transferConfigDir', 'transferStateDir'].some(key => Object.hasOwn(config, key))
  if (explicit) requireThat(['transferConfigDir', 'transferStateDir'].every(key => Object.hasOwn(config, key)), 'transfer_directory_pair_required')
  return { root: config.transfer.pluginRoot,
    config: explicit ? config.transferConfigDir : path.join(config.herdrConfigRoot, 'plugins/config/memoh.delivery'),
    state: explicit ? config.transferStateDir : path.join(config.herdrStateRoot, 'plugins/memoh.delivery'), origin: config.transfer.nasOrigin }
}
export async function validateTransferConfiguration(config) {
  validateConfig(config)
  const locations = transferLocations(config)
  for (const directory of [config.sourceRoot, locations.config, locations.state]) {
    await canonical(directory)
    requireThat((await fs.stat(directory)).isDirectory(), 'directory_required')
  }
  const file = path.join(locations.config, 'transfer.json')
  const cfg = await readJSON(file, 8192)
  keys(cfg, ['version', 'origin', 'source_root'])
  // endpoint.json and transfer.json must agree on the server address and task root.
  requireThat(cfg.version === 1 && cfg.origin === locations.origin && samePath(cfg.source_root, config.sourceRoot), 'transfer_configuration_mismatch')
}

export function transferEnvironment(config, inherited = process.env) {
  const locations = transferLocations(config)
  return { ...managedEnvironment(config, inherited),
    HERDR_PLUGIN_CONFIG_DIR: locations.config,
    HERDR_PLUGIN_STATE_DIR: locations.state }
}
export function launchPlan(config) {
  requireNativeRuntime(config)
  const entry = id => programPaths(config)[id]
  return {
    commands: [
      { component: 'herdr', file: entry('herdr'), args: ['--session', config.session, 'server'] },
      { component: 'connector', file: entry('node'), args: [entry('connector'), 'run', '--config', connectorConfigReference(config)] },
    ],
    environment: { PATH: managedEnvironment(config).PATH, HERDR_CONFIG_PATH: path.join(config.herdrConfigRoot, 'config.toml'), XDG_CONFIG_HOME: path.dirname(config.herdrConfigRoot), XDG_STATE_HOME: path.dirname(config.herdrStateRoot), PI_CODING_AGENT_DIR: config.piConfigDir },
    transfer: { owner: 'existing Herdr memoh.delivery actions', scheduler: 'existing task/result flow' },
  }
}
export async function doctor(config, run) {
  validateConfig(config)
  const { installedDoctor } = await import('./installed.mjs')
  return installedDoctor(config, null, run ? { run } : {})
}

// Standalone native official-binary CI harness. Callers must
// establish artifact provenance first.
export async function verifyToolchain(config, gitVersion, run) {
  requireNativeRuntime(config)
  requireThat(process.platform === 'win32' && process.arch === 'x64', 'windows_x64_required')
  run ??= (await import('./installed.mjs')).probe
  const checks = []
  async function check(name, action) {
    try { await action(); checks.push({ check: name, state: 'passed' }) }
    catch (e) { checks.push({ check: name, state: 'blocked', code: e instanceof EndpointError ? e.code : 'dependency_unavailable' }) }
  }
  const env = managedEnvironment(config)
  const programs = programPaths(config), entry = id => programs[id]
  await check('git_version', async () => requireThat(await run(path.join(programs.gitRoot, 'cmd/git.exe'), ['--version'], env) === `git version ${gitVersion}`, 'executable_version_mismatch'))
  for (const id of ['node', 'herdr']) await check(`${id}_version`, async () => {
    const text = await run(entry(id), ['--version'], env)
    requireThat(text === `${id === 'node' ? 'v' : 'herdr '}${catalog.components[id].version}`, 'executable_version_mismatch')
  })
  await check('git_bash_toolchain', async () => {
    const script = 'case "$(uname -s)" in MINGW*|MSYS*) ;; *) exit 91;; esac; for t in base64 cygpath sha256sum wc mkdir mv rm rmdir node pi herdr; do command -v "$t" >/dev/null || exit 92; done; printf endpoint-git-bash-ok'
    requireThat(await run(entry('git'), ['--noprofile', '--norc', '-c', script], env) === 'endpoint-git-bash-ok', 'git_bash_required')
  })
  await check('pi_version', async () => requireThat(await run(entry('node'), [entry('pi'), '--version'], env) === catalog.components.pi.version, 'executable_version_mismatch'))
  return checks
}

export async function main(args) {
  const [command, ...rest] = args
  if (command === 'installation') {
    const { installationMain } = await import('./product-installation.mjs')
    return installationMain(rest)
  }
  if (command === 'setup') {
    const { setupMain } = await import('./setup.mjs')
    return setupMain(rest)
  }
  if (command === 'deploy') {
    const { programDeploymentMain } = await import('./program-deployment.mjs')
    return programDeploymentMain(rest)
  }
  if (command === 'host') {
    const { hostMain, HostError } = await import('./host.mjs')
    try { return { hostExitCode: await hostMain(rest) } }
    catch (error) { if (error instanceof HostError) throw new EndpointError(error.code); throw error }
  }
  const options = {}
  for (let i = 0; i < rest.length; i += 2) {
    requireThat(/^--[a-z][a-z0-9-]*$/.test(rest[i]) && typeof rest[i + 1] === 'string' && !Object.hasOwn(options, rest[i]), 'invalid_arguments')
    options[rest[i]] = rest[i + 1]
  }
  if (command === 'help' || !command) return { commands: ['installation install|dependencies|migration-plan (see WindowsEndpoint.ps1)', 'setup --from FILE --root DIR --source DIR --manifest-sha256 SHA256 --transfer disabled|existing-queue [--browse-source-root native]', 'configure --from FILE --root DIR [--browse-source-root native]', 'directory-pick [--config FILE]', 'configure --from FILE --config FILE', 'doctor --config FILE', 'layout --config FILE --root DIR', 'plan --config FILE', 'host run --root DIR', 'host status --root DIR', 'host handoff-status --root DIR --request-id UUID', 'deploy install|update --root DIR --source DIR --manifest-sha256 SHA256', 'deploy rollback --root DIR --manifest-sha256 SHA256', 'deploy run|recover|status --root DIR', 'deploy prepare-profile --root DIR --request-id UUID --profile DIR --configuration-sha256 SHA256 --lifecycle-sha256 SHA256 --continuation-sha256 SHA256 --attempts-sha256 SHA256', 'deploy archive-profile --root DIR --request-id UUID', 'deploy commit-profile|rollback-profile --root DIR --request-id UUID', 'deploy prepare-pi-catalog --root DIR --request-id UUID --provider EXISTING_PROVIDER [--interval-ms 60000]'], status: 'portable program deployment and foreground host available' }
  if (command === 'layout') {
    keys(options, ['--config', '--root'])
    const { hostReferenceLayout } = await import('./deployment.mjs')
    const result = hostReferenceLayout(options['--root'], validateConfig(await readJSON(options['--config'])))
    return { ...result, state: result.compatible ? 'layout_references_valid' : 'deferred',
      ...(result.compatible ? {} : { reason: 'host_reference_overlap' }), capabilitiesVerified: false }
  }
  if (command === 'directory-pick') {
    keys(options, [], ['--config'])
    const { pickDirectory } = await import('./directory-selection.mjs')
    const initialPath = options['--config'] ? validateConfig(await readJSON(options['--config'])).sourceRoot : null
    return pickDirectory({ initialPath })
  }
  if (command === 'configure') {
    keys(options, ['--from'], ['--config', '--root', '--browse-source-root'])
    requireThat(Object.hasOwn(options, '--config') !== Object.hasOwn(options, '--root'), 'invalid_arguments')
    requireThat(options['--browse-source-root'] === undefined || options['--browse-source-root'] === 'native', 'invalid_arguments')
    return configure(options['--from'], options['--config'], options['--root'], { browseSourceRoot: options['--browse-source-root'] === 'native' })
  }
  requireThat(['doctor', 'plan'].includes(command), 'unknown_command')
  keys(options, ['--config'], command === 'doctor' ? ['--target'] : [])
  const config = validateConfig(await readJSON(options['--config']))
  if (command === 'doctor') {
    const { installedDoctor } = await import('./installed.mjs')
    return installedDoctor(config, options['--target'] ? await readJSON(options['--target']) : null)
  }
  const { inspectInstalled } = await import('./installed.mjs')
  return launchPlan((await inspectInstalled(config)).config)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Let module evaluation finish before the optional host imports this shared
  // module. Keeping a top-level await here would form an ESM import deadlock.
  main(process.argv.slice(2)).then(result => {
    if (Object.hasOwn(result, 'hostExitCode')) process.exit(result.hostExitCode)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (result.ready === false || result.state === 'deferred') process.exitCode = 2
  }).catch(async e => {
    // Do not echo input, paths, native stdout/stderr, config or credentials.
    const product = typeof e?.code === 'string' && /^[a-z][a-z0-9_]*$/.test(e.code)
    const error = product ? e.code : 'operation_failed'
    // A package module that cannot load must not replace this line with a stack.
    const details = product ? e.details : await import('./deployment.mjs').then(m => m.errorDetails(e)).catch(() => undefined)
    process.stderr.write(`${JSON.stringify({ error, details })}\n`)
    process.exitCode = 2
  })
}
