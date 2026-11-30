import test from 'node:test'
import assert from 'node:assert/strict'
import { mergePiCatalog } from './pi-catalog-sync.mjs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

const fixture = () => ({ providers: { magpie: { baseUrl: 'https://example.invalid/v1', models: [{ id: 'existing', contextWindow: 10, custom: true }], modelOverrides: { existing: { reasoning: false } } }, other: { models: [{ id: 'untouched' }] } }, extra: { value: true } })
const added = { id: 'new', contextWindow: 1000, maxTokens: 100, reasoning: false, input: ['text'] }

test('retains active models and user overrides, and removes absent models', () => {
  const old = fixture()
  const next = mergePiCatalog(old, 'magpie', [{ ...added, id: 'existing', contextWindow: 999 }, added, { id: 'unknown' }])
  assert.deepEqual(next.providers.magpie.models, [{...added,...old.providers.magpie.models[0]}, added, {id:'unknown'}])
  assert.deepEqual(next.providers.magpie.modelOverrides, old.providers.magpie.modelOverrides)
  assert.deepEqual(next.providers.other, old.providers.other)
  assert.deepEqual(old, fixture())
  assert.deepEqual(mergePiCatalog(next, 'magpie', [added]).providers.magpie.models, [added])
})

test('projection rejects malformed or duplicate metadata without mutating the original', () => {
  const original=fixture(),raw=JSON.stringify(original)
  assert.throws(()=>mergePiCatalog(original,'magpie',[added,added]))
  assert.throws(()=>mergePiCatalog(original,'missing',[added]))
  assert.throws(()=>mergePiCatalog({...original,providers:{magpie:{models:[{id:'same'},{id:'same'}]}}},'magpie',[]))
  assert.equal(JSON.stringify(original),raw)
})

async function startupFixture(t, serve) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pi-startup-sync-')))
  const server = http.createServer(serve)
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(async () => {
    server.close(); server.closeAllConnections()
    await fs.rm(root,{recursive:true,force:true})
  })
  const profileDir = path.join(root,'profile')
  await fs.mkdir(path.join(profileDir,'private'),{recursive:true})
  await fs.writeFile(path.join(profileDir,'private','magpie.key'),'synthetic-sync-key')
  await fs.writeFile(path.join(profileDir,'models.json'),JSON.stringify({providers:{magpie:{
    api:'openai-completions',baseUrl:`http://${server.address().address}:${server.address().port}/v1`,
    apiKey:'!cat "${PI_CODING_AGENT_DIR}/private/magpie.key"',models:[{id:'existing',name:'Keep name'}],
  }}}))
  return profileDir
}

const bindingFor = profileDir => ({profileDir,providerId:'magpie',intervalMs:60000})
const entryUrl = new URL('./pi-magpie-native-profile-entry.mjs',import.meta.url).href

test('factory registers the startup snapshot before session_start and the first agent entry does not refresh', async t => {
  let requests = 0
  const profileDir = await startupFixture(t,(req,res) => {
    requests++
    assert.equal(req.headers.authorization,'Bearer synthetic-sync-key')
    res.end(JSON.stringify({data:[{id:'existing'},{id:'new/nested-model'}]}))
  })
  const {prepareNativeCatalog,activateNativeCatalog} = await import(entryUrl)
  const prepared = await prepareNativeCatalog(bindingFor(profileDir),{provider:'magpie',model:'new/nested-model'},profileDir)
  const events = new Map(), calls = []
  let registered
  const pi = {registerFlag(){},registerCommand(){},on:(event,handler) => events.set(event,handler),registerProvider(id,config){
    registered = config
    assert.equal(id,'magpie')
    assert.equal(config.apiKey,undefined)
    assert.equal(config.models[0].name,'Keep name')
    assert.equal(config.models[1].id,'new/nested-model')
    calls.push('register')
  }}
  const ctx = {model:{provider:'magpie',id:'new/nested-model'},modelRegistry:{getRegisteredProviderConfig:()=>registered,async refresh(){calls.push('refresh');return {errors:new Map()}}}}
  activateNativeCatalog(pi,prepared)
  assert.deepEqual(calls,['register'])
  await events.get('session_start')({},ctx)
  await events.get('before_agent_start')({},ctx)
  assert.deepEqual(calls,['register'])
  assert.equal(requests,1)
  await events.get('before_agent_start')({},ctx)
  assert.deepEqual(calls,['register','refresh'])
  await events.get('session_shutdown')()
})

