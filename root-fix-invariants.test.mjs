import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { EndpointLifecycle, NativeDriver, StateStore, acquireLeases } from './lifecycle.mjs'
import { ForegroundHost, readHostStatus, runForeground } from './host.mjs'
import { NativeRuntimeConnector } from './native-connector.mjs'
import { validateInstalledConfiguration } from './installed.mjs'
import { captureSessionContinuation } from './session-continuation.mjs'
import { deploymentReferences } from './deployment.mjs'
import { aclChildProcessOptions } from './test-support/pi-catalog-acl.mjs'

function makeNativeConfig(root, overrides = {}) {
  return {
    schema: 3,
    deviceId: '11111111-1111-4111-8111-111111111111',
    runtimeId: '11111111-1111-4111-8111-111111111111',
    instanceId: 'fixture-instance',
    session: 'fixture-session',
    sourceRoot: path.join(root, 'workspace'),
    herdrConfigRoot: path.join(root, 'herdr-cfg', 'herdr'),
    herdrStateRoot: path.join(root, 'herdr-state', 'herdr'),
    piConfigDir: path.join(root, 'pi-config'),
    programs: {
      node: process.execPath,
      herdr: path.join(root, 'bin', 'herdr.exe'),
      piPackage: path.join(root, 'pi-pkg'),
      piBin: path.join(root, 'pi-bin'),
      gitRoot: path.join(root, 'git'),
      connectorPackage: path.join(root, 'connector-pkg'),
    },
    connector: { kind: 'memoh-runtime', enrollmentFile: path.join(root, 'enrollment.json') },
    ...overrides,
  }
}

async function seedHerdrTree(root, config, sessionJson = null) {
  for (const dir of [
    config.sourceRoot,
    config.herdrConfigRoot,
    config.herdrStateRoot,
    config.piConfigDir,
    path.dirname(config.programs.herdr),
    config.programs.piPackage,
    config.programs.piBin,
    config.programs.gitRoot,
    config.programs.connectorPackage,
    path.join(config.herdrConfigRoot, 'sessions', config.session),
  ]) {
    await fs.mkdir(dir, { recursive: true })
  }
  await fs.writeFile(path.join(config.herdrConfigRoot, 'config.toml'), 'onboarding = false\n')
  await fs.writeFile(config.programs.herdr, 'MZ')
  await fs.writeFile(config.connector.enrollmentFile, '{"token":"fixture"}\n')
  if (sessionJson !== null) {
    await fs.writeFile(
      path.join(config.herdrConfigRoot, 'sessions', config.session, 'session.json'),
      JSON.stringify(sessionJson),
    )
  }
}

function makeFakeLifecycle(directory, overrides = {}) {
  const alive = new Set()
  const calls = []
  let pingResult = { running: true, version: '0.9.5', endpoint_compatible: true }
  const driver = {
    herdrVersion: '0.9.5',
    status: { state: 'online', lastError: null },
    validate: async () => { calls.push('validate') },
    hostStatus: async () => (typeof pingResult === 'function' ? await pingResult() : pingResult),
    ownedHostStatus: async () => (typeof pingResult === 'function' ? await pingResult() : pingResult),
    alive: c => alive.has(c),
    connectorStatus: async () => driver.status,
    start: async c => { calls.push(`start:${c}`); alive.add(c) },
    waitReady: async c => { calls.push(`ready:${c}`) },
    stop: async c => { calls.push(`stop:${c}`); alive.delete(c) },
    recoverConnector: async () => { calls.push('recover:connector'); alive.delete('connector') },
    reclaimOrphanHerdr: async () => { calls.push('reclaim:herdr') },
    ...overrides.driver,
  }
  const store = new StateStore(directory, 'fixture-device')
  const delays = []
  const create = extra => new EndpointLifecycle({
    driver,
    store,
    acquire: () => acquireLeases([`test:${directory}`], directory),
    clock: () => 1_700_000_000_000,
    delay: async ms => { delays.push(ms) },
    ...overrides.lifecycle,
    ...extra,
  })
  return { driver, store, alive, calls, delays, create, setPing: fn => { pingResult = fn } }
}

