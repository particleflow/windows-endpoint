// Reconcile the managed provider against one authoritative Magpie snapshot.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function mergePiCatalog(document, providerId, discovered) {
  if (!isObject(document?.providers) || typeof providerId !== 'string' || !providerId || !Array.isArray(discovered)) {
    throw Error('invalid_catalog_input')
  }
  const provider = document.providers[providerId]
  if (!isObject(provider) || !Array.isArray(provider.models)) throw Error('provider_not_configured')

  const configured = new Map()
  for (const model of provider.models) {
    if (!isObject(model) || typeof model.id !== 'string' || !model.id || configured.has(model.id)) {
      throw Error('invalid_existing_models')
    }
    configured.set(model.id, model)
  }

  const seen = new Set()
  const models = discovered.map(model => {
    if (!isObject(model) || typeof model.id !== 'string' || !model.id || seen.has(model.id)) {
      throw Error('invalid_discovered_models')
    }
    seen.add(model.id)
    return { ...model, ...configured.get(model.id) }
  })
  return { ...document, providers: { ...document.providers, [providerId]: { ...provider, models } } }
}
