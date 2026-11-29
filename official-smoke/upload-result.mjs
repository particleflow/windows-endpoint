import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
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

function runFile(exe, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, {
      env, shell: false, windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      if (!error) resolve({ status: 0, stdout })
      else if (!error.killed && !error.signal && Number.isInteger(error.code)) resolve({ status: error.code, stdout })
      else reject(error)
    })
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
}

async function privateFixtureRoot(systemRoot, env) {
  const root = path.join(tmpdir(), `endpoint-upload-result-${randomUUID()}`)
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Set the current user's DACL at creation so every new fixture child inherits it.
  const command = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$root = [Console]::ReadLine()
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::CreateDirectory($root, $acl) | Out-Null
`
  const encoded = Buffer.from(command, 'utf16le').toString('base64')
  const { status } = await runFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], env, `${root}\n`)
  assert.equal(status, 0)
  return root
}

async function smoke(args) {
  let code = 'invalid_bundle'
  let server
  try {
    assert.equal(args.length, 1)
    assert.ok(args[0])
    const exe = path.resolve(args[0], 'transferqueue.exe')
    assert.ok((await stat(exe)).isFile())

    code = 'fixture_setup_failed'
    const systemRoot = process.env.SystemRoot
    const temp = tmpdir()
    const systemEnv = { SystemRoot: systemRoot, PATH: path.join(systemRoot, 'System32'), TMP: temp, TEMP: temp }
    const root = await privateFixtureRoot(systemRoot, systemEnv)
    const source = path.join(root, 'source')
    const config = path.join(root, 'config')
    const state = path.join(root, 'state')
    const payload = Buffer.from('result!')
    const record = closedRecord(source, payload)
    const deliveryId = deliveryIdFor(record)
    const file = path.join(source, ...record.artifact.source_ref.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await mkdir(config)
    await mkdir(state)
    await writeFile(file, payload)

    const fixture = transferFixture(record, deliveryId, payload)
    server = createServer(fixture.handler)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const origin = `http://127.0.0.1:${server.address().port}`
    await writeFile(path.join(config, 'transfer.json'), JSON.stringify({ version: 1, origin, source_root: source }))
    await writeFile(path.join(config, 'device.credential'), 'synthetic-cli-device')
    const env = {
      ...systemEnv,
      HERDR_PLUGIN_CONFIG_DIR: config,
      HERDR_PLUGIN_STATE_DIR: state,
    }
    const run = (action, input) => runFile(exe, ['-action', action], env, input)
    const input = JSON.stringify(record)

    const register = async () => {
      const { status, stdout } = await run('enqueue-result', input)
      assert.equal(status, 0)
      verifyRegistration(stdout, deliveryId)
    }
    const summary = async expected => {
      const { status, stdout } = await run('lifecycle-summary')
      assert.equal(status, 0)
      assert.equal(JSON.parse(stdout).state, expected)
    }

    code = 'registration_failed'
    await register()
    code = 'replay_failed'
    await register()
    code = 'due_summary_failed'
    await summary('due')

    code = 'advance_failed'
    const { stats } = fixture
    for (let attempt = 0; attempt < 120; attempt++) {
      const { status, stdout } = await run('advance-results')
      assert.equal(stats.failures, 0)
      if (status !== 0) {
        // The fixture intentionally withholds the commit reply. The producer
        // can report a transient failure while it waits to resolve that commit.
        assert.equal(status, 1)
        assert.equal(stats.commits, 1)
        assert.equal(stats.resolves, 0)
        const decision = JSON.parse(stdout)
        assert.equal(decision.state, 'waiting')
        assert.equal(decision.error_class, 'transient')
      }
      if (stats.commits && stats.resolves) break
      await delay(250)
    }
    code = 'fixture_evidence_failed'
    const { creates, completes, commits, resolves, failures } = stats
    assert.deepEqual([creates, completes, commits, resolves, failures], [1, 1, 1, 1, 0])
    assert.deepEqual(fixture.snapshot().uploaded, payload)
    code = 'idle_summary_failed'
    await summary('idle')

    return { state: 'packaged_upload_verified', delivery_id: deliveryId, creates, completes, commits, resolves, failures }
  } catch {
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