test('invariant: ordinary saved session without stored sessionContinuation passes startup validation; agent-bearing session still fails closed', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-sess-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = makeNativeConfig(root)
  const ordinarySession = { version: 3, workspaces: [{ id: 'w1', tabs: [{ panes: { p1: { cwd: config.sourceRoot } } }] }] }
  await seedHerdrTree(root, config, ordinarySession)

  // Missing sessionContinuation on ordinary session must succeed.
  await validateInstalledConfiguration(config, { sessionContinuation: null })

  // Existing sessionContinuation with mismatched binding must still reject.
  const validCp = await captureSessionContinuation(config)
  await assert.rejects(
    validateInstalledConfiguration(config, { sessionContinuation: { ...validCp, binding: '0'.repeat(64) } }),
    { code: 'session_data_identity_changed' },
  )

  // Non-ordinary session (agent_name present) must fail closed without altering session.json.
  const agentSession = {
    version: 3,
    workspaces: [{ id: 'w1', tabs: [{ panes: { p1: { cwd: config.sourceRoot, agent_name: 'pi', agent_session: 's1' } } }] }],
  }
  const sessionPath = path.join(config.herdrConfigRoot, 'sessions', config.session, 'session.json')
  const rawAgent = JSON.stringify(agentSession)
  await fs.writeFile(sessionPath, rawAgent)
  await assert.rejects(
    validateInstalledConfiguration(config, { sessionContinuation: null }),
    { code: 'existing_herdr_session_requires_handoff' },
  )
  assert.equal(await fs.readFile(sessionPath, 'utf8'), rawAgent)
})

test('invariant: 1-2 ping failures cause zero attention/rebuild; 3 consecutive failures trigger in-place rebuild with fixed 5s delay and >105 restarts never corrupt journal', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-rec-')))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const f = makeFakeLifecycle(dir)
  let failPings = 0
  f.setPing(async () => {
    if (failPings > 0) {
      failPings--
      throw new Error('pipe_timeout')
    }
    return { running: true, version: '0.9.5', endpoint_compatible: true }
  })

  const lc = f.create()
  await lc.start()
  try {
    // 2 transient failures -> recover cleanly on 3rd tick without rebuild or attention
    failPings = 2
    await lc.tick()
    assert.equal(lc.snapshot().phase, 'running')
    assert.equal(lc.snapshot().attention, null)
    await lc.tick()
    assert.equal(lc.snapshot().phase, 'running')
    assert.equal(lc.snapshot().attention, null)
    await lc.tick()
    assert.equal(lc.snapshot().phase, 'running')
    assert.equal(f.delays.length, 0, '2 transient ping misses must not rebuild')

    // 3 consecutive failures -> rebuild with fixed 5000ms backoff
    failPings = 3
    await lc.tick()
    await lc.tick()
    await lc.tick()
    assert.equal(lc.snapshot().phase, 'running')
    assert.equal(lc.snapshot().attention, null)
    const finishRecovery = async () => {
      for (let beat = 0; lc.rebuildTarget && beat < 40; beat++) await lc.tick()
      assert.equal(lc.rebuildTarget, null)
    }
    await finishRecovery()
    assert.deepEqual(f.delays, [5000])

    // >105 component crashes must keep recovering at fixed 5000ms without hitting 100-item journal limit
    for (let i = 0; i < 105; i++) {
      f.alive.delete('herdr')
      await lc.tick()
      await finishRecovery()
    }
    assert.equal(lc.snapshot().phase, 'running')
    assert.equal(lc.snapshot().attention, null)
    assert.equal(f.delays.length, 106)
    assert.ok(f.delays.every(ms => ms === 5000), 'every recovery delay must stay fixed at 5000ms')
    const saved = await f.store.load()
    assert.deepEqual(saved.restarts, [], 'restarts array must not grow unbounded')
  } finally {
    await lc.stop()
  }
})

