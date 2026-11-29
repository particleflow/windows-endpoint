import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transferFixture } from './nas-fixture.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const identity = number => `10000000-0000-4000-8000-00000000000${number}`

export function closedRecord(sourceRoot, payload) {
  const botId = identity(2)
  return {
    version: 1,
    task: {
      operation_id: identity(1),
      bot_id: botId,
      user_id: identity(3),
      session_id: identity(4),
      target_id: identity(5),
      run_id: 'fixture-run',
      attempt: 'a'.repeat(32),
      generation: 'b'.repeat(32),
      root_hash: sha(sourceRoot.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '')),
    },
    artifact: { source_ref: `${botId}/fixture-project/2026-01-01/result.txt`, mime: 'text/plain' },
    closed: true,
    sha256: sha(payload),
    size_bytes: payload.length,
  }
}

export function deliveryIdFor({ task, artifact }) {
  return sha(JSON.stringify({
    Operation: task.operation_id,
    Attempt: task.attempt,
    Generation: task.generation,
    Source: artifact.source_ref,
  }))
}

export function verifyRegistration(output, deliveryId) {
  try {
    assert.deepEqual(JSON.parse(output), {
      delivery_id: deliveryId,
      phase: 'queued',
      offset: 0,
      admitted: false,
      registered: true,
      associated: false,
      association_state: 'idle',
    })
    return
  } catch {
    // Reject malformed output using the same fixed code as a mismatched result.
  }
  throw new Error('registration_invalid')
}

const stderrCategories = [
  ['target_not_fresh_or_contained', /fixture target not fresh or not contained/i],
  ['descriptor_conversion_failed', /fixture descriptor failed/i],
  ['directory_creation_failed', /fresh fixture directory failed/i],
  ['file_creation_failed', /fresh fixture file failed/i],
  ['type_or_module_load_failed', /Add-Type|CompilerErrors|TypeNotFound|CouldNotAutoloadMatchingModule|Import-Module|could not (?:load|be loaded)/i],
  ['command_or_script_not_found', /CommandNotFoundException|is not recognized|does not exist.+\.ps1|argument.+-File.+does not exist/i],
  ['input_read_failed', /Get-Content|ConvertFrom-Json|GetFullPath|PathNotFound/i],
]

function summarizeStderr(stderr) {
  const counts = {}
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.trim()) continue
    let category
    try {
      const { privateFixtureStage: stage, state } = JSON.parse(line)
      if (['compile', 'read_input', 'create'].includes(stage) && ['started', 'completed'].includes(state)) {
        category = `${stage}_${state}`
      }
    } catch { /* Non-JSON diagnostics are classified by fixed patterns below. */ }
    category ??= stderrCategories.find(([, pattern]) => pattern.test(line))?.[0] ?? 'other'
    counts[category] = (counts[category] ?? 0) + 1
  }
  return counts
}

function summarizeProducerStdout(stdout) {
  const fields = {}
  let decision
  try { decision = JSON.parse(stdout) }
  catch { return fields }
  for (const key of ['state', 'error_class', 'phase', 'error_code', 'code']) {
    const value = decision?.[key]
    if (typeof value === 'string' && /^[a-z_]{0,64}$/.test(value)) fields[key] = value
  }
  return fields
}

class SmokeFailure extends Error {
  constructor(code, { status, stderr = '', stdout, stdoutBytes } = {}) {
    super(code)
    this.code = code
    this.details = { stderr: summarizeStderr(stderr) }
    if (Number.isInteger(status)) this.details.exitCode = status
    if (Number.isInteger(status) && status !== 0 && stdoutBytes !== undefined) {
      this.details.stdout = summarizeProducerStdout(stdout)
      this.details.stdout_bytes = stdoutBytes
    }
  }
}