test('Windows startup accepts the same profile with a differently cased drive letter', {skip:process.platform !== 'win32'}, async t => {
  const profileDir = await startupFixture(t,(_req,res) => res.end(JSON.stringify({data:[{id:'existing'}]})))
  assert.match(profileDir,/^[A-Za-z]:/)
  const first = profileDir[0]
  const alternate = (first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase()) + profileDir.slice(1)
  const {prepareNativeCatalog} = await import(entryUrl)
  const prepared = await prepareNativeCatalog(bindingFor(profileDir),{provider:'magpie',model:'existing'},alternate)
  assert.equal(prepared.snapshot.models[0].id,'existing')
})

for (const kind of ['missing','wrong','registration','ignored','unauthorized','malformed','oversize','excess','timeout','unknown-hook']) {
  test(`explicit startup hard exits with a fixed code on ${kind}`, {timeout:9000}, async t => {
    let requests = 0
    const profileDir = await startupFixture(t,(_req,res) => {
      requests++
      if (kind === 'timeout') return
      if (kind === 'unauthorized') return res.writeHead(401).end('synthetic-sync-key')
      if (kind === 'malformed') return res.end('synthetic-sync-key')
      if (kind === 'oversize') return res.end(' '.repeat(2*1024*1024))
      if (kind === 'excess') return res.end(JSON.stringify({data:Array.from({length:5000},(_,id)=>({id:String(id)}))}))
      res.end(JSON.stringify({data:[{id:'new/nested-model'}]}))
    })
    const marker = path.join(profileDir,'hook-ran')
    if (kind === 'unknown-hook') {
      const modelsFile = path.join(profileDir,'models.json')
      const models = JSON.parse(await fs.readFile(modelsFile,'utf8'))
      models.providers.magpie.apiKey = `!node -e "require('node:fs').writeFileSync(process.argv[1],'ran')" "${marker}"`
      await fs.writeFile(modelsFile,JSON.stringify(models))
    }
    const entry = `
      import {prepareNativeCatalog,activateNativeCatalog} from ${JSON.stringify(entryUrl)};
      const prepared = await prepareNativeCatalog(${JSON.stringify(bindingFor(profileDir))},${JSON.stringify({provider:'magpie',model:kind==='missing'?'absent':'new/nested-model'})},${JSON.stringify(profileDir)});
      const events = new Map();
      let config;
      activateNativeCatalog({registerFlag(){},registerCommand(){},on:(key,handler)=>events.set(key,handler),registerProvider(_id,value){if (${kind==='registration'}) throw Error('synthetic-sync-key'); config=value}},prepared);
      await events.get('session_start')({}, {model:{provider:'magpie',id:${JSON.stringify(kind==='wrong'?'different':'new/nested-model')}},modelRegistry:{getRegisteredProviderConfig:()=>${kind==='ignored'?'undefined':'config'}}});
      console.log('unexpected startup');
    `
    const started = performance.now()
    const child = spawn(process.execPath,['--input-type=module','--eval',entry],{stdio:['ignore','pipe','pipe']})
    t.after(() => { if (child.exitCode === null) child.kill() })
    let stdout = '', stderr = ''
    child.stdout.on('data',chunk => { stdout += chunk })
    child.stderr.on('data',chunk => { stderr += chunk })
    const [code] = await once(child,'close')
    assert.equal(code,2)
    assert.equal(stdout,'')
    const reason = {missing:'model_missing',wrong:'model_mismatch',registration:'registration_failed',ignored:'registration_failed',timeout:'timeout','unknown-hook':'configuration_required'}[kind] ?? 'unavailable'
    assert.equal(stderr,`windows_endpoint_pi_catalog: startup_${reason}\n`)
    assert.equal(requests,kind === 'unknown-hook' ? 0 : 1)
    if (kind === 'unknown-hook') await assert.rejects(fs.access(marker),{code:'ENOENT'})
    if (kind === 'timeout') assert.ok(performance.now()-started < 5600)
  })
}
