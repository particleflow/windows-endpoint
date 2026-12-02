# Native EXE upload acceptance seam

This historical record describes a retired acceptance tool outside the product payload. It changes no release
gate, installation, trust store, credential, queue format or task identity. No
production NAS/Windows call was made while developing it. Offline tests exercise
the evidence checks and bounded driver; they are not positive TLS acceptance.

## Recorded candidates

The current producer pin is `6efead1657cf038f521f07e9590b70fdad78e882`.
The earlier recorded runs used published producer
`15f40f94b5e369be1fe63c355205cc3ff3c943c4`. Those runs used their respective candidate summary manifest hashes.
The prior already-built candidate remains recorded separately, from source
`890131d277e8d44301d4b4304f3054b761a4b38b`, run
[40834351440](https://github.com/particleflow/windows-endpoint/actions/runs/40834351440),
artifact `12879724489`. No rebuild is needed for this tool.

Run
[46261326471](https://github.com/particleflow/windows-endpoint/actions/runs/46261326471)
produced the exact-head candidate for this pin: artifact
`windows-endpoint-review-6d5f904b110ef35a3c8a623c20f2e7e69b4545ec`, archive
`windows-endpoint-review-6d5f904b110e-win32-x64.zip` (23,489,874 bytes, 112
entries, SHA-256
`385a393e6866015099161270f9ffd6659e0bf887a46d6d6afd0f31a5f7211c9e`) with
`candidate.json` SHA-256
`134afcc3f3c3d84c67a3c70e3f4025b948b0c186c1a48d6c36efa9da33065b61`. Its
packaged `transfer/transferqueue.exe` is
`8d4bd1f444f3513a1b4c83570b4c5af91e212c09ad539adf3b94f907e8b0b9de`; the
archive and manifest hashes, byte count and entry count were recomputed and
matched after retrieval.

| Member | SHA256 from the existing extraction evidence |
| --- | --- |
| `windows-endpoint-review-890131d277e8-win32-x64.zip` | `7fcfa3ca570a30d4aff0aa7ba8551adea77737f68654f19c60c5f6c64727b51f` |
| `candidate.json` | `ad050a0d1772481b5d70ef235e4da921dd7ddd74a8d6933a4d97605977145396` |
| `transfer/transferqueue.exe` | `8d99378eca82d8f6c74425a4c43356797b3687ba0d9fa6d4446d13e867d42b68` |

Producer source is Memoh `0813c7127faa2f6383b723d5f81ec05487c4e446`.
The candidate remains a pinned program build. The Explicit job failed at
the explicit unfulfilled-acceptance throw, before the following trusted-TLS
step. That is not an observed TLS handshake failure. The Windows delivery job's
cancellation cause remains unknown; passing tests do not identify its actor.

The packaging workflow uses the packaged transfer CLI to register a result
with a nested source reference and upload it to the repository's fixture NAS
over HTTP. The fixture verifies commit and reconciliation after a lost commit
reply. In run
[46261326471](https://github.com/particleflow/windows-endpoint/actions/runs/46261326471)
the `Register and upload a nested result to the fixture NAS with the packaged
transfer CLI` step passed: it created, completed, committed and queried one
upload each through the packaged candidate's `transfer/transferqueue.exe`,
with zero failures. Positive HTTPS acceptance remains unresolved; the workflow
step that stood for it was an unconditional throw and has been removed.

The next run,
[46286910959](https://github.com/particleflow/windows-endpoint/actions/runs/46286910959)
(2026-11-29, 16:57:55Z to 17:04:53Z), built branch
`package/endpoint-20261129` at tree-only source commit
`d6cfe94cbf88f8023606dc51520062b3789d25d7`, whose tree equals local
`26bf5ae412a18a1035bb936cd54026c626505f68`, with the same producer source
`15f40f94b5e369be1fe63c355205cc3ff3c943c4` and runtime source
`9601ac062a3b65477db8db76bcaa521265ba7ee2`. All four jobs succeeded: Linux
unit, Windows unit, official dependencies and explicit host. This is the first
packaging run to end in `success` since the trusted-certificate step was added
on 2026-10-23; that step failed from that date, was later only an unconditional
throw, and was removed in source commit `d6cfe94c`. Explicit-host steps 2-18
all passed with the same steps as run `46261326471`, including the
real-component host smoke, producer native fixtures, Pi payload, production-EXE
explicit route, candidate retention and a real upload to the fixture NAS
through the packaged transfer CLI; the job now ends with the real-upload step.

Its candidate artifact
`windows-endpoint-review-d6cfe94cbf88f8023606dc51520062b3789d25d7` has archive
`windows-endpoint-review-d6cfe94cbf88-win32-x64.zip` (23,489,875 bytes, 112
entries, SHA-256
`c8272530b37c0964d1c7bbba824c832e2ee0405114b6977bbf1fdf050f78f238`) and
`candidate.json` SHA-256
`8fc82fb94db12180d5a20dac94a1cf22d42f1a353edfe2a48dbd23dde550e407`. Its
packaged `transfer/transferqueue.exe` is
`8d4bd1f444f3513a1b4c83570b4c5af91e212c09ad539adf3b94f907e8b0b9de`, the same
as run `46261326471`, with `transfer/SHA256SUMS.json` SHA-256
`798e4d6452b2d9ae2115eab0cde98d64ae6ae8347a8308570b47692f261fc45e`. The
archive and manifest hashes, byte count and entry count were recomputed and
matched after retrieval; all eight package-smoke checks passed. Entry by entry
against the `46261326471` candidate, 111 of 112 entries are byte-identical;
only `candidate.json` differs, and only in its `source_commit` field. The
candidate manifest still records `positive_production_tls: unverified`; the
packaging workflow does not perform that assertion.

The thirteenth packaging run,
[46305103861](https://github.com/particleflow/windows-endpoint/actions/runs/46305103861),
failed in the smoke script on one leftover reference; the fourteenth,
[46307956467](https://github.com/particleflow/windows-endpoint/actions/runs/46307956467),
succeeded overall but still carried the upgrade transaction.

Run
[46309608148](https://github.com/particleflow/windows-endpoint/actions/runs/46309608148)
was manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
04:59:55 to 05:09:26 Beijing time) and built endpoint commit
`c24c6229423bed8740eb0e0b5b6791f44bff75f7`, whose tree equals integration
commit `b2e5d0a3dbaad6ab554dce5c790b2f7263433da3`, with producer source
`d28434e231621efe340342c81102fdb36ca89041`. All four jobs succeeded:
`Official Windows dependencies in isolated roots`, `delivery (windows-2025)`,
`delivery (ubuntu-latest)` and `Explicit Windows host with source-built
transfer CLI`.

Its artifact `windows-endpoint-review-c24c6229423b-win32-x64.zip` is 23,447,806
bytes with 109 entries and SHA-256
`af3af58c85a3a8d3b7857e441e09ef8eb699b801d16c96bd5cf04ef3d4d491a5`;
`candidate.json` SHA-256 is
`edb47ce9fd0a120f78eaf6855f53ac3538f1062cf3ba15a3db06fecafd07cd5e`. The 109
entries are three fewer than the previous version, which removed
`producer-upgrade.mjs`, `producer-reference.mjs` and `producer-reference.ps1`.
`transfer/transferqueue.exe` SHA-256 is
`05a54ed1b323abca741d86913fdac201f10a3e8bcd34a8ab65c63fcd889bc7f8`, the same as
run `46307956467`; all eight package-smoke checks passed. This version makes
three changes. Every upload record carries a server-issued upload token
(`Memoh-Transfer mtr_…`), and no device credential file remains on the PC. The
`probe` output is
`{"storage":"available","profile":"native-profile-v1"}`. Package replacement is
one `deploy update`: when `transfer.pluginRoot` points to a package registered
in the inventory, `update` redirects it to the new package, and the upgrade
transaction is removed.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

Run
[46316503152](https://github.com/particleflow/windows-endpoint/actions/runs/46316503152)
was manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
06:12:45 to 06:22:26 Beijing time) and built endpoint commit
`2fb8f64f5a605f423b4e001677bdef9304e5242d`, whose tree equals integration
branch `feat/ci-contract-sync` at commit
`cb4b32d6e911d91cf7319953063f63a884566e20`, with the same producer source
`d28434e231621efe340342c81102fdb36ca89041`. All four jobs succeeded:
`Official Windows dependencies in isolated roots`, `delivery (windows-2025)`,
`delivery (ubuntu-latest)` and `Explicit Windows host with source-built
transfer CLI`.

Its artifact `windows-endpoint-review-2fb8f64f5a60-win32-x64.zip` is 23,441,524
bytes with 108 entries and SHA-256
`573c2f24498e5f1bc67734708e4d8f2f9ce4c0421b04accb2db446c1312e61a9`;
`candidate.json` SHA-256 is
`f54e23abb4439a047d26bd7648e448271f837a43d031713f257c8d6d1f8a3f5e`. The archive
has one fewer entry than the fifteenth candidate because `host-recovery.ps1`
was removed. `transfer/transferqueue.exe` SHA-256 is
`05a54ed1b323abca741d86913fdac201f10a3e8bcd34a8ab65c63fcd889bc7f8`, the same as
run `46309608148`. All eight package-smoke checks passed. Before package
replacement, recovery evidence now comes only from the host's own Herdr pipe,
and machine-wide process enumeration and classification were removed along
with `host-recovery.ps1`, the classifier and the start-time lookback.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

Run
[46370005331](https://github.com/particleflow/windows-endpoint/actions/runs/46370005331)
was manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
14:56:48 to 15:16:10 Beijing time) and built endpoint commit
`c923d93ed7e60ccbdfe0af650e9b1a6098ababca`, whose tree equals integration
branch `feat/ci-contract-sync` at commit
`1ceab6c146dbdbbc34527a18828e6cb35080ba8d`, with producer source
`6efead1657cf038f521f07e9590b70fdad78e882`. `Official Windows dependencies in
isolated roots`, `delivery (ubuntu-latest)` and `Explicit Windows host with
source-built transfer CLI` passed on the first attempt. `delivery
(windows-2025)` failed on its first attempt: exactly one of 498 tests timed
out, `same generation projects the latest native connection observation` in
`native-connector.test.mjs` (5-second connector-state deadline, 5021.9 ms).
Only that job was rerun at the same commit (15:12:52 to 15:16:10 Beijing time).
It passed on the second attempt with 497 passed, 1 skipped and 0 failed. The
same test took 201.3 ms. The overall run succeeded.

Its artifact `windows-endpoint-review-c923d93ed7e6-win32-x64.zip` is 23,192,657
bytes with 108 entries, the same count as the sixteenth candidate, and SHA-256
`578f034f8e667bfa01355cd4b4283669cc21dcdd5a590fe8512ba7a64a74cdb9`.
`candidate.json` SHA-256 is
`b2cf13bc7063be63ed95379522bb9a4adfaee7c6d08a5c785717bd5345ac541a`.
`transfer/transferqueue.exe` is 11,517,440 bytes with SHA-256
`c64b1fad3a2bf943af0029a7a007b5312f710fd2796f6d0f90323f1616f5f7a8`. All eight
package-smoke checks passed. The endpoint removed paths used only by older
versions and the old data service, along with entry points that had no callers
(288 net lines of product code removed), and the bundle pins the cleaned-up
server snapshot `6efead16` as the producer source. The API base URL accepts
only the current spelling without a trailing slash, and packaging removed the
download smoke check because the product has no download registration entry point.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

The eighteenth packaging run `46421879321` ran on 2026-11-30 from 20:46 to
20:56 Beijing time. All four jobs passed, and all eight package-smoke checks
passed on the packaging machine. The run built from endpoint source commit
`e40b8c842587f97fe312f704c2a0d5b6c5113475` and producer source
`6efead1657cf038f521f07e9590b70fdad78e882`. The packaging source commit carries
the same tree as local `feat/pi-model-resolve` at `5c59103e`, which includes
local commits `58a693ce`, `19d526b0` and `5c59103e`.

Its artifact `windows-endpoint-review-e40b8c842587-win32-x64.zip` is 23,192,083
bytes with 108 entries and SHA-256
`b04fe696a6f02c7b4d172685ee826a502af2c98d37b658be4286523d806e5a6c`.
`candidate.json` SHA-256 is
`7f8ff63e99cd14042fc4bd9af9d1a8b2172ca5fa12ffda21568649eba24210ff`.
`transfer/transferqueue.exe` has SHA-256
`c64b1fad3a2bf943af0029a7a007b5312f710fd2796f6d0f90323f1616f5f7a8`, the same
as in the seventeenth candidate.

Compared with the seventeenth candidate, Pi fetches the live catalog and
registers it in-process before resolving `--model`. An explicit task that
selects a model outside that catalog emits the fixed `startup_model_missing`
code on stderr and exits with status 2. The startup catalog stage has a
five-second limit. The endpoint removed the unused task-private Pi model
directory path.

The candidate manifest still records `positive_production_tls: unverified`.

The nineteenth packaging run `46435589936` ran on 2026-11-30 from 22:08 to
22:15 Beijing time. All four jobs passed, and all eight package-smoke checks
passed on the packaging machine. The run built from endpoint source commit
`756e28375cd40e55229be20d181d0f25c3ec1ee4` and producer source
`6efead1657cf038f521f07e9590b70fdad78e882`. The packaging source commit carries
the same tree as local `feat/pi-model-resolve` at `4ed73df7`. The local commits
since the eighteenth package are `3d093d46` (packaging documentation),
`e7f4da4a` and `4ed73df7`.

Its artifact `windows-endpoint-review-756e28375cd4-win32-x64.zip` is 23,191,262
bytes with 108 entries and SHA-256
`d454d0a7896ed0d07b6f36e2273b274a6d558d19baeb2b1e1400c2576c02c796`.
`candidate.json` SHA-256 is
`a6c8b71e1ca7406a76943987d70b56f88d04c77df688865bae24e8efb5d51ae7`.
`transfer/transferqueue.exe` has SHA-256
`c64b1fad3a2bf943af0029a7a007b5312f710fd2796f6d0f90323f1616f5f7a8`, the same
as in the eighteenth candidate.

In the eighteenth candidate, Pi's inference authentication depended on a shell
hook that failed when Pi selected the System32 WSL Bash launcher. In the
nineteenth candidate, the extension reads the private key file at startup and
passes its literal value to Pi in-process through `registerProvider`, so
inference authentication requires no shell command. The extension removes the
hook-form check and the old stored-credential resolver. The packaging smoke
test supplies a deliberately failing hook and verifies that catalog and
inference requests use the key from the private file.

The candidate manifest still records `positive_production_tls: unverified`.

The d25 source and its b2 candidate remain historical evidence for receipt
export. The current pin retains those CLI/receipt/recovery sources and the
212ae v2 endpoint implementation while adopting persisted retry-state recovery.
The existing private
`transfer-network.json` can declare version 2 with
`endpoint: {logical_origin, physical_origin}`; those values contain only the
canonical scheme/host/port. Keep `transfer.json` and its original bytes, task
roots, queues and identities unchanged. Old v1-only consumers reject this
policy; deploy compatible consumers before activating it. A physical HTTP
loopback qualification does not satisfy the retained positive system-trust
HTTPS upload gate, authorize real credential transmission or activate a route.

The additional formal-EXE `--endpoint` check reuses the pinned original CLI
fixture and all original completion/identity/byte assertions. A test-only Go
overlay provides an explicit HTTP loopback destination, invokes the packaged
EXE in each fresh child and waits for the actual persisted backoff. It injects
no trust or clock into the product. The unchanged original fixture source and
EXE are checked again after execution; the overlay is removed in `finally`.

The `--retry-transfer` and `--retry-association` modes prepare actual persisted
queues with more than twelve failures using the original test-only dispatcher
clock. Two fresh Node processes then use the verified candidate's consumer and
production EXE to observe the original not-before and receipt, without an early
advance or network request. The transfer case retains the original read-only
byte/mtime assertions. The association case continues via the original Resolve
port and requires Commit=1, Resolve=16 and the original bytes. This qualifies a
synthetic queue/CLI/consumer seam; it neither changes the production clock nor
proves a real NAS upload/system-trust TLS handshake. Existing TLS and revocation
guards remain required. Do not run these fixtures on a production/private queue.

## Inputs and execution boundary

The sole authorized Windows writer uses an already selected, original closed
test result and its existing configured queue. Do not use the unresolved `f33`
result, create a replacement task identity, rename an output, synthesize a
closure, enqueue a duplicate or alter a private journal to satisfy this tool.

Required non-secret references:

- Verified extracted/selected candidate directory and manifest SHA256.
- Existing schema-3 endpoint configuration file, already pointing to that
  candidate's producer and its original paired config/state directories.
  The `transfer.json` origin and source root must match the endpoint references.
  The endpoint preflight does not require an upload credential file. A current
  old-57/0894 configuration cannot be silently retargeted to 0813 by this command.
- Original single-file `deliverymeta.Closed` JSON: version, task identity
  (operation/bot/user/session/target/run/attempt/generation/root hash), artifact
  reference and MIME, closed flag, SHA256 and byte count. The reference is a
  `/`-separated path relative to the configured task root. The artifact must
  still be present unchanged at that path. For a multi-file original plan, use
  its existing per-file closed declaration.
- A new local evidence output filename. Existing evidence is never overwritten.

The selected delivery must already be registered/admitted, phase `queued`,
offset zero, without an association/reference. A cached successful delivery is
not a fresh positive upload. The writer must coordinate this acceptance with
the normal host consumer; a busy queue or an already-advanced delivery fails
closed. The tool does not stop the host or grant maintenance permission.

Run from the reviewed source checkout containing this tool; do not copy it into
an unchanged candidate or edit that candidate's manifest/receipt. Variables below
are existing local references, not new configuration fields or secret values:

```powershell
& $Node (Join-Path $ReviewedSource 'acceptance/native-upload.mjs') capture `
  --candidate $VerifiedCandidate `
  --manifest-sha256 $VerifiedManifestSha256 `
  --config $ExistingEndpointConfig --expected $OriginalClosedManifest `
  --out $NewNativeCaptureFile
```

Capture verifies the complete candidate inventory, configured producer path and
source-root identity, and streams the source SHA256 before/after the run. It uses
the normal `transferEnvironment`, including the fixed original plugin directory
pair. The 0813 EXE uses its existing authorization and production TLS
certificate and hostname checks. There is no CA, token, endpoint, HTTP client or
verification-bypass argument. It retains the existing LAN/IPv6 policy file.

The acceptance tool invokes only `inspect`, `advance` and `receipt-binding`.
Upload capture runs `inspect -delivery ORIGINAL_ID`, up to 16 successful finite
`advance -delivery ORIGINAL_ID` steps, and a final inspect, under a 120-second
total deadline. This small acceptance bound is not a product file/count limit.
Error/backoff, no progress, unknown outcome, timeout or the step bound stops the
capture. The tool makes no server-side read-only guarantee for `inspect`.
The server registers closed artifacts by invoking the upload program directly
through the authorized execution flow. The endpoint host never invokes the
registration action.

A failed run retains bounded sanitized status evidence when the output file can
be written. An empty/unwritable evidence file or interrupted process leaves an
unknown outcome. Preserve it and obtain the original owner's receipt/ledger
readback before any retry; do not rerun merely because this tool exited 2.
`native_capture_saved` still requires receipt and owner-result readback.

## Receipt and committed-reference verification

The current formal EXE does **not** expose its receipt ID in `inspect` or
`advance` stdout. It cannot independently supply this remaining owner evidence.
Use the existing authorized owner to obtain:

1. Prefer `local_receipt_capture`: the output of the `receipt` command below,
   using the native read-only `receipt-binding` capability. This exports only
   the original queue record's receipt binding; it performs no server GET and
   never creates a receipt or repairs a journal.
   For an already available authorized owner export, the previous
   `recovery_request` input also remains supported: the unchanged output of internal
   `Service.PrepareProducerResultRecovery` for this original operation/file,
   **not** a call to `RecoverProducerResult`. Its `remote_outcome` must be
   `existing`; `known_receipt` is the upload ID from the original ledger.
2. `receipt_response`: `{status, body}` captured from the existing authorized
   `GET /bots/{bot_id}/media/uploads/{known_receipt}` (preserve the deployment's
   API base). Status must be 200, state ready, complete offset, matching
   hash/size/MIME. This GET may record the existing ready proof; it is not a
   guarantee of zero server effects.
3. `task_result`: the normal result object returned by existing authenticated
   `computer_task_result({operation_id: ORIGINAL_OPERATION_ID})` for the same
   target. The selected delivery must be `delivered` with its committed upload
   reference; a successful Pi result, pending delivery or ready receipt alone
   does not suffice.

The evidence wrapper is a local test input, not an API, authentication protocol
or new authorization source:

```json
{
  "local_receipt_capture": "EXACT LOCAL RECEIPT CAPTURE OBJECT",
  "receipt_response": {"status": 200, "body": "EXACT RECEIPT GET BODY OBJECT"},
  "task_result": "EXACT ORIGINAL TASK RESULT OBJECT"
}
```

The strings above denote actual captured objects, not literal accepted values.
No credential or Authorization header belongs in this wrapper.

### Minimal native receipt export

0813 has no existing public receipt-ID export. Ordinary `inspect` opens the queue
writable; `recover-result` is not a substitute read.
The source companion adds only `-action receipt-binding -delivery ORIGINAL_ID`
to the existing transferqueue host, plus `ReadReceiptBinding` and focused tests.
It reuses `openHerdrQueue(..., true)` and `Inspect` on that read-only queue,
including existing checksum/checkpoint/release/history readers and OS locks.
Read-only mode opens only existing lock/locator/journal/history files; it never
initializes, migrates, truncates, syncs or reclaims them. No private queue parsing
is added to JavaScript. The reader never opens source bytes, calls HTTP, performs
recovery or records NAS ready proof.

Receipt source is the validated original record's `Job.ReceiptID`, retained
through existing terminal history. It is bound to the original task, exact
config-byte HostBinding and source-root hash. Missing receipt is not inferred
server absence. Wrong binding/direction, missing/busy/corrupt/incompatible state
or an unknown schema is refused, without trying a write-capable reader.

The source companion is published as d25a7fcc. Its original owner verified the
exact previous tree and ran the new real-dispatcher CLI-child positive case once
on Linux with Go1.25.7: exit0, package 0.093s, original identity/receipt and bytes
retained. Reader-child connect/source/credential opens were zero; the parent's
one fixture preparation connection is separate. This is not Windows EXE or NAS
upload qualification. After the normal exact candidate pin/build qualification:

```powershell
& $Node (Join-Path $ReviewedSource 'acceptance/native-upload.mjs') receipt `
  --candidate $VerifiedCandidate --manifest-sha256 $VerifiedManifestSha256 `
  --config $ExistingEndpointConfig --expected $OriginalClosedManifest `
  --out $NewLocalReceiptCaptureFile
```

This wrapper uses the normal fixed plugin directory pair, verifies the candidate
and native output, and checks HostBinding against unchanged `transfer.json`
bytes. It reads no credential or source body and cannot change server state.
Its capture must match the upload capture's producer, EXE and manifest hashes;
the original receipt GET and committed task-result checks remain required.

**Current binary boundary:** existing 890/0813 EXE does not contain this new
capability. It returns unsupported-action exit 2 and the wrapper reports
`acceptance_receipt_export_unsupported`; it never falls back to recovery or
pretends the old EXE supports it. Current source updates the pin through the
existing build process and preserves the old package identity; no trust or gate
is changed. The Windows formal-EXE check uses the d25 fixture's exact SHA256 and
a Go test-only overlay replacing only its child launch with the verified EXE.
It retains all original assertions and records the overlay digest separately;
it never changes or relabels producer product bytes. No production queue is used.

No additional NAS owner-export API is required by this alternative. The existing
authorized receipt GET can still record a ready proof; that server effect is
separate from the local export's `server_effects:none`. A local receipt ID never
proves ready, committed, authenticated remote access or successful delivery.

Offline comparison, on any supported Node platform:

```powershell
& $Node (Join-Path $ReviewedSource 'acceptance/native-upload.mjs') verify `
  --expected $OriginalClosedManifest --capture $NativeCaptureFile `
  --owner $AuthorizedOwnerEvidenceFile
```

The verifier checks the unchanged operation/attempt/generation/root and explicit
file, original receipt binding, exact byte hash/size/MIME, and committed NAS
reference. The output `captured_chain_matches` means only that the supplied
captures match. It does not authenticate arbitrary JSON, attest to the writer's
provenance, authorize an action or clear CI/release gates. The unique writer and
reviewer retain responsibility for the captures' actual source.

`receipt_observed` / `recovery_scope:receipt_get_only` / exit 0 is rejected as
upload completion. Receipt observation can record a ready proof; it is not the
NAS committed task result.

## Current verification scope

```text
node --test acceptance/native-upload.test.mjs
node --check acceptance/native-upload.mjs
```

Only these new offline checks are applicable here. No old suite, candidate build,
CA import, live upload or model invocation is required for their execution.
Actual Windows EXE plus the existing trusted NAS entry still requires the sole
writer's positive run. W02 control, W03 accepted-task continuation while NAS is
disconnected, and W04 same-task reconnect without replay remain separate; this
upload check proves none of them on its own. It also does not prove NAS-to-PC or
multi-end file exchange.