function runFile(exe, args, env, input, stage, producer = false) {
  return new Promise((resolve, reject) => {
    let stdinFailed = false
    const child = execFile(exe, args, {
      env, shell: false, windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024,
      encoding: producer ? 'buffer' : 'utf8',
    }, (error, stdout, stderr) => {
      const result = {
        status: error ? error.code : 0,
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        stdoutBytes: producer ? stdout.length : undefined,
      }
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new SmokeFailure(`${stage}_output_limit`, result))
      else if (error?.killed) reject(new SmokeFailure(`${stage}_timeout`, result))
      else if (error?.signal) reject(new SmokeFailure(`${stage}_signaled`, result))
      else if (error && !Number.isInteger(error.code)) reject(new SmokeFailure(`${stage}_launch_failed`, result))
      else if (!error && stdinFailed) reject(new SmokeFailure(`${stage}_stdin_failed`, result))
      else resolve(result)
    })
    child.stdin.on('error', () => { stdinFailed = true })
    child.stdin.end(input)
  })
}

async function createPrivateFixture(systemRoot, root, items) {
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const input = path.join(root, `endpoint-upload-input-${randomUUID()}.json`)
  try {
    await writeFile(input, JSON.stringify({ root, items }), { flag: 'wx' })
  } catch {
    throw new SmokeFailure('private_fixture_input_write_failed')
  }
  let failure
  try {
    const result = await runFile(powershell, ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('./private-fixture.ps1', import.meta.url)), '-InputFile', input], undefined, undefined, 'private_fixture')
    if (result.status !== 0) failure = new SmokeFailure('private_fixture_failed', result)
  } catch (error) {
    failure = error
  }
  try { await rm(input) }
  catch { failure ??= new SmokeFailure('private_fixture_input_cleanup_failed') }
  if (failure) throw failure
}

function pathFacts(given) {
  let real
  try { real = realpathSync.native(given) }
  catch { /* Report the failed lookup without logging a path or an OS error. */ }
  return {
    absolute: path.isAbsolute(given),
    trailing_backslash: given.endsWith('\\'),
    has_forward_slash: given.includes('/'),
    realpath_ok: real !== undefined,
    exact_match: given === real,
    case_insensitive_match: given.toLowerCase() === real?.toLowerCase(),
    given_chars: given.length,
    real_chars: real?.length ?? 0,
  }
}

