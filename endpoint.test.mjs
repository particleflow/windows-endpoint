import { inspectInstalled } from './installed.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import fsMethods from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { configure, digest, launchPlan, programPaths, main, transferLocations, validateConfig, validateTransferConfiguration, validateDirectory } from './endpoint.mjs'
import { ForegroundHost } from './host.mjs'
import { nativeInstalledFixture } from './test-support/installed-fixture.mjs'
import { stageCandidate, verifyCandidate } from './candidate.mjs'
import { programPackage } from './test-support/program-package.mjs'

// memoh.file-api-base.v3 is the contract both sides now share: the producer
// source's own testdata fixture and this endpoint's copy carry the same vector
// file, and plain HTTP is accepted for every host.
const apiBaseVectorsV3 = JSON.parse(await fs.readFile(new URL('./test-support/api-base-v3.json', import.meta.url)))
assert.equal(apiBaseVectorsV3.contract, 'memoh.file-api-base.v3')
assert.equal(apiBaseVectorsV3.cases.length, 38)

async function json(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value))
}
// Drive-letter aliases are a spelling, not a link. Windows-only; a free letter
// is mounted with subst and released by the same test.
async function aliasDrive(t, base) {
  if (process.platform !== 'win32') return null
  const subst = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/subst.exe')
  const mounted = drive => (spawnSync('cmd', ['/c', 'subst'], { encoding: 'utf8', timeout: 10000 }).stdout || '')
    .split(/\r?\n/).some(line => line.trim().toUpperCase().startsWith(`${drive.toUpperCase()}\\:`))
  for (let code = 90; code >= 68; code--) {
    const drive = String.fromCharCode(code) + ':'
    if (mounted(drive)) continue
    try { await fs.stat(`${drive}\\`); continue } catch {}
    if (spawnSync(subst, [drive, base], { encoding: 'utf8', timeout: 10000 }).status !== 0) continue
    t.after(() => {
      const line = (spawnSync('cmd', ['/c', 'subst'], { encoding: 'utf8', timeout: 10000 }).stdout || '')
        .split(/\r?\n/).find(item => item.trim().toUpperCase().startsWith(`${drive.toUpperCase()}\\:`))
      if (line && line.toLowerCase().includes(base.toLowerCase())) spawnSync(subst, [drive, '/D'], { encoding: 'utf8', timeout: 10000 })
    })
    return drive
  }
  return null
}

test('official Pi launcher resolves the selected release across installation layouts', async t => {
  const f = await nativeInstalledFixture(t)
  const pkg = path.join(f.config.piConfigDir, 'install/releases/1.4.0/node_modules/@earendil-works/pi-coding-agent')
  const bin = path.join(f.config.piConfigDir, 'bin')
  await fs.mkdir(path.dirname(pkg), { recursive: true })
  await fs.rename(f.config.programs.piPackage, pkg)
  await fs.rename(f.config.programs.piBin, bin)
  Object.assign(f.config.programs, { piPackage: pkg, piBin: bin })
  Object.assign(f.p, programPaths(f.config))
  assert.equal((await inspectInstalled(f.config, f.run)).versions.pi, '1.4.0')
  await t.test('package on a different drive letter', { skip: process.platform !== 'win32' }, async t => {
    const drive = await aliasDrive(t, f.config.piConfigDir)
    if (!drive) return t.skip('no free drive letter for a subst alias')
    f.config.programs.piPackage = path.join(`${drive}/`, path.relative(f.config.piConfigDir, pkg))
    Object.assign(f.p, programPaths(f.config))
    assert.notEqual(path.parse(f.p.pi).root, path.parse(f.p.piBin).root)
    assert.equal((await inspectInstalled(f.config, f.run)).versions.pi, '1.4.0')
  })
})

test('a directory spelled through a drive alias is accepted', async t => {
  if (process.platform !== 'win32') return t.skip('Windows drive aliases only')
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint alias ')))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  await fs.mkdir(path.join(base, 'root'))
  const drive = await aliasDrive(t, base)
  if (!drive) return t.skip('no free drive letter for a subst alias')
  const spelled = `${drive}\\root`
  assert.notEqual(await fs.realpath(spelled), spelled)
  await validateDirectory(spelled)
})

test('one installation root has one host lease regardless of path spelling', async t => {
  if (process.platform !== 'win32') return t.skip('Windows drive aliases only')
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'endpoint alias lease ')))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const real = path.join(base, 'root')
  await fs.mkdir(real)
  const drive = await aliasDrive(t, base)
  if (!drive) return t.skip('no free drive letter for a subst alias')
  const alias = `${drive}\\root`
  const first = new ForegroundHost({ root: real })
  try {
    await first.acquireHost()
    await assert.rejects(new ForegroundHost({ root: alias }).acquireHost(), { code: 'endpoint_already_owned' })
  } finally { if (first.release) await first.release() }
  const second = new ForegroundHost({ root: alias })
  await second.acquireHost()
  if (second.release) await second.release()
})

