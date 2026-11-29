# Foreground host

This is a runnable local host entry in the existing endpoint, not an installed
Windows service or a qualified product bundle. It owns a single foreground
process, observes configuration and writes bounded diagnostics.
Release qualification and production connection authorization remain separate.
The public CLI cannot enable synthetic components or override verification.

## Run and observe

Use an existing, absolute directory as `DIR`. The host rejects linked
directory ancestors. With an approved Node executable, run:

```sh
node endpoint.mjs host run --root DIR
```

The existing Windows bootstrap also forwards these arguments:

```powershell
& ./endpoint.ps1 -NodePath $ApprovedNodePath -NodeSha256 $ApprovedNodeSha256 host run --root $EndpointRoot
```

The bootstrap verifies the supplied Node hash and clears Node injection variables.
It does not install Node or change PowerShell policy. The direct Node command is
the development entry and assumes the caller controls that runtime/environment.

While stdin is open, each command
is one JSON line:

```json
{"action":"status"}
{"action":"stop"}
```

The host discards unknown actions and oversized input lines and records observer errors without echoing input. SIGINT, SIGTERM and an explicit stop request a drain. EOF closes the input stream. For maintenance, run `node endpoint.mjs deploy stop --root DIR`. The command waits for the host lease and prints the ledger phase and attention. See [maintenance stop](deployment-transactions.md#maintenance-stop) for request timing, retry and clock limits.
There is no HTTP/TCP command server, remote command execution, service registration
or scheduled task. A second host for the same root fails with
`endpoint_already_owned` without replacing the first host's observation.

From another process, read the last snapshot:

```sh
node endpoint.mjs host status --root DIR
```

This command does not probe a PID or prove liveness. It labels the disk snapshot
`cached`.
Even a fresh snapshot always has `ready:false`, `desktop:unavailable`,
`agent:unavailable_unqualified` and `transferAutomaticRecovery:false`.
`control` records the observed stdin state (`stdin_open` or `stdin_closed`);
older schema-1 snapshots report `unverified`. Like the phase/PID, this cached field
does not prove that a control channel is still reachable.

Use the existing `endpoint.ps1` in a visible foreground PowerShell session and
keep that session open. It inherits stdin/stdout/stderr and returns the actual
Node exit code; it does not detach a process or install a service. After it returns,
retain `$LASTEXITCODE` in that same session. A temporary caller that closes its
pipes or discards its process result can still lose its own exit evidence.
EOF closes stdin control. The maintenance stop command remains available.

## One root and explicit unavailable states

The host creates only its data/log directories; it never creates credentials or
fills in identity/configuration values. It reads `config/endpoint.json` and checks
schema-3 references for current execution. The following table records only the
legacy schema-1 layout needed to interpret original saved paths; configure and
deployment writers no longer generate or activate it:

| Location | Purpose |
| --- | --- |
| `config/endpoint.json` | User-supplied component references and existing identities |
| `config/herdr`, `config/agenvo` | Existing official component configuration |
| `config/herdr/plugins/config/memoh.delivery` | Existing transfer plugin configuration |
| `data/exports`, `data/herdr`, `data/pi` | Source exports and official state |
| `data/herdr/plugins/memoh.delivery` | Existing producer journal, never rewritten by the host |
| `data/endpoint/lifecycle.json` | Reused coordinator attention/phase journal |
| `data/endpoint/host-status.json` | Atomic, schema-checked host observation |
| `logs/endpoint-host/<run-id>.jsonl` | State-change log for one run |

Use `packaging/endpoint.native-runtime.example.json` for schema 3 and the existing
installation entry. It references official programs and the existing native
Runtime enrollment without copying profiles or credentials. The old schema-1
and schema-2 input shapes remain decodable for original metadata/history, but
runtime requests, commands and launch plans return `legacy_execution_retired`.
They cannot be used to activate an old connector. Historical configuration
location checks still reject silently relocating original state.

For historical schema-2 metadata,
only the endpoint's own configuration, lifecycle/status journal and host logs use
this root. Official programs, original component configuration, source exports and
the existing transfer journal remain at their explicitly referenced locations.
Those references must not overlap the host's config/data/log directories; the
component data/program separation checks also remain in force. Do not copy user
configuration or historical sessions into another layout to bypass retirement.
Reference acceptance does not grant ownership of an external process or permission
to resume a historical task.
`configure --from FILE --root DIR` accepts complete schema-3 references only,
saves their existing paths unchanged and checks that they do not overlap the
host-owned config/data/log directories. Schema 1/2 writes are refused before
any picker, package mapping or output access. `deploy status` can still read
their saved selection records without enabling recovery or execution.

Missing or invalid configuration is observable while the host runs. The host keeps the first valid configuration for the rest of the run. Edits take effect on the next start. Missing bundles and runtime requests leave the affected components unavailable. The official Runtime reports authentication and connection state.

`phase` describes the host process. `componentLifecycle` describes its coordinator.
Before acquiring the foreground host lease, the launcher attempts the existing
maintenance transactions once. Pending markers left by those transactions are
reported in the running status and log. They do not defer component startup or
writes to host status and the lifecycle journal. The next deployment command
owns reconciliation and may refuse if its recorded evidence has changed.

Environmental errors during inspection or publication are recorded once per consecutive occurrence.
The log includes the error class, code, syscall and first package-relative file and line.
A log write failure sets the status log field to `write_failed`.
Snapshots and log events exclude configured addresses, identities, paths, credential
contents, arbitrary component output and task payloads. State-change logs continue through the run. The host attempts an atomic status update without reading the previous projection. If the write fails, the host continues reporting through its foreground output.

The run log records `stopTrigger` for an explicit command, maintenance request, signal or terminating fault. A `foreground_result` records
the controlled return code before closing the log, separately from the launcher's
actual OS exit code. An unexpected JavaScript process exit while the log is open
records `process_exit`, its exit code and an allowlisted exception type/origin.
This observer does not intercept the exception, release ownership or restart work.

Owned component diagnostics contain PID, observed exit code/signal, process-error
flag, stderr byte count and a fixed classification where supported. One previous
generation per component is retained so replacement cannot erase its exit summary.
Herdr/legacy stderr is deliberately `unclassified_stderr`: arbitrary child text,
error messages/stacks, arguments, environment, addresses and credentials are not
copied to the host log. These summaries are diagnostic evidence, never stop or
replay authority. Windows TerminateProcess, SIGKILL, power loss and an unwritable
log cannot guarantee a final record. Missing final evidence remains unknown;
this patch cannot reconstruct an earlier launcher's discarded output/ExitCode.
Logs and status remain in the existing host root, created by the foreground
account under that root's current permissions. Read them using the same authorized
identity; the endpoint does not impersonate another user, change ACLs or provide an
alternate privileged reader. An OS access denial still blocks that observation
and cannot be treated as permission to restart, clear the journal or take ownership.

## Connector disconnect observation

The owned connector record now also carries `disconnect` and `closeCode` beside
the existing `lastError`. Both are fixed machine codes derived from the official
Runtime's own bounded status line, never its raw text:

| `disconnect` | Official text it matches |
| --- | --- |
| `handshake_closed` | `WebSocket closed during handshake` |
| `closed_before_open` | `closed before the connection was established` |
| `dns_failure` | `getaddrinfo`, `ENOTFOUND`, `EAI_AGAIN` |
| `refused` | `ECONNREFUSED` |
| `reset` | `ECONNRESET`, `connection reset` |
| `timeout` | `ETIMEDOUT`, handshake timeout |
| `hangup` | `socket hang up` |
| `frame_invalid` | `Invalid WebSocket frame` |
| `upgrade_rejected` | `Unexpected server response` |
| `session_closed` | `runtime connection closed` |
| `unclassified` | any other disconnect text |

`closeCode` is a number only when the official text states one. The bundled
WebSocket client does not forward its close code or reason through the bridge, so
the endpoint does not substitute `1006`: a peer close frame and the official
Runtime watchdog's own `terminate()` both surface as the exact text
`runtime connection closed`, and inventing `1006` would erase that distinction.
`session_closed` is therefore neutral, not an attribution.

The last observed cause survives a reconnect; a bare `stopped` never erases it.
These fields are diagnostic only. They do not change reconnect policy, restart
policy, attention states or cleanup authority, and `nativeConnectorObservation`
keeps its existing return shape.

## Drain and restart boundaries

The wrapper uses `EndpointLifecycle` and its existing ownership and finite transfer
consumer interfaces. It does not introduce another queue, task identifier, component
watchdog or transfer service. Stop signals the existing lifecycle immediately,
then waits for startup and finite commands to settle. The transfer observation retains an in-flight failure. Protected transactions keep their journal. A cleanup failure returns exit code 2.
EOF closes stdin control. Signals and explicit stdin stop retain their existing meanings.

A concurrent status write failure must not abandon ownership. The host never
kills another PID to force cleanup. Windows lifetime pipe leases disappear on process death. Unix
development socket leases fail closed after a crash; only tests remove the known
sockets of their already-observed-dead fixture process.

Clean stop returns zero, including a host started without config. The first
terminating error is recorded separately from configuration observations: early
invalid/oversized stdin still returns two even if startup later finds no config,
and an error arriving during a clean drain cannot be silently discarded. Attention
or failed shutdown returns exit code two after confirmed cleanup. While cleanup is
unconfirmed, the foreground process stays alive; it does not falsely report a
successful shutdown. External forced termination bypasses those guarantees.

## Evidence and remaining dependencies

`host.test.mjs` starts actual Node host processes in isolated Unicode/space paths.
The separate `test-support/host-runtime.mjs` injects the existing lifecycle with
inert child processes and mock finite command results. These fixtures exercise
single-instance ownership, startup/stop crossings, component crash/recovery,
authorization rejection, in-flight failure drain, restart gating, unknown transfer
outcomes, failed cleanup, corrupt observations and abrupt host death. The inert
fixture children voluntarily exit on parent IPC disconnect; `NativeDriver` has no
equivalent guarantee. This test proves stale observation and restart gating only,
not absence of surviving official component processes after host termination. That real
component outcome remains unknown. These fixtures are not
native Runtime/Herdr/transfer binary qualification or NAS/NTFS integration evidence.

The regression checkpoint `49d9040` retains the `b589549` host implementation with
four added failing tests. A fixture-only config-read barrier makes early invalid,
oversized and invalid-after-clean-stop input reproducibly return the incorrect
zero exit status; the EOF test also demonstrates missing closed-stream reporting
while ownership and the failed lifecycle journal remain held. The fix separates
the first terminating error from config observations and reports stdin closure;
it does not add a new recovery control protocol.

Windows CI at `2024533` ([run 39892964425](https://github.com/particleflow/windows-endpoint/actions/runs/39892964425))
failed two host cases although Linux passed. The diagnostic checkpoint `2dc1a53`
([run 39893646453](https://github.com/particleflow/windows-endpoint/actions/runs/39893646453))
keeps the original fixture identities and strengthens startup assertions: both
original failures explicitly report `endpoint_already_owned`. Its controlled
Windows experiment holds the same device lease in another directory, verifies
rejection before component launch, checks that stopping the rejected host preserves
the owner, then verifies startup after that owner releases its own lease.

The host and deployment fixtures had shared one constant device UUID across
concurrent test files. Windows device leases use a machine-wide named pipe;
Unix development sockets include the state directory and did not expose that
collision. Independent fixtures now use distinct synthetic device identities,
retained across each fixture's restarts. A regression holds a deployment lease
while two independent hosts run concurrently. It failed with one distinct identity
instead of three before the fixture fix. Production lease keys/paths and host code
are unchanged; no lock deletion, serial test mode, skipped cases or weaker ownership
assertions are used. Synthetic identity generation is not production registration.

The existing official Windows dependency/lifecycle job remains separate. Its
coverage alone does not qualify the public host. The new explicit runtime job
covers that entry with native components; it still requires approved official
runtime paths, existing credentials and local inventory verification, and does
not confer release qualification or production connection authorization.
Agent pending-tool recovery, automatic transfer wakes, active updates/rollback,
desktop GUI/session behavior and physical power-loss/capacity acceptance remain
unimplemented or unverified. No service, production PC or NAS is used by these tests.