async function smoke(args) {
  let code = 'invalid_bundle'
  let server
  try {
    assert.equal(args.length, 1)
    assert.ok(args[0])
    const exe = path.resolve(args[0], 'transferqueue.exe')
    assert.ok((await stat(exe)).isFile())

    code = 'fixture_environment_failed'
    const systemRoot = process.env.SystemRoot
    const temp = tmpdir()
    const systemEnv = { SystemRoot: systemRoot, PATH: path.join(systemRoot, 'System32'), TMP: temp, TEMP: temp }
    const fixtureBase = process.env.RUNNER_TEMP || temp
    const root = path.join(fixtureBase, `endpoint upload result ${randomUUID()}`)
    const source = path.join(root, 'source')
    const config = path.join(root, 'config')
    const state = path.join(root, 'state')
    const payload = Buffer.from('result!')
    const record = closedRecord(source, payload)
    const deliveryId = deliveryIdFor(record)
    const file = path.join(source, ...record.artifact.source_ref.split('/'))

    code = 'fixture_protocol_setup_failed'
    const fixture = transferFixture(record, deliveryId, payload)
    server = createServer(fixture.handler)
    code = 'fixture_loopback_listen_failed'
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const origin = `http://127.0.0.1:${server.address().port}`
    code = 'private_fixture_unexpected_failure'
    await createPrivateFixture(systemRoot, fixtureBase, [
      { kind: 'directory', path: root },
      { kind: 'directory', path: config },
      { kind: 'directory', path: state },
      { kind: 'file', path: path.join(config, 'transfer.json'), content: JSON.stringify({ version: 1, origin, source_root: source }) },
      { kind: 'file', path: path.join(config, 'device.credential'), content: 'synthetic-cli-device' },
    ])
    code = 'fixture_source_directory_failed'
    await mkdir(path.dirname(file), { recursive: true })
    code = 'fixture_source_write_failed'
    await writeFile(file, payload)
    const env = {
      ...systemEnv,
      HERDR_PLUGIN_CONFIG_DIR: config,
      HERDR_PLUGIN_STATE_DIR: state,
    }
    const run = (action, input) => runFile(exe, ['-action', action], env, input, `producer_${action.replaceAll('-', '_')}`, true)
    console.log(JSON.stringify({ state: 'packaged_upload_path_facts', config: pathFacts(config), state_dir: pathFacts(state) }))
    code = 'probe_failed'
    const probe = await run('probe')
    if (probe.status !== 0) throw new SmokeFailure('probe_exit_failed', probe)
    console.log(JSON.stringify({
      state: 'packaged_upload_probe', exitCode: probe.status,
      stdout: summarizeProducerStdout(probe.stdout), stdout_bytes: probe.stdoutBytes,
    }))
    const input = JSON.stringify(record)

    const register = async stage => {
      const result = await run('enqueue-result', input)
      if (result.status !== 0) throw new SmokeFailure(`${stage}_exit_failed`, result)
      try { verifyRegistration(result.stdout, deliveryId) }
      catch { throw new SmokeFailure(`${stage}_invalid`, result) }
    }
    const summary = async expected => {
      const result = await run('lifecycle-summary')
      if (result.status !== 0) throw new SmokeFailure(`${expected}_summary_exit_failed`, result)
      try { assert.equal(JSON.parse(result.stdout).state, expected) }
      catch { throw new SmokeFailure(`${expected}_summary_invalid`, result) }
    }

    code = 'registration_failed'
    await register('registration')
    code = 'replay_failed'
    await register('replay')
    code = 'due_summary_failed'
    await summary('due')

    const { stats } = fixture
    for (let attempt = 0; attempt < 120; attempt++) {
      code = 'advance_failed'
      const result = await run('advance-results')
      const { status, stdout } = result
      code = 'advance_fixture_request_invalid'
      if (status !== 0 && stats.failures !== 0) throw new SmokeFailure(code, result)
      assert.equal(stats.failures, 0)
      if (status !== 0) {
        // The fixture intentionally withholds the commit reply. The producer
        // can report a transient failure while it waits to resolve that commit.
        if (status !== 1) throw new SmokeFailure('advance_exit_failed', result)
        code = 'advance_commit_state_invalid'
        if (stats.commits !== 1 || stats.resolves !== 0) throw new SmokeFailure(code, result)
        try {
          const decision = JSON.parse(stdout)
          assert.equal(decision.state, 'waiting')
          assert.equal(decision.error_class, 'transient')
        } catch {
          throw new SmokeFailure('advance_decision_invalid', result)
        }
      }
      if (stats.commits && stats.resolves) break
      await delay(250)
    }
    code = 'fixture_evidence_counts_invalid'
    const { creates, completes, commits, resolves, failures } = stats
    assert.deepEqual([creates, completes, commits, resolves, failures], [1, 1, 1, 1, 0])
    code = 'fixture_uploaded_bytes_invalid'
    assert.deepEqual(fixture.snapshot().uploaded, payload)
    code = 'idle_summary_failed'
    await summary('idle')

    return { state: 'packaged_upload_verified', delivery_id: deliveryId, creates, completes, commits, resolves, failures }
  } catch (error) {
    if (error instanceof SmokeFailure) {
      return { state: 'packaged_upload_failed', code: error.code, stage: code, ...error.details }
    }
    return { state: 'packaged_upload_failed', code }
  } finally {
    if (server?.listening) {
      await new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await smoke(process.argv.slice(2))
  if (result.state === 'packaged_upload_verified') {
    console.log(JSON.stringify(result))
  } else {
    console.error(JSON.stringify(result))
    process.exitCode = 2
  }
}