test('configuration has no secret fields and rejects overlapping roots', async t => {
  const { config } = await apiBaseFixture(t)
  assert.throws(() => validateConfig({ ...config, oauthToken: 'secret' }), /unknown_or_missing_field/)
  assert.throws(() => validateConfig({ ...config, sourceRoot: config.piConfigDir }), /component_data_overlap/)
  assert.throws(() => validateConfig({ ...config, sourceRoot: 'relative' }), /absolute_clean_path_required/)
})

test('configure creates references exclusively and never overwrites official files', async t => {
  const f = await nativeInstalledFixture(t)
  const input = path.join(f.base, 'input.json')
  const output = path.join(f.base, 'endpoint.json')
  await json(input, f.config)
  assert.equal((await configure(input, output)).credentialsRead, false)
  await assert.rejects(configure(input, output), e => e.code === 'EEXIST')
  await assert.rejects(configure(input, path.join(f.config.piConfigDir, 'auth.json')), /configuration_location_rejected/)
  assert.equal(await fs.readFile(path.join(f.config.piConfigDir, 'auth.json'), 'utf8'), 'SYNTHETIC UNREAD PI CONFIG')
})

test('staging resumes around inert interrupted copies, is idempotent, preserves data', async t => {
  const f = await nativeInstalledFixture(t)
  const pkg = await programPackage(path.join(f.base, 'candidate'), 'copy', { native: true })
  const dest = path.join(f.base, 'packages')
  await fs.mkdir(dest)
  const pending = path.join(dest, `.pending-${pkg.hash}-interrupted`)
  await fs.mkdir(pending)
  await fs.writeFile(path.join(pending, 'partial'), 'unfinished')
  await fs.writeFile(path.join(f.config.sourceRoot, 'original'), 'KEEP-ORIGINAL')
  await fs.writeFile(path.join(f.config.herdrStateRoot, 'queue'), 'KEEP-UNDELIVERED')
  assert.equal((await stageCandidate(pkg.directory, dest, pkg.hash)).state, 'staged')
  assert.equal((await stageCandidate(pkg.directory, dest, pkg.hash)).state, 'already_staged')
  await verifyCandidate(path.join(dest, pkg.hash), pkg.hash)
  assert.equal(await fs.readFile(path.join(pending, 'partial'), 'utf8'), 'unfinished')
  assert.equal(await fs.readFile(path.join(f.config.sourceRoot, 'original'), 'utf8'), 'KEEP-ORIGINAL')
  assert.equal(await fs.readFile(path.join(f.config.herdrStateRoot, 'queue'), 'utf8'), 'KEEP-UNDELIVERED')
  assert.equal(await fs.readFile(path.join(f.config.piConfigDir, 'auth.json'), 'utf8'), 'SYNTHETIC UNREAD PI CONFIG')
})

for (const fault of ['rename', 'checkpoint', 'copyFile']) {
  test(`staging failure at ${fault} preserves the error and removes the pending copy`, async t => {
    const f = await nativeInstalledFixture(t)
    const pkg = await programPackage(path.join(f.base, 'candidate'), 'copy', { native: true })
    const dest = path.join(f.base, 'packages')
    await fs.mkdir(dest)
    const error = Object.assign(new Error(fault), { code: fault === 'rename' ? 'EPERM' : 'EIO' })
    const fail = () => { throw error }
    if (fault !== 'checkpoint') {
      const mock = t.mock.method(fsMethods, fault, fail)
      syncBuiltinESMExports()
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    }
    const options = fault === 'checkpoint' ? { checkpoint: fail } : {}
    const result = await Promise.allSettled([stageCandidate(pkg.directory, dest, pkg.hash, options)])
    assert.deepEqual({ original: result[0].reason === error, entries: await fs.readdir(dest) }, { original: true, entries: [] })
  })
}

test('corrupt published candidate is never overwritten or repaired', async t => {
  const f = await nativeInstalledFixture(t)
  const pkg = await programPackage(path.join(f.base, 'candidate'), 'copy', { native: true })
  const dest = path.join(f.base, 'packages')
  await fs.mkdir(dest)
  await stageCandidate(pkg.directory, dest, pkg.hash)
  await fs.writeFile(path.join(dest, pkg.hash, 'host.mjs'), 'corrupted')
  await assert.rejects(stageCandidate(pkg.directory, dest, pkg.hash), /candidate_payload_changed/)
  assert.equal(await fs.readFile(path.join(dest, pkg.hash, 'host.mjs'), 'utf8'), 'corrupted')
})

test('plan uses explicit binaries and an isolated PATH, no task/transport worker', async t => {
  const f = await nativeInstalledFixture(t)
  const plan = launchPlan(f.config)
  assert.equal(plan.commands.length, 2)
  assert.deepEqual(plan.commands[0].args, ['--session', f.config.session, 'server'])
  assert.equal(plan.commands[1].args[1], 'run')
  for (const cmd of plan.commands) assert.ok(path.isAbsolute(cmd.file))
  assert.ok(plan.environment.PATH.startsWith(path.dirname(f.config.programs.node)))
  assert.ok(!plan.environment.PATH.includes('/usr/local/bin'))
  assert.equal(plan.environment.XDG_STATE_HOME, path.dirname(f.config.herdrStateRoot))
})

