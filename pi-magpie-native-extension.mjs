// Loaded by the existing official Pi process through its extension mechanism.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { magpieCatalogBinding } from './pi-magpie-catalog.mjs'
import { mergePiCatalog } from './pi-catalog-sync.mjs'

export async function readNativeProvider(profile, providerId, signal) {
  const document = JSON.parse((await readFile(path.join(profile,'models.json'),{encoding:'utf8',signal})).replace(/^\uFEFF/,''))
  const provider = document.providers?.[providerId]
  if (!provider || !Array.isArray(provider.models)) throw Error('existing_provider_required')
  return provider
}

export function activateNativeExtension(pi, options) {
  const { providerId, profileDir, intervalMs, provider, snapshot, model } = options
  pi.registerFlag('magpie-native-provider', { type:'string', default:providerId, description:'Refresh this existing Magpie provider in the selected Pi profile, in memory only' })
  pi.registerFlag('magpie-native-interval-ms', { type:'string', default:String(intervalMs), description:'In-process catalog refresh interval in milliseconds' })
  let controller, requestController, timer, active, context, registration
  let published = snapshot?.models ?? provider?.models ?? []
  let catalogFailure = !snapshot, firstEntry = Boolean(model)
  const state = { result:'disabled', refreshes:0, metadataGaps:snapshot?.gaps.length ?? 0, learned:snapshot?.models.length ?? 0 }
  const report = result => { state.result = result; options.onState?.({...state}) }
  const status = ctx => ({ ...state, pid:process.pid, sessionId:ctx.sessionManager.getSessionId(), model:ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null })
  const notify = ctx => ctx.ui.notify(JSON.stringify({ magpieNativeCatalog:status(ctx) }), 'info')

  function definitions(currentProvider) {
    const models = mergePiCatalog({providers:{[providerId]:currentProvider}},providerId,published).providers[providerId].models
    return models.map(definition => {
      const existing = context?.modelRegistry.find(providerId,definition.id)
      // These are the Pi 1.4 models.json defaults for unspecified fields.
      // They describe local runtime behavior, not Magpie capabilities or prices.
      return { ...existing, ...definition, name:definition.name ?? definition.id,
        api:definition.api ?? currentProvider.api, baseUrl:definition.baseUrl ?? currentProvider.baseUrl,
        input:definition.input ?? ['text'], reasoning:definition.reasoning ?? false,
        contextWindow:definition.contextWindow ?? 128000, maxTokens:definition.maxTokens ?? 16384,
        cost:definition.cost ?? {input:0,output:0,cacheRead:0,cacheWrite:0} }
    })
  }
  async function refresh(ctx) {
    if (active) return active
    if (!controller || controller.signal.aborted) return
    requestController = new AbortController()
    active = (async () => {
      const result = await ctx.modelRegistry.refresh({ providers:[providerId], allowNetwork:true, signal:AbortSignal.any([controller.signal,requestController.signal]) })
      state.refreshes++
      report(result.aborted ? 'cancelled' : result.errors.size || catalogFailure ? 'unavailable' : 'refreshed')
    })().catch(() => { report(controller.signal.aborted || requestController.signal.aborted ? 'cancelled' : 'unavailable') }).finally(() => { active = null; requestController = null })
    return active
  }

  if (provider) {
    const binding = magpieCatalogBinding(providerId, { resolveAuth:async ({ signal }) => {
      const resolution = await context.modelRegistry.getProviderAuth(providerId)
      signal.throwIfAborted()
      if (!resolution?.auth?.apiKey) throw Error('catalog_auth_unavailable')
      const headers = new Headers(resolution.auth.headers)
      if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${resolution.auth.apiKey}`)
      return headers
    } })({piConfigDir:profileDir})
    try {
      const registeredModels = definitions(provider)
      registration = {
        models:registeredModels,
        refreshModels:async refreshContext => {
          // Pi can request a local refresh as part of registering the provider.
          if (!controller) return registeredModels
          const signal = AbortSignal.any([controller.signal,refreshContext.signal])
          const currentProvider = await readNativeProvider(profileDir,providerId,signal)
          if (refreshContext.allowNetwork) {
            try {
              const discovered = await binding.discover({provider:currentProvider,signal})
              signal.throwIfAborted()
              published = discovered
              catalogFailure = false
              state.metadataGaps = binding.discover.gaps.length
              state.learned = discovered.length
            } catch (error) {
              if (signal.aborted) throw error
              catalogFailure = true
              report('unavailable')
            }
          }
          const models = definitions(currentProvider)
          registeredModels.splice(0, registeredModels.length, ...models)
          return models
        },
      }
      pi.registerProvider(providerId,registration)
    } catch {
      if (model) options.stopStartup('registration_failed')
      report('unavailable')
      return
    }
  }

  pi.registerCommand('magpie-native-status', { description:'Show in-memory catalog refresh status', handler:async (_args,ctx) => notify(ctx) })
  pi.registerCommand('magpie-native-refresh', { description:'Refresh only the selected Magpie provider without inference', handler:async (_args,ctx) => { await refresh(ctx); notify(ctx) } })
  pi.registerCommand('magpie-native-cancel', { description:'Cancel the active catalog GET without aborting an agent turn', handler:async (_args,ctx) => { requestController?.abort(); await active; notify(ctx) } })
  pi.on('session_start', (_event,ctx) => {
    if (model && ctx.modelRegistry.getRegisteredProviderConfig(providerId)?.refreshModels !== registration?.refreshModels) options.stopStartup('registration_failed')
    if (model && (ctx.model?.provider !== providerId || ctx.model.id !== model)) options.stopStartup('model_mismatch')
    context = ctx
    if (!provider) { report('configuration_required'); return }
    controller = new AbortController()
    if (snapshot) state.refreshes++
    report(catalogFailure ? 'unavailable' : 'refreshed')
    timer = setInterval(() => { void refresh(context) },intervalMs)
    timer.unref()
  })
  async function refreshForEntry(ctx) {
    // The active GET may have captured its catalog before this entry began.
    await active
    await refresh(ctx)
  }
  pi.on('before_agent_start', async (_event, ctx) => {
    if (firstEntry) { firstEntry = false; return }
    await refreshForEntry(ctx)
  })
  pi.on('session_shutdown', async () => {
    clearInterval(timer); controller?.abort()
    await active
    published = []
  })
}
