import { EndpointError, managedEnvironment, validateConfig, isNativeRuntimeConfig } from './endpoint.mjs'
import { NativeDriver, EndpointLifecycle, StateStore, acquireLeases, leaseKeys, LifecycleError } from './lifecycle.mjs'
import { NativeTransferDriver, TransferLifecycle } from './transfer-lifecycle.mjs'
import { inspectHerdr, inspectInstalled, inspectInstalledTransfer, resolveNativeHerdr, validateInstalledConfiguration } from './installed.mjs'

export class RuntimeError extends LifecycleError {
  constructor(code) { super(code); this.code = code }
}
const requireRuntime = (ok, code) => { if (!ok) throw new RuntimeError(code) }
export function validateRuntimeRequest(value, config) {
  requireRuntime(isNativeRuntimeConfig(config), 'legacy_execution_retired')
  requireRuntime(value && typeof value === 'object' && ['mode','schema','transfer'].every(key => Object.hasOwn(value,key)) &&
    Object.keys(value).every(key => ['mode','schema','transfer','restartPolicy'].includes(key)) && value.schema === 2 && value.mode === 'existing-installations' && ['disabled', 'existing-queue'].includes(value.transfer), 'runtime_request_invalid')
  requireRuntime(value.transfer !== 'existing-queue' || config.transfer, 'transfer_reference_required')
  return Object.freeze({ schema: value.schema, mode: value.mode, transfer: value.transfer })
}

export async function validateRuntimeConfiguration(config, request) {
  validateRuntimeRequest(request, config); validateConfig(config)
  await validateInstalledConfiguration(config)
  if (request.transfer === 'existing-queue') await inspectInstalledTransfer(config)
}

export async function createExplicitRuntime({ config, stateDirectory, request, piCatalogEntry = null, connectorEnabled = true }) {
  request = validateRuntimeRequest(request, config)
  config = connectorEnabled ? (await validateInstalledConfiguration(config, { inspectHistoryOnly: true })).config :
    { ...config, programs: { ...config.programs, herdr: await resolveNativeHerdr(config) } }
  const driver = new NativeDriver(config, { piCatalogEntry, qualify: async () => {
    try {
      driver.herdrVersion = connectorEnabled ? (await inspectInstalled(config, undefined, { inspectHistoryOnly: true })).versions.herdr :
        await inspectHerdr(config.programs.herdr, managedEnvironment(config))
      return true
    } catch (error) {
      if (error instanceof EndpointError) throw new RuntimeError(error.code)
      if (error.code === 'ENOENT') throw new RuntimeError('runtime_input_missing')
      if (['EACCES', 'EPERM'].includes(error.code)) throw new RuntimeError('runtime_permission_denied')
      throw error
    }
  } })
  const transfer = request.transfer === 'existing-queue' ? new TransferLifecycle({ driver: new NativeTransferDriver(config) }) : null
  return new EndpointLifecycle({ driver,
    store: new StateStore(stateDirectory, config.deviceId), connectorEnabled,
    acquire: async () => acquireLeases(await leaseKeys(config), stateDirectory), transfer })
}