test('invariant: NativeRuntimeConnector allows immediate rebuild after ungraceful exit (no native_cleanup_unknown / component_previous_cleanup_unknown lock)', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-conn-')))
  const entry = path.join(root, 'cli.mjs')
  const enrollmentFile = path.join(root, 'runtime.json')
  await fs.writeFile(enrollmentFile, '{"token":"fixture"}\n')
  await fs.writeFile(path.join(root, 'endpoint-host-api.mjs'), `
    export class RuntimeSession { constructor() {} }
    export const formatCLIError = e => e.message
    export function runCLI() { return import('./cli.mjs').then(() => process.exitCode || 0) }
  `)
  await fs.writeFile(entry, `
    process.stdout.write('connected\\n')
    const t = setInterval(() => {}, 1000)
    process.once('SIGTERM', () => { clearInterval(t); process.exit(0) })
  `)
  const conn = new NativeRuntimeConnector({
    node: process.execPath,
    entry,
    enrollmentFile,
    cwd: root,
    env: { ...process.env },
    deviceId: 'd1',
    runtimeId: 'r1',
    version: '0.22.0',
  })
  t.after(async () => {
    if (conn.record && !conn.record.closed) { conn.record.process.kill(); await conn.record.done }
    await fs.rm(root, { recursive: true, force: true })
  })

  await conn.start()
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && conn.status()?.state !== 'online') await sleep(20)
  assert.equal(conn.status()?.state, 'online')

  // Kill abruptly without emitting official "stopped" line
  conn.record.process.kill('SIGKILL')
  await conn.record.done
  assert.notEqual(conn.status()?.lastError, 'native_cleanup_unknown')

  // Must be able to start a replacement immediately
  await conn.start()
  const deadline2 = Date.now() + 5000
  while (Date.now() < deadline2 && conn.status()?.state !== 'online') await sleep(20)
  assert.equal(conn.status()?.state, 'online')
})

test('invariant: stdin EOF does not stop foreground host, stale host-status stays cached', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-eof-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const deviceId = randomUUID()
  const cfg = deploymentReferences(root, {
    manifestSha256: 'a'.repeat(64),
    nasOrigin: 'https://nas.example.test',
    deviceId,
    runtimeId: deviceId,
    instanceId: 'fixture-inst',
    session: 'default',
  })
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  await fs.writeFile(path.join(root, 'config/endpoint.json'), JSON.stringify(cfg))

  const input = new PassThrough()
  const output = new PassThrough()
  const emitted = []
  output.on('data', chunk => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) emitted.push(JSON.parse(line))
    }
  })

  const runPromise = runForeground({
    root,
    input,
    output,
    tickMs: 50,
    createTestRuntime: async ({ stateDirectory }) => {
      const f = makeFakeLifecycle(stateDirectory)
      return f.create({ store: new StateStore(stateDirectory, deviceId) })
    },
  })
  t.after(async () => {
    if (!input.writableEnded) input.write('{"action":"stop"}\n')
    process.emit('SIGTERM')
    await Promise.race([runPromise, sleep(500)])
  })

  // Wait until running
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !emitted.some(s => s.phase === 'running')) await sleep(20)
  assert.ok(emitted.some(s => s.phase === 'running'))

  // Close stdin (EOF): host MUST remain running, not exit
  let exited = false
  runPromise.then(() => { exited = true })
  input.end()
  await sleep(200)
  assert.equal(exited, false, 'stdin EOF must not stop the host')

  // Verify readHostStatus returns cached even when updatedAt is >5s old
  const statusFile = path.join(root, 'data/endpoint/host-status.json')
  const raw = JSON.parse(await fs.readFile(statusFile, 'utf8'))
  raw.updatedAt = Date.now() - 60_000
  await fs.writeFile(statusFile, `${JSON.stringify(raw)}\n`)
  const observed = await readHostStatus(root)
  assert.equal(observed.observation, 'cached')

  process.emit('SIGTERM')
  const code = await runPromise
  assert.equal(code, 0)
})

