// Loaded by the automatic reference under the selected profile's extensions directory.
import nativeExtension from './pi-magpie-native-extension.mjs'
import { publishTaskPiModels } from './pi-native-catalog-profile.mjs'

export function activateNativeCatalog(pi, binding) {
  let previous
  const onState = state => {
    if (state.result === previous) return
    previous = state.result
    // Fixed statuses only. Keep JSON task stdout clean and never print errors,
    // profile contents, endpoint URLs, provider responses or authentication.
    process.stderr.write(`windows_endpoint_pi_catalog: ${state.result}\n`)
  }
  const publishTaskModels = binding.taskPrivate === true
    ? models => publishTaskPiModels(binding.profileDir, binding.providerId, models)
    : undefined
  nativeExtension(pi,{providerId:binding.providerId,profileDir:binding.profileDir,intervalMs:binding.intervalMs,publishTaskModels,onState})
}
