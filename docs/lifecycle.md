# Unified endpoint lifecycle implementation and remaining contract

Automatic recovery must work without an open chat, repeated result queries or a
user clicking a transfer action. This is owned by the **one Windows endpoint's
lifecycle coordinator**, alongside official Herdr and Memoh Runtime process management.
It does not belong to a separately installed transfer server or a duplicate task
queue. The internal `lifecycle.mjs` coordinator checks Herdr with a three-second probe. Three consecutive missed
responses trigger a rebuild with a five-second retry delay. Startup preflight, orphan
recovery and component readiness have no wall-clock deadline. During a running rebuild,
the host continues checking maintenance requests and scheduling independent transfer work. Operating-system file operations can delay the next check indefinitely. The connector
reports readiness and exit through its existing events. A live connector that stops reporting
can remain pending. Product activation remains gated; transfer wake is not wired while
the finite status contract is missing. It reports `ready:false` and
`transferAutomaticRecovery:false` explicitly.

## What the inspected hosts actually provide

| Source | Available trigger | Limit |
| --- | --- | --- |
| [Herdr plugin startup](https://github.com/herdrdev/herdr/blob/5bd900d88c80d95f5b145397e45bbeea398b8165/docs/next/website/src/content/docs/plugins.mdx#startup-hooks), [implementation](https://github.com/herdrdev/herdr/blob/5bd900d88c80d95f5b145397e45bbeea398b8165/src/app/api/plugins/runtime.rs) | One-shot after session restoration/API readiness; again for a new server during Unix live handoff. Existing plugin config/state environment is supplied. | Live handoff is unsupported on Windows. No rerun on client attach, config reload, linking or enabling a plugin. Asynchronous failure does not stop Herdr. The hook is not a supervised daemon. |
| [Herdr event hooks](https://github.com/herdrdev/herdr/blob/5bd900d88c80d95f5b145397e45bbeea398b8165/src/api/schema/events.rs) | Workspace/worktree/tab/pane events, including pane exit and Agent status changes. | No idle timer, queue-next-due event, Windows network-restored event or guaranteed event replay in this hook contract. Pane exit does not prove a closed delivery manifest exists. Concurrent plugin commands are capped at 32; a hook can fail rather than wait. |
| [PR47 plugin](https://github.com/particleflow/Memoh/blob/6ddf61dcd8199758e4110398645c556a3d6d7375/contrib/herdr/memoh-delivery/herdr-plugin.toml) | Finite `advance-results` and storage-check actions via the official host. | Current manifest contains no startup or event hook. No independent timer or worker is registered. |
| [PR47 nextDue](https://github.com/particleflow/Memoh/blob/6ddf61dcd8199758e4110398645c556a3d6d7375/internal/transferclient/host_action.go), [bounded advancement](https://github.com/particleflow/Memoh/blob/6ddf61dcd8199758e4110398645c556a3d6d7375/internal/transferclient/producer.go) | Existing queue chooses an eligible persisted job, preserves IDs/backoff, serializes workers. `advance-results` performs up to 64 steps on one job and exits within two minutes. | Nothing invokes it when the endpoint is idle. `idle` also covers jobs not yet due; blocked/create-unknown jobs are deliberately skipped. Repeated task queries are a current trigger, not unattended recovery. |

Therefore startup/event hooks can accelerate recovery, but **cannot alone provide
reliable unattended retry**. Putting an endless loop in a one-shot hook would not
give it supervision and would hide the missing endpoint lifecycle owner. No
upstream Agent, Herdr or connector modification is required to resolve this gap.

## Minimum next implementation boundary

The internal coordinator belongs to this same endpoint product. It can initially run in the ordinary interactive user
session; OS login/startup integration is a separate, still unselected deployment
decision. It must be explicit that closing that coordinator or logging out stops
its wake guarantee until the product is started again. No startup/task-scheduler
registration, elevated service or permission change is included here.

The coordinator owns only process lifetime and **wake opportunities**, not
business tasks or transfer state. A wake invokes the existing finite transfer
action through the approved Herdr plugin command path. It never implements
upload/download, allocates delivery/operation IDs, edits a journal, chooses a new
business attempt, or rewrites queue retry budgets. The existing queue remains the
only authority for due selection, leases, retry counters and committed receipts.

Required wake sources, coalesced into at most one outstanding finite invocation
per existing endpoint identity:

1. After endpoint start and Herdr API/plugin readiness, run a bounded reconciliation
   pass on existing durable work. A Herdr startup hook may request the same wake;
   it must not start another coordinator or recreate a task.
2. After a controlled official Windows host restart, revalidate the actual session and
   plugin mapping, then resync and wake. PID existence or an old status file is
   insufficient. Herdr session restoration is not proof that old processes or
   business operations survived.
3. After durable admission/completion events, request a wake. Existing pane/Agent
   events can be hints, but the transfer component must validate closed metadata.
4. While the endpoint is running with no open chat, a bounded periodic wake must
   remain available to cover missed events and elapsed backoff. A one-shot timer
   may use an exposed next-due timestamp; a conservative bounded interval is a
   fallback only after error classification is available. The queue checks its
   persisted due times, so this is not a second transfer scheduler.
5. Network/Runtime availability recovery can request an early wake; it must not
   reset existing queue due times or repeatedly restart a working connector.

Each invocation has a deadline. The coordinator coalesces hints and runs one invocation at a time. Queue or process exit results are
observations; uncertain completion requires the existing inspect/reconcile
protocol. Update/stop first prevents new wakes, then waits for or cancels the
finite invocation within its documented budget and preserves unknown outcomes.
It must not stop a shared Herdr server or unrelated panes as a cleanup shortcut.

## Interface dependency before implementing unattended wakes

At the inspected SHA, the transfer CLI returns bounded public state but often
collapses an error to `pending_or_unavailable` or `unavailable`. `idle` does not
distinguish an empty queue, a future due time or all jobs being blocked. The
coordinator must not infer authorization or retryability from exit code 1, scan
private queue journals, or treat indefinitely repeated invocation as recovery.

Request the following **bounded public contract from the transfer owner**, without
implementing or copying it in this branch:

- A read-only/versioned queue readiness summary or an equivalent enriched finite
  action result: eligible work / idle-until (when known) / blocked / unknown;
  configuration identity/revision agreement; compact counts with no source paths,
  credentials, payloads or full logs. It must not alter due times or retry budget.
- Stable classes for retryable transport/host-busy versus authentication,
  permission/private-NTFS, configuration/schema mismatch, capacity and uncertain
  commit. Preserve per-delivery proof and let the existing component own the
  distinction; the coordinator only decides whether it may schedule another wake.
- A documented allowed invocation path and completion/result correlation for the
  existing `advance-delivery` action, including multi-session coordination and
  behavior when Herdr restarts while an action is running.

Connector authentication faults are visible in the running host. The coordinator rebuilds a terminal connector. Transfer authentication and permission faults end the current decision. The next eligible tick reads the queue summary.

## Required acceptance for that next milestone

Use an isolated clean Windows environment with a qualified component bundle.
Admit a synthetic transfer, close every chat/UI client, introduce a bounded
network outage, restore connectivity and observe delivery progress with the same
durable IDs **without any result-query requests**. Repeat across host/coordinator
process crashes, missed event hints and elapsed retry due times. Verify one active
worker, no duplicate business attempt, state preservation and visible authentication or permission failures. The coordinator should recover on
next explicit product start; restart-on-login is not promised until selected and
authorized separately. Process termination is not proof of physical power-loss
recovery. Capacity/log/receipt limits and their evolution remain with the transfer
owner, not this coordinator.

## Implemented component lifecycle

`EndpointLifecycle` owns one foreground instance, with OS-lifetime named-pipe
leases for the device identity, Herdr root/session, and connector root. These
leases accept no commands or data. Herdr API/version compatibility precedes
connector startup. Every child uses the shared `managedEnvironment`, including
removal of inherited NODE_PATH, HERDR_* and AGENVO_* pollution. Launch-plan
`environment` remains only a display overlay and must not be used as a clean env.

The host probes Herdr over its named pipe. Three consecutive failed probes or an exited component trigger a restart after five seconds. The host requests connector shutdown over IPC and uses Windows process-tree termination for a live owned Herdr or a connector that times out. Startup checks the session marker, executable, command line and creation time before reclaiming an orphan.

Configuration changes take effect at the next start. An installation tree edit leaves the host running. When a component starts or rebuilds, the host checks its required program paths, versions and protocols.

The coordinator does not submit Agent prompts, pane commands or business attempts.
Official interactive restoration is preserved without rewriting config or forcing
`resume_agents_on_restore=false`. At fixed Herdr 5bd900, the bundled Pi integration
v9 returns for non-TUI session_start (JSON/RPC/print); builtin Pi restore uses
`pi --session` without the original prompt or batch wrapper. Ordinary shell restore
does not replay the old command. These source facts are not proof about installed
old/custom integration or pending tools. Existing business operation/attempt IDs,
ledger and unknown outcomes remain authoritative; lifecycle never redispatches.

## Evidence and current boundaries

The unit suite covers ownership, order, coalescing, authentication,
unknown states, shutdown/backoff, data preservation and retired execution denial.
The actual fixed-source Windows native Runtime/Herdr fixture and standalone
Herdr/Pi checks remain in CI. The prior Agenvo crash/relay/reference scenarios
are withdrawn; their earlier results are historical evidence, not this head's
qualification. Native packaged transfer upload/authentication/TLS acceptance is
an explicit failing gate. No current Windows, production NAS or physical-power
loss success is inferred from source inspection or Linux fixtures.

Locking the desktop does not establish desktop capability readiness. Logging out
stops the ordinary user session; no startup registration or service is installed.
Coordinator process death releases its Windows leases but can leave owned children;
the next start clears a proven orphan through the existing process ownership check. A live Herdr process of unknown ownership remains running and the host reports the conflict.
The Windows full bundle stays blocked until transfer protocol/artifact qualification
and application/GUI checks are complete. Staging's interruption fixture precreates
pending remnants; it does not inject a crash after every write.

The exact requested read-only transfer interface is in
[transfer-lifecycle-contract.md](transfer-lifecycle-contract.md). It is a proposal,
not an assumed upstream implementation. No transfer/migration source is changed.

## Windows ownership and unsupported live handoff

The removed isolated Windows fixture checked wrong-peer stop rejection and a
separately started official server taking over the same session after the owned
child exits. An exited owned child cannot confer ownership of its successor; a
live host found during recovery is not adopted, restarted or stopped. These ten
lifecycle checks passed at `44a4efe` in [CI 39832125317](https://github.com/particleflow/windows-endpoint/actions/runs/39832125317).

That run also exposed an invalid test premise: official Herdr 0.9.5 supports live
handoff only on Unix. The removed Windows test required the exact unsupported
error, the original server PID/generation and pane/terminal identities, and
completion of the same in-flight synthetic command exactly once after rejection.
No test was skipped and no official implementation or Agent restoration setting
was changed. See [lifecycle diagnosis](lifecycle-diagnosis.md) for the source and
run history.

Windows updates must be designed around controlled stop and restore, with owned
component boundaries and unknown business outcomes preserved. Seamless hot
handoff is unsupported; active update/rollback remains unimplemented. A synthetic
ordinary command is not proof about real Agent pending-tool recovery.

Sources: [Herdr Windows generation](https://github.com/herdrdev/herdr/blob/5bd900d88c80d95f5b145397e45bbeea398b8165/src/ipc.rs),
[official API](https://github.com/herdrdev/herdr/blob/5bd900d88c80d95f5b145397e45bbeea398b8165/src/api/schema.rs),
[Windows peer identity API](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeserverprocessid).
