// Loaded by the automatic reference under the selected profile's extensions directory.
import { writeSync } from 'node:fs'
import path from 'node:path'
import { activateNativeExtension, readNativeProvider } from './pi-magpie-native-extension.mjs'
import { discoverPiStartupCatalog, readPiCatalogKey } from './pi-magpie-catalog.mjs'

function stopStartup(reason) {
  try { writeSync(2,`windows_endpoint_pi_catalog: startup_${reason}\n`) }
  finally { process.exit(2) }
}

export async function prepareNativeCatalog(binding, selection, profileDir = process.env.PI_CODING_AGENT_DIR) {
  const model = selection.provider === binding.providerId ? selection.model : undefined
  const explicit = Boolean(model)
  const selectedProvider = selection.unknownFlags?.get('magpie-native-provider') ?? binding.providerId
  const intervalMs = Number(selection.unknownFlags?.get('magpie-native-interval-ms') ?? binding.intervalMs)
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(binding.providerId ?? '') || selectedProvider !== binding.providerId ||
      !Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2147483647 ||
      !profileDir || !path.isAbsolute(profileDir) || !binding.profileDir || path.relative(binding.profileDir,profileDir) !== '') {
    if (explicit) stopStartup('configuration_required')
    return {binding}
  }
  const controller = new AbortController()
  const deadline = performance.now() + 5000
  let timer
  const expires = new Promise((_,reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Error()) },5000)
  })
  let provider, snapshot, apiKey
  try {
    snapshot = await Promise.race([expires,(async () => {
      provider = await readNativeProvider(profileDir,binding.providerId,controller.signal)
      apiKey = await readPiCatalogKey(profileDir,controller.signal)
      return discoverPiStartupCatalog({providerId:binding.providerId,apiKey,provider,signal:controller.signal})
    })()])
    if (performance.now() >= deadline) throw Error()
  } catch {
    if (explicit) {
      if (controller.signal.aborted || performance.now() >= deadline) stopStartup('timeout')
      if (!apiKey) stopStartup('configuration_required')
      stopStartup('unavailable')
    }
  } finally {
    clearTimeout(timer)
  }
  if (explicit && !snapshot.models.some(item => item.id === model)) stopStartup('model_missing')
  return {binding:{...binding,intervalMs},provider,snapshot,model,apiKey}
}

export function activateNativeCatalog(pi, {binding,provider,snapshot,model,apiKey}) {
  let previous
  const onState = state => {
    if (state.result === previous) return
    previous = state.result
    // Fixed statuses only. Keep JSON task stdout clean and never print errors,
    // profile contents, endpoint URLs, provider responses or authentication.
    process.stderr.write(`windows_endpoint_pi_catalog: ${state.result}\n`)
  }
  activateNativeExtension(pi,{providerId:binding.providerId,profileDir:binding.profileDir,intervalMs:binding.intervalMs,
    provider,snapshot,model,apiKey,stopStartup,onState})
}