async function runningStatusFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-lock-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const deviceId = randomUUID()
  const cfg = deploymentReferences(root, {
    manifestSha256: 'a'.repeat(64),
    nasOrigin: 'https://nas.example.test',
    deviceId,
    runtimeId: deviceId,
    instanceId: 'fixture-inst',
    session: 'default',
  })
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  await fs.writeFile(path.join(root, 'config/endpoint.json'), JSON.stringify(cfg))

  const input = new PassThrough()
  const output = new PassThrough()
  const emitted = []
  output.on('data', chunk => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) emitted.push(JSON.parse(line))
    }
  })

  const runPromise = runForeground({
    root,
    input,
    output,
    tickMs: 50,
    createTestRuntime: async ({ stateDirectory }) => {
      const f = makeFakeLifecycle(stateDirectory)
      return f.create({ store: new StateStore(stateDirectory, deviceId) })
    },
  })
  const statusFile = path.join(root, 'data/endpoint/host-status.json')
  t.after(async () => {
    await fs.rm(statusFile, { recursive: true, force: true }).catch(() => {})
    if (!input.writableEnded) input.write('{"action":"stop"}\n')
    process.emit('SIGTERM')
    await Promise.race([runPromise, sleep(500)])
  })

  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !emitted.some(s => s.phase === 'running')) await sleep(20)
  assert.ok(emitted.some(s => s.phase === 'running'))

  return {root, input, statusFile, runPromise}
}

if (process.platform === 'win32') test('invariant: host-status write failure (EPERM/EBUSY) never stops the host and cleans up stray .tmp', async t => {
  const {root, input, statusFile, runPromise} = await runningStatusFixture(t)
  const last = await readHostStatus(root)
  // Change control state while publication is blocked, forcing a rename attempt.
  let unlock
  const locker = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','Read');try{[Console]::WriteLine('locked');[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}"], {env:{...process.env,LOCK_FILE:statusFile},windowsHide:true})
  const closed = once(locker, 'exit')
  try {
    await Promise.race([once(locker.stdout,'data'),closed.then(()=>{throw Error('lock failed')})])
    unlock = async () => { locker.stdin.end('\n'); await closed }
    t.after(() => { if (locker.exitCode === null) locker.kill() })
  } catch (error) { locker.kill(); throw error }
  const replacement = path.join(root, 'data/endpoint/lock-probe.tmp')
  await fs.writeFile(replacement, '')
  await assert.rejects(fs.rename(replacement, statusFile), {syscall:'rename', code:'EPERM'})
  await fs.unlink(replacement)
  input.emit('end')

  let exited = false
  runPromise.then(() => { exited = true })
  await sleep(250)
  assert.equal(exited, false, 'transient host-status write error must not stop the host')
  const log = await fs.readFile(path.join(root,'logs/endpoint-host',last.runId+'.jsonl'),'utf8')
  assert.ok(log.split('\n').filter(Boolean).some(line=>JSON.parse(line).event==='status_write_skipped'))
  assert.equal((await readHostStatus(root)).observation,'cached')
  await unlock()
  const until = Date.now() + 5000
  while ((await readHostStatus(root)).control !== 'stdin_closed') {
    assert.ok(Date.now() < until, 'status publication deadline'); await sleep(25)
  }
  const files = await fs.readdir(path.join(root, 'data/endpoint'))
  assert.equal(files.some(f => f.startsWith('.host-status-')), false, 'failed publish must clean up .tmp file')
  input.write('{"action":"stop"}\n')
  const code = await runPromise
  assert.equal(code, 0)
})

