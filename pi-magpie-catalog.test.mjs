import test from 'node:test'
import assert from 'node:assert/strict'
import { projectMagpieCatalog, magpieCatalogBinding, readPiCatalogKey } from './pi-magpie-catalog.mjs'
import { mergePiCatalog } from './pi-catalog-sync.mjs'
import { hostMain } from './host.mjs'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Sanitized values reported by the sole onsite reader for Magpie 1.1739.
// Wire fields follow modelObject's documented context/max-output/modalities
// contract; no catalog IDs or defaults live in production code.
const rows = [
  ['group/deepseek4.1flash',1048576,393216,['text','image']],
  ['siliconflow/Qwen/Qwen3.8-27B',262144,32768,['text','image']],
  ['codex/gpt-6.1-sol',500000,128000,['text','image']],
  ['codex/gpt-6-astra',272000,128000,['text','image']],
  ['codex/gpt-6.1-terra',500000,128000,['text','image']],
  ['cursor/grok-4.7@500k',500000,undefined,['text','image']],
  ...['opus','sonnet','haiku'].flatMap(name => [
    [`cursor/claude-${name}-5-5@300k`,300000,undefined,['text','image']],
    [`cursor/claude-${name}-5-5@1m`,1000000,undefined,['text','image']],
  ]),
  ['zcode/GLM-5.3',1000000,128000,['text']],
  ['zcode/GLM-5.3-Flash',1000000,128000,['text','image']],
].map(([id,context,max,input]) => ({ id, context_window:context, context_length:context, ...(max === undefined ? {} : {max_output_tokens:max}), reasoning:true, modalities:{input} }))

test('observed 14-row metadata projects every active model and identifies seven unknown outputs', () => {
  const result = projectMagpieCatalog({data: rows})
  assert.equal(rows.length,14); assert.equal(result.models.length,14); assert.equal(result.gaps.length,7)
  assert.ok(result.gaps.every(g => g.fields.join() === 'max_output_tokens'))
  assert.equal(result.models.find(m => m.id === rows[0].id).maxTokens,393216)
  const original = {providers:{approved:{models:[{id:rows[5].id,maxTokens:77,user:'preserve'}]}}}
  const next = mergePiCatalog(original,'approved',result.models)
  assert.deepEqual(next.providers.approved.models[5],{...result.models[5],...original.providers.approved.models[0]})
  assert.deepEqual(next.providers.approved.models.map(m=>m.id),rows.map(m=>m.id))
})
test('ambiguous, incomplete or paged metadata never supplies guessed capabilities', () => {
  const base = rows[0]
  for (const [row, field, gap] of [[{...base,context_length:1},'contextWindow','context'],[{...base,reasoning:undefined},'reasoning','reasoning'],[{...base,modalities:undefined},'input','input']]) {
    const result = projectMagpieCatalog({data:[row]})
    assert.deepEqual(result.models.map(m=>m.id),[base.id])
    assert.equal(Object.hasOwn(result.models[0],field),false)
    assert.deepEqual(result.gaps,[{id:base.id,fields:[gap]}])
  }
  assert.throws(() => projectMagpieCatalog({data:[base,base]}))
  assert.throws(() => projectMagpieCatalog({data:[],has_more:true}))
})
test('production binding uses exactly one bounded GET with the in-memory key and records deferred fields', async () => {
  let calls=0
  const binding=magpieCatalogBinding('approved',{apiKey:'synthetic',fetchCatalog:async (url,options) => {
    calls++; assert.equal(url.href,'https://approved.example/prefix/v1/models'); assert.equal(options.method,'GET'); assert.equal(options.redirect,'error')
    assert.equal(options.headers.Authorization,'Bearer synthetic')
    return new Response(JSON.stringify({data:rows}))
  }})
  const models=await binding.discover({provider:{api:'openai-completions',baseUrl:'https://approved.example/prefix/v1'},signal:new AbortController().signal})
  assert.equal(models.length,14); assert.equal(binding.discover.gaps.length,7); assert.equal(calls,1)
})
test('startup reads the trimmed key without modifying its file', async t => {
  const piConfigDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pi-startup-auth-')))
  t.after(() => fs.rm(piConfigDir,{recursive:true,force:true}))
  const keyFile = path.join(piConfigDir,'private','magpie.key')
  await fs.mkdir(path.dirname(keyFile))
  const original = '  synthetic-startup-key\r\n'
  await fs.writeFile(keyFile,original)
  assert.equal(await readPiCatalogKey(piConfigDir,new AbortController().signal),'synthetic-startup-key')
  assert.equal(await fs.readFile(keyFile,'utf8'),original)
})

test('startup discovery bounds the response stream and row count without changing projection', async () => {
  const {discoverPiStartupCatalog} = await import('./pi-magpie-catalog.mjs')
  const input = {providerId:'approved',apiKey:'synthetic',provider:{api:'openai-completions',baseUrl:'https://example.test/v1'},signal:new AbortController().signal}
  const discover = body => discoverPiStartupCatalog(input,{
    fetchCatalog:async () => new Response(body),
  })
  assert.deepEqual(await discover(JSON.stringify({data:rows})),projectMagpieCatalog({data:rows}))
  await assert.rejects(discover(' '.repeat(2*1024*1024)),{message:'catalog_startup_unavailable'})
  await assert.rejects(discover(JSON.stringify({data:Array.from({length:5000},(_,id)=>({id:String(id)}))})),{message:'catalog_startup_unavailable'})
  await assert.rejects(discover('{'),{message:'catalog_startup_unavailable'})
  const aborted = AbortSignal.abort(Error('synthetic-abort-secret'))
  await assert.rejects(discoverPiStartupCatalog({...input,signal:aborted}),{message:'catalog_startup_unavailable'})
})

test('CLI rejects provider flags on observer status and malformed enablement', async () => {
  await assert.rejects(hostMain(['status','--root','/unused','--pi-catalog-provider','approved']),{code:'host_arguments_invalid'})
  await assert.rejects(hostMain(['run','--root','/unused','--pi-catalog-provider','../wrong']),{code:'host_arguments_invalid'})
})
test('CLI accepts explicit enablement without inventing a runtime or profile', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pi-cli-')))
  t.after(() => fs.rm(root,{recursive:true,force:true}))
  const result = spawnSync(process.execPath,[fileURLToPath(new URL('./endpoint.mjs',import.meta.url)),'host','run','--root',root,'--pi-catalog-provider','approved'],{input:'{"action":"stop"}\n',encoding:'utf8',timeout:10000})
  assert.equal(result.status,0)
  assert.equal(result.stderr,'')
  assert.equal((await fs.readdir(root)).includes('pi'),false)
  assert.equal(result.stdout.includes('host_arguments_invalid'),false)
})
