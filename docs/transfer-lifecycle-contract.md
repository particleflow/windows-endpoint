# Finite transfer lifecycle interface

The existing finite consumer uses this contract in explicit review mode. Its
production-EXE positive TLS gate and real PC/NAS acceptance remain incomplete.
There is no second queue or legacy compatibility translation. Historical PR56
notes below are source history, not the current producer qualification.

The producer exposes one finite **read-only summary** (CLI action
`-action lifecycle-summary`) and the same decision fields on the result of the
existing finite `advance-results` action:

```json
{
  "schema": "memoh.delivery.lifecycle.v1",
  "state": "waiting",
  "next_due_at": "2026-10-22T18:00:00Z",
  "error_class": "none"
}
```

Only four required fields:

| Field | Exact meaning |
| --- | --- |
| `schema` | Exact version literal, rejected on unknown versions. |
| `state` | `due`: existing eligible durable work now; `idle`: no eligible work in the existing queue, **not business completion or discovery of unadmitted results**; `waiting`: existing work is not due yet; `blocked`: owner intervention needed; `unknown`: authoritative outcome not established. |
| `next_due_at` | UTC RFC3339 timestamp (Go emits up to nine fractional digits) for the earliest eligible queue/association retry. Mandatory and future for `waiting`; all other states use `null`. Preserve the original string and round a Node wake up to the next millisecond. Never invent or reset a queue deadline. |
| `error_class` | `none`, `transient` (network/server retry already governed by the queue), `busy` (another owner/worker), `authentication` (missing or rejected upload token), `permission` (filesystem access failure), `configuration` (invalid origin, root or schema), `capacity`, or `unknown`. |

Classification must come from the existing component's typed result, not from
the coordinator parsing stderr or treating exit 1 as retryable. Keep the CLI's
existing delivery/reference fields unchanged; do not include credentials, raw
paths, payloads, full logs, new task IDs or private journal details. The caller
owns one bounded command invocation and correlates only its returned stdout (or
that invocation's Herdr log ID), so no new persistent operation ID is needed.

Each new record carries a required `upload_token` signed for its transfer selection.
The producer sends it in the `Authorization` header and preserves `Memoh-Transfer-Context`.
An old record without a token reports `blocked / authentication`. Service-side
registration of the same delivery can fill in the missing token.

Summary must be non-mutating: no `ReclaimConfirmed`, admission, journal rewrite,
retry reset, account-auth fallback or credential creation. A summary failure
must return the stable error class or leave the outcome unknown. For a malformed
or missing response the coordinator records the failure and reads a fresh summary at the next eligible tick.

The component still selects the due job, owns concurrency/leases and persists
backoff. The coordinator coalesces startup/event/network/timer hints, invokes at
most one finite existing action, and honors the next due time. A periodic idle
summary covers missed events. `blocked`, `unknown`, and failed invocations end the current decision. Each later decision begins with a fresh summary. Only a successful `due` summary authorizes one advance. The host honors persisted waiting deadlines, including capacity waits, across event hints.
`advance-results` adds these four fields to its original delivery/reference
envelope; the consumer validates that separate envelope and projects decisions
only. A reference without confirmed association is not a delivered result.
The advance envelope requires boolean `registered`. `registered:true, admitted:false`
is durable metadata awaiting finite indexing. The read-only summary has exactly four fields.
Nonzero `due`/`idle`, unsupported exits, malformed output, timeout or signal
end the current decision. A fresh summary determines whether the queue has work.
The unchanged source
CLI test dispatcher separately verifies full bytes/hash/reference on NTFS and
completed reopens; its test-only CA is not production EXE system trust.

This is source-level interface alignment only. PR56's first head has a reviewed
corruption/advance failure and failed native CLI test. It is not an accepted
executable. The consumer does not advance its artifact trust pin to that head.

Please document the allowed Herdr invocation and completion/result correlation
for these two finite actions, including multi-session contention and a host
restart during an action. The endpoint does not change transfer code, manifest,
capacity, receipt retention or migrations in this branch.
