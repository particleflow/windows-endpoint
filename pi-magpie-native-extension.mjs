// Loaded by the existing official Pi process through its extension mechanism.
// Only a task-private binding can publish an updated catalog ahead of a subagent spawn.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { magpieCatalogBinding } from './pi-magpie-catalog.mjs'
import { mergePiCatalog } from './pi-catalog-sync.mjs'

export default function (pi, options = {}) {
  pi.registerFlag('magpie-native-provider', { type:'string', default:options.providerId, description:'Refresh this existing Magpie provider in the selected Pi profile, in memory only' })
  pi.registerFlag('magpie-native-interval-ms', { type:'string', default:String(options.intervalMs ?? 60000), description:'In-process catalog refresh interval in milliseconds' })
  let controller, requestController, timer, active, context, providerId, profile
  let published = [], catalogFailure = false
  const registeredModels = []
  const state = { result:'disabled', refreshes:0, metadataGaps:0, learned:0 }
  const report = result => { state.result = result; options.onState?.({...state}) }
  const status = ctx => ({ ...state, pid:process.pid, sessionId:ctx.sessionManager.getSessionId(), model:ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null })
  const notify = ctx => ctx.ui.notify(JSON.stringify({ magpieNativeCatalog:status(ctx) }), 'info')
  async function readProvider() {
    const document = JSON.parse((await readFile(path.join(profile,'models.json'),'utf8')).replace(/^\uFEFF/,''))
    const provider = document.providers?.[providerId]
    if (!provider || !Array.isArray(provider.models)) throw Error('existing_provider_required')
    return provider
  }
  function definitions(provider, ctx) {
    const models = mergePiCatalog({providers:{[providerId]:provider}},providerId,published).providers[providerId].models
    return models.map(definition => {
      const existing = ctx.modelRegistry.find(providerId,definition.id)
      // These are the Pi 1.4 models.json defaults for unspecified fields.
      // They describe local runtime behavior, not Magpie capabilities or prices.
      return { ...existing, ...definition, name:definition.name ?? definition.id,
        api:definition.api ?? provider.api, baseUrl:definition.baseUrl ?? provider.baseUrl,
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
  pi.registerCommand('magpie-native-status', { description:'Show in-memory catalog refresh status', handler:async (_args,ctx) => notify(ctx) })
  pi.registerCommand('magpie-native-refresh', { description:'Refresh only the selected Magpie provider without inference', handler:async (_args,ctx) => { await refresh(ctx); notify(ctx) } })
  pi.registerCommand('magpie-native-cancel', { description:'Cancel the active catalog GET without aborting an agent turn', handler:async (_args,ctx) => { requestController?.abort(); await active; notify(ctx) } })
  pi.on('session_start', async (_event,ctx) => {
    context = ctx
    providerId = pi.getFlag('magpie-native-provider')
    if (!providerId) return
    profile = process.env.PI_CODING_AGENT_DIR
    const intervalMs = Number(pi.getFlag('magpie-native-interval-ms'))
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(providerId) || options.providerId && options.providerId !== providerId || !profile || !path.isAbsolute(profile) || !Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2147483647) {
      report('configuration_required'); return
    }
    if(options.profileDir && (process.platform==='win32'?path.resolve(profile).toLowerCase()!==path.resolve(options.profileDir).toLowerCase():path.resolve(profile)!==path.resolve(options.profileDir))){report('configuration_required');return}
    const initialProvider = await readProvider().catch(() => null)
    if (!initialProvider) { report('configuration_required'); return }
    controller = new AbortController()
    const binding = magpieCatalogBinding(providerId, { resolveAuth:async ({ signal }) => {
      const resolution = await ctx.modelRegistry.getProviderAuth(providerId)
      signal.throwIfAborted()
      if (!resolution?.auth?.apiKey) throw Error('catalog_auth_unavailable')
      const headers = new Headers(resolution.auth.headers)
      if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${resolution.auth.apiKey}`)
      return headers
    } })({piConfigDir:profile})
    async function discover(provider, signal) {
      const snapshot = await binding.discover({provider,signal})
      signal.throwIfAborted()
      published = snapshot
      catalogFailure = false
      state.metadataGaps = binding.discover.gaps.length
      state.learned = snapshot.length
    }
    try { await discover(initialProvider, controller.signal) }
    catch { catalogFailure = true }
    if (controller.signal.aborted) return

    const initialModels = definitions(initialProvider,ctx)
    registeredModels.splice(0, registeredModels.length, ...initialModels)
    pi.registerProvider(providerId, {
      models:registeredModels,
      refreshModels:async refreshContext => {
        const provider = await readProvider()
        if (refreshContext.allowNetwork) {
          const signal = AbortSignal.any([controller.signal,refreshContext.signal])
          try { await discover(provider, signal) }
          catch (error) {
            if (signal.aborted) throw error
            catalogFailure = true
            report('unavailable')
          }
        }
        const models = definitions(provider,ctx)
        registeredModels.splice(0, registeredModels.length, ...models)
        return models
      },
    })
    state.refreshes++
    report(catalogFailure ? 'unavailable' : 'refreshed')
    if (!controller.signal.aborted) { timer = setInterval(() => { void refresh(context) },intervalMs); timer.unref() }
  })
  async function refreshForEntry(ctx) {
    // The active GET may have captured its catalog before this entry began.
    await active
    await refresh(ctx)
  }
  pi.on('before_agent_start', async (_event, ctx) => { await refreshForEntry(ctx) })
  if (options.publishTaskModels) {
    let dispatch = Promise.resolve()
    pi.on('tool_call', (event, ctx) => {
      if (event.toolName !== 'subagent') return
      const prepare = dispatch.then(async () => {
        await refreshForEntry(ctx)
        if (state.result !== 'refreshed') throw Error('catalog_task_directory_unavailable')
        await options.publishTaskModels(published)
      })
      dispatch = prepare.catch(() => {})
      return prepare.then(() => undefined, () => ({block:true,reason:'Magpie catalog unavailable for subagent dispatch'}))
    })
  }
  pi.on('session_shutdown', async () => {
    clearInterval(timer); controller?.abort()
    await active
    published = []
  })
}