if (process.platform === 'win32') test('invariant: host retries status publication after temporary file creation fails', async t => {
  const {root, input, statusFile, runPromise} = await runningStatusFixture(t)
  const directory = path.dirname(statusFile), probe = path.join(directory, 'create-probe')
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  function acl(command, saved = '') {
    return execFileSync(powershell, ['-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop';$dir=$env:STATUS_DIR;$acl=Get-Acl -LiteralPath $dir;" + command],
      { ...aclChildProcessOptions(powershell, { ...process.env, STATUS_DIR: directory, SAVED_DACL: saved }), encoding: 'utf8' }).trim()
  }
  const saved = acl("$acl.GetSecurityDescriptorSddlForm('Access')")
  let restored = false
  const restore = () => {
    if (restored) return
    acl("$acl.SetSecurityDescriptorSddlForm($env:SAVED_DACL,'Access');Set-Acl -LiteralPath $dir -AclObject $acl", saved)
    // Restoring the DACL can normalize its control flags without changing the ACEs.
    const accessEntries = sddl => sddl.match(/\(.*$/)?.[0] ?? ''
    assert.equal(accessEntries(acl("$acl.GetSecurityDescriptorSddlForm('Access')")), accessEntries(saved))
    restored = true
  }
  t.after(restore)
  async function waitFor(check) {
    const until = Date.now() + 5000
    while (!(await check())) { assert.ok(Date.now() < until, 'status publication deadline'); await sleep(25) }
  }
  let exited = false
  runPromise.then(() => { exited = true })
  try {
    // The first runtime tick publishes the connection state once; let that publication land before denying file creation.
    await waitFor(async () => (await readHostStatus(root)).connection !== 'unverified')
    acl("$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User;$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'CreateFiles','None','None','Deny');$acl.AddAccessRule($rule);Set-Acl -LiteralPath $dir -AclObject $acl")
    await assert.rejects(fs.writeFile(probe, '', {flag:'wx'}), error => ['EPERM', 'EACCES'].includes(error.code))
    const original = await fs.readFile(statusFile), last = JSON.parse(original)
    assert.equal(last.control, 'stdin_open')
    const log = path.join(root, 'logs/endpoint-host', last.runId + '.jsonl')
    const offset = (await fs.stat(log)).size
    input.emit('end')
    await waitFor(async () => (await fs.readFile(log)).subarray(offset).toString().includes('"event":"status_write_skipped"'))
    assert.equal(exited, false)
    assert.deepEqual(await fs.readFile(statusFile), original)
    assert.equal((await fs.readdir(directory)).some(name => /^\.host-status-.*\.tmp$/.test(name)), false)
    const cached = await readHostStatus(root)
    assert.equal(cached.observation, 'cached'); assert.equal(cached.control, last.control)
    restore()
    await fs.writeFile(probe, '', {flag:'wx'})
    await waitFor(async () => (await readHostStatus(root)).control === 'stdin_closed')
    assert.equal((await readHostStatus(root)).runId, last.runId)
  } finally { restore() }
  input.write('{"action":"stop"}\n')
  assert.equal(await runPromise, 0)
})

test('invariant negative: handoff, maintenance marker, and corrupt lifecycle.json remain fail-closed', async t => {
  for (const kind of ['handoff', 'profile-switch-pending.json', 'pi-native-catalog-pending.json', 'producer-upgrade-pending.json', 'corrupt_lifecycle']) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `ep-inv-neg-${kind}-`)))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const deviceId = randomUUID()
    const cfg = deploymentReferences(root, {
      manifestSha256: 'a'.repeat(64),
      nasOrigin: 'https://nas.example.test',
      deviceId,
      runtimeId: deviceId,
      instanceId: 'fixture-inst',
      session: 'default',
    })
    await fs.mkdir(path.join(root, 'config'), { recursive: true })
    await fs.mkdir(path.join(root, 'data/endpoint'), { recursive: true })
    await fs.writeFile(path.join(root, 'config/endpoint.json'), JSON.stringify(cfg))
    if (kind.endsWith('.json')) {
      await fs.writeFile(path.join(root, 'data/endpoint', kind), '{}')
    } else if (kind === 'corrupt_lifecycle') {
      await fs.writeFile(path.join(root, 'data/endpoint/lifecycle.json'), '{NOT_JSON')
    } else if (kind === 'handoff') {
      const reqId = randomUUID()
      const payload = {
        schema: 1,
        request_id: reqId,
        host: { run_id: randomUUID(), root_sha256: 'a'.repeat(64), program_sha256: 'b'.repeat(64), configuration_sha256: 'c'.repeat(64) },
        native: { device_id: deviceId, runtime_id: deviceId, instance_id: 'fixture-inst', session: 'default', herdr_pid: 1, herdr_generation: '1:1', connector_pid: 2, connector_nonce: 'n' },
        gate: { connection_id: randomUUID(), device_id: deviceId, instance_id: 'fixture-inst', request_id: randomUUID(), revision: '1', paused: true, scope: 'owner_connection_instance' },
        operations: [],
      }
      await fs.writeFile(path.join(root, 'data/endpoint/lifecycle.json'), JSON.stringify({
        schema: 2,
        identity: deviceId,
        phase: 'stopped',
        restarts: [],
        attention: null,
        handoff: { schema: 1, request_id: reqId, payload_sha256: (await import('./handoff.mjs')).handoffPayload(payload).sha256, payload, state: 'recorded_unverified' },
      }))
    }
    const store = new StateStore(path.join(root, 'data/endpoint'), deviceId)
    const host = new ForegroundHost({
      root,
      createTestRuntime: async () => makeFakeLifecycle(store.directory).create({ store }),
    })
    const file = path.join(root, 'data/endpoint', kind.endsWith('.json') ? kind : 'lifecycle.json')
    const original = await fs.readFile(file)
    try {
      await host.start()
      assert.equal(host.snapshot().phase, 'running')
      if (kind.endsWith('.json') || kind === 'corrupt_lifecycle') {
        const codes = {'profile-switch-pending.json':'host_profile_switch_recovery_required','pi-native-catalog-pending.json':'host_pi_catalog_recovery_required','producer-upgrade-pending.json':'host_producer_recovery_required',corrupt_lifecycle:'lifecycle_state_unreadable'}
        assert.equal(host.snapshot().attention, codes[kind])
        assert.deepEqual(await fs.readFile(file), original)
      } else assert.deepEqual((await store.load()).handoff, JSON.parse(original).handoff)
    } finally { if (host.release) await host.stop() }
  }
})

test('invariant: NativeDriver pings Herdr directly via node:net named pipe', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ep-inv-orphan-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = makeNativeConfig(root)
  await seedHerdrTree(root, config, null)

  // Start a mock Herdr named-pipe server at the exact marker path
  const marker = path.join(config.herdrConfigRoot, 'sessions', config.session, 'herdr.sock')
  const pipeAddr = process.platform === 'win32' ? `\\\\.\\pipe\\${marker}` : marker
  let serverOpen = true
  const server = net.createServer(socket => {
    let buf = ''
    socket.on('data', chunk => {
      buf += chunk.toString('utf8')
      if (buf.includes('\n')) {
        const req = JSON.parse(buf.split('\n')[0])
        socket.end(`${JSON.stringify({ id: req.id, result: { type: 'pong', version: '0.9.5', protocol: 1, capabilities: { endpoint_protocol_generation: 1 } } })}\n`)
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipeAddr, resolve)
  })
  t.after(() => new Promise(resolve => (serverOpen ? server.close(() => resolve()) : resolve())))

  const driver = new NativeDriver(config)
  const status = await driver.hostStatus()
  assert.equal(status.running,true); assert.equal(status.version,'0.9.5')
})
