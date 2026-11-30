import { lstat, open } from 'node:fs/promises'
import path from 'node:path'

const positive = n => Number.isSafeInteger(n) && n > 0

// Missing metadata does not remove an active model from the Magpie catalog.
// Only explicitly usable metadata is projected here. Pi supplies its native defaults.
export function projectMagpieCatalog(payload) {
  if (!payload || !Array.isArray(payload.data) || payload.has_more === true) throw Error('catalog_response_invalid')
  const models = [], gaps = [], seen = new Set()
  for (const row of payload.data) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)) throw Error('catalog_response_invalid')
    seen.add(row.id)
    const contextWindow = row.context_window ?? row.context_length
    const input = row.modalities?.input
    const model = { id: row.id }
    const missing = []
    if (positive(contextWindow) && (row.context_window === undefined || row.context_length === undefined || row.context_window === row.context_length)) model.contextWindow = contextWindow
    else missing.push('context')
    if (positive(row.max_output_tokens)) model.maxTokens = row.max_output_tokens
    else missing.push('max_output_tokens')
    if (typeof row.reasoning === 'boolean') model.reasoning = row.reasoning
    else missing.push('reasoning')
    if (Array.isArray(input) && input.includes('text') && input.every(value => value === 'text' || value === 'image')) model.input = [...new Set(input)]
    else missing.push('input')
    if (missing.length) gaps.push({ id: row.id, fields: missing })
    models.push(model)
  }
  return { models, gaps }
}

export async function readPiCatalogKey(profileDir, signal) {
  try {
    signal.throwIfAborted()
    const file = path.join(profileDir,'private','magpie.key')
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 4096) throw Error()
    const handle = await open(file,'r')
    try {
      const data = Buffer.alloc(4097)
      const { bytesRead } = await handle.read(data)
      signal.throwIfAborted()
      const key = data.toString('utf8',0,bytesRead).trim()
      if (bytesRead > 4096 || !key || /[\r\n]/.test(key)) throw Error()
      return key
    } finally {
      await handle.close()
    }
  } catch {
    throw Error('catalog_startup_configuration_required')
  }
}

export async function discoverPiStartupCatalog({providerId,apiKey,provider,signal}, options = {}) {
  try {
    signal.throwIfAborted()
    const { discover } = magpieCatalogBinding(providerId,{
      ...options, apiKey, limits:{bytes:1024*1024,rows:4096},
    })
    const models = await discover({provider,signal})
    return {models,gaps:discover.gaps}
  } catch {
    throw Error('catalog_startup_unavailable')
  }
}

export function magpieCatalogBinding(providerId, { apiKey, fetchCatalog = fetch, limits = undefined } = {}) {
  if (typeof providerId !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(providerId)) throw Error('catalog_provider_invalid')
  const discover = async ({ provider, signal }) => {
    if (!provider || typeof provider.baseUrl !== 'string' || !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(provider.api)) throw Error('catalog_provider_not_configured')
    const url = new URL(provider.baseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('catalog_url_invalid')
    url.pathname = url.pathname.replace(/\/$/, '') + (url.pathname.replace(/\/$/, '').endsWith('/v1') ? '/models' : '/v1/models')
    const effective = AbortSignal.any([signal, AbortSignal.timeout(15000)])
    effective.throwIfAborted()
    const response = await fetchCatalog(url, { method: 'GET', headers:{Authorization:`Bearer ${apiKey}`}, signal: effective, redirect: 'error' })
    if (response.status !== 200) { await response.body?.cancel(); throw Error('catalog_unavailable') }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      effective.throwIfAborted()
      bytes += chunk.byteLength
      if (limits && bytes > limits.bytes) throw Error('catalog_response_too_large')
      chunks.push(chunk)
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (limits && Array.isArray(payload?.data) && payload.data.length > limits.rows) throw Error('catalog_too_many_models')
    const projection = projectMagpieCatalog(payload)
    effective.throwIfAborted()
    discover.gaps = projection.gaps
    return projection.models
  }
  return { discover }
}
