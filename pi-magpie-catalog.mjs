import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const positive = n => Number.isSafeInteger(n) && n > 0
const envName = value => typeof value === 'string' ? /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(value) : null
function referenced(value, env) {
  const m = envName(value), result = m && env[m[1] || m[2]]
  if (typeof result !== 'string' || !result || /[\r\n]/.test(result)) throw Error('catalog_auth_reference_unavailable')
  return result
}

// SDK export verified against Pi 1.4.0. This one-off reader does not instantiate
// a credential store, write/refresh OAuth, execute a command or copy auth.json.
export async function resolvePiCatalogAuth({ config, providerId, provider, env = process.env, loadSDK }) {
  const sdk = loadSDK ? await loadSDK() : await import(pathToFileURL(createRequire(path.join(config.programs.piPackage, 'package.json')).resolve('@earendil-works/pi-coding-agent')).href)
  if (typeof sdk.readStoredCredential !== 'function') throw Error('catalog_native_auth_reader_unavailable')
  const credential = sdk.readStoredCredential(providerId, path.join(config.piConfigDir, 'auth.json'))
  let key
  if (credential) {
    if (credential.type !== 'api_key' || typeof credential.key !== 'string' || !credential.key || credential.key.startsWith('!')) throw Error('catalog_auth_type_unsupported')
    key = envName(credential.key) ? referenced(credential.key, env) : credential.key
  } else key = referenced(provider.apiKey, env)
  const headers = { Authorization: `Bearer ${key}` }
  for (const [name, ref] of Object.entries(provider.headers ?? {})) headers[name] = referenced(ref, env)
  return headers
}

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

const startupKeyHook = '!cat "${PI_CODING_AGENT_DIR}/private/magpie.key"'
async function readStartupFile(file, limit, signal) {
  signal.throwIfAborted()
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > limit) throw Error('catalog_startup_file_invalid')
  const handle = await open(file,'r')
  try {
    const data = Buffer.alloc(limit+1)
    const { bytesRead } = await handle.read(data)
    signal.throwIfAborted()
    if (bytesRead > limit) throw Error('catalog_startup_file_invalid')
    return data.toString('utf8',0,bytesRead)
  } finally {
    await handle.close()
  }
}

export async function resolvePiStartupCatalogAuth({config:{piConfigDir},provider,signal}) {
  if (provider.apiKey !== startupKeyHook) throw Error('catalog_startup_configuration_required')
  try {
    const key = (await readStartupFile(path.join(piConfigDir,'private','magpie.key'),4096,signal)).trim()
    if (!key || /[\r\n]/.test(key)) throw Error()
    return {Authorization:`Bearer ${key}`}
  } catch {
    throw Error('catalog_startup_auth_unavailable')
  }
}

export async function discoverPiStartupCatalog({providerId,profileDir,provider,signal}, options = {}) {
  try {
    signal.throwIfAborted()
    const { discover } = magpieCatalogBinding(providerId,{
      resolveAuth:resolvePiStartupCatalogAuth, ...options, limits:{bytes:1024*1024,rows:4096},
    })({piConfigDir:profileDir})
    const models = await discover({provider,signal})
    return {models,gaps:discover.gaps}
  } catch (error) {
    if (error.message === 'catalog_startup_configuration_required') throw error
    throw Error('catalog_startup_unavailable')
  }
}

export function magpieCatalogBinding(providerId, { fetchCatalog = fetch, resolveAuth = resolvePiCatalogAuth, limits = undefined } = {}) {
  if (typeof providerId !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(providerId)) throw Error('catalog_provider_invalid')
  return config => {
    const discover = async ({ provider, signal }) => {
      if (!provider || typeof provider.baseUrl !== 'string' || !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(provider.api)) throw Error('catalog_provider_not_configured')
      const url = new URL(provider.baseUrl)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('catalog_url_invalid')
      url.pathname = url.pathname.replace(/\/$/, '') + (url.pathname.replace(/\/$/, '').endsWith('/v1') ? '/models' : '/v1/models')
      const effective = AbortSignal.any([signal, AbortSignal.timeout(15000)])
      const headers = await resolveAuth({ config, providerId, provider, signal: effective })
      effective.throwIfAborted()
      const response = await fetchCatalog(url, { method: 'GET', headers, signal: effective, redirect: 'error' })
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
    return { providerId, discover }
  }
}