test('CLI rejects duplicate diagnostic options', async () => {
  await assert.rejects(main(['doctor', '--config', 'a', '--config', 'b']), /invalid_arguments/)
})

test('CLI diagnostics use bounded codes and a failing exit status', () => {
  const cli = fileURLToPath(new URL('./endpoint.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, 'doctor', '--config', 'PRIVATE-NAS-TOKEN'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  const output = JSON.parse(result.stderr)
  assert.match(output.details.frame, /^endpoint\.mjs:\d+$/)
  assert.deepEqual(output, { error: 'operation_failed', details: {code:'ENOENT', syscall:'lstat', name:'Error', frame:output.details.frame} })
  assert.ok(!result.stderr.includes('PRIVATE-NAS-TOKEN'))
})

test('transfer preflight accepts matching configuration without a credential file', async t => {
  const f = await apiBaseFixture(t), { config, state } = transferLocations(f.config)
  await fs.mkdir(config, { recursive: true }); await fs.mkdir(state, { recursive: true })
  const file = path.join(config, 'transfer.json')
  await json(file, { version: 1, origin: 'https://other.example.test', source_root: f.config.sourceRoot })
  await assert.rejects(validateTransferConfiguration(f.config), /transfer_configuration_mismatch/)
  await json(file, { version: 1, origin: f.config.transfer.nasOrigin, source_root: f.config.sourceRoot })
  await validateTransferConfiguration(f.config)
  assert.deepEqual(await fs.readdir(config), ['transfer.json'])
})

async function apiBaseFixture(t) {
  const f = await nativeInstalledFixture(t)
  f.config.transfer = { pluginRoot: path.join(f.base, 'existing-plugin'), nasOrigin: 'https://nas.example.test' }
  return { ...f, setBase(value) { f.config.transfer.nasOrigin = value } }
}

test(`native adopts all shared API base vectors without normalization`, async t => {
  const f = await apiBaseFixture(t)
  for (const vector of apiBaseVectorsV3.cases) await t.test(vector.name, () => {
    f.setBase(vector.input)
    const before = JSON.stringify(f.config)
    if (vector.accepted) {
      assert.equal(validateConfig(f.config), f.config)
      assert.equal(transferLocations(f.config).origin, vector.input)
    } else assert.throws(() => validateConfig(f.config), { code: 'api_base_invalid' })
    assert.equal(JSON.stringify(f.config), before)
  })
})
test(`native API base retains bounded unambiguous parsing`, async t => {
  const f = await apiBaseFixture(t)
  for (const base of ['https://@nas.example.test/api', 'https://nas.example.test/\tapi', 'https://nas.example.test/☃', `https://nas.example.test/${'x'.repeat(2048)}`,
    'http://nas.example.test/api/../other', 'http://203.0.113.10:0/api', 'Http://198.51.100.5/api', 'http://198.51.100.5/api/../other']) {
    f.setBase(base)
    assert.throws(() => validateConfig(f.config), { code: 'api_base_invalid' })
  }
})
test(`native API base preflight preserves exact producer config binding and existing journal bytes`, async t => {
  const f = await apiBaseFixture(t), base = 'https://NAS.example.test:443/memoh/api'
  f.setBase(base)
  const locations = transferLocations(f.config)
  for (const dir of [locations.config, locations.state]) await fs.mkdir(dir, { recursive: true })
  const file = path.join(locations.config, 'transfer.json'), journal = path.join(locations.state, 'existing-journal')
  const raw = Buffer.from(`${JSON.stringify({ source_root: f.config.sourceRoot, origin: base, version: 1 }, null, 2)}\r\n`)
  const evidence = Buffer.from('OPAQUE EXISTING JOURNAL; PREFLIGHT MUST NOT REWRITE')
  await fs.writeFile(file, raw); await fs.writeFile(journal, evidence)
  const binding = await digest(file)
  await validateTransferConfiguration(f.config)
  const input = path.join(f.base, 'api-input.json'), output = path.join(f.base, 'api-configured.json')
  await json(input, f.config); await configure(input, output)
  assert.equal(transferLocations(validateConfig(f.config)).origin, base)
  // Equivalent URL spellings are still different persisted bindings. A new
  // endpoint reference must not silently rewrite an existing producer queue.
  for (const changed of [base.slice(0, -1), 'https://nas.example.test/memoh/api', 'https://nas.example.test']) {
    f.setBase(changed)
    await assert.rejects(validateTransferConfiguration(f.config), { code: 'transfer_configuration_mismatch' })
    assert.equal(await digest(file), binding)
    assert.deepEqual(await fs.readFile(file), raw)
    assert.deepEqual(await fs.readFile(journal), evidence)
  }
  f.setBase(base)
  await validateTransferConfiguration(f.config)
  assert.equal(await digest(file), binding)
})
