# Retained snapshot consumer and producer qualification

The current producer pin is `6efead1657cf038f521f07e9590b70fdad78e882`.

The consumer source `3c970163feeb949a3d5b73af590f6ca1116bc3fd` is locally
cherry-picked onto retirement head `c221aedfb600249ca2f8547a036c5b21019943ba`
as `a95604338dccba237d9f2762c51ccbb0b5218b90`. It changes only the finite
transfer consumer, envelope parser, their fixtures and contract documentation;
it does not add a service, stop a process or change host/program deployment.

It retains
the original journal/unknown task, checks publication state, drains issued work
on stop and never interprets scoped idle as an empty or healthy full queue.
Authentication/configuration/unknown failures do not fall back to a general
action. Local composition checks pass 38 selected JS cases with zero skips;
these are consumer tests, not producer or Windows executable qualification.

The required producer is exactly
`15f40f94b5e369be1fe63c355205cc3ff3c943c4`. The previous Windows CI
40588745818 uses `0894a6eb8ff69c8796e2da5450fa172d4cd5ef81`; its producer
results cannot qualify this new action. The producer owner's cloud attempt
reported exit 1 while downloading go.sum-locked dependencies from
proxy.golang.org: x509 unknown authority. Go tests and Linux/Windows builds
were not executed there. This is neither an onsite certificate diagnosis nor
a safety-approval rejection. No TLS/verification/trust setting is changed and
no untrusted dependency mirror is substituted.

The required producer pin `15f40f94b5e369be1fe63c355205cc3ff3c943c4` now has
an exact-source Windows CI record. Run
[46261326471](https://github.com/particleflow/windows-endpoint/actions/runs/46261326471)
(2026-11-29, 12:15:36Z to 12:27:20Z) built branch `package/endpoint-20261129`
at tree-only source commit `6d5f904b110ef35a3c8a623c20f2e7e69b4545ec`, whose
tree equals local `bf3b4e9b01596215ed7d5bd631bed5668e2b1e1c`, with runtime
source `9601ac062a3b65477db8db76bcaa521265ba7ee2`. The Linux unit, Windows unit
and official-dependency jobs passed. The explicit-host job passed steps 1-18:
the real-component host smoke (`Exercise packaged native Runtime and
independent owned Herdr across reconnect`), the producer native fixtures, the
Pi payload, the production-EXE explicit v2 route (`Verify production EXE
explicit v2 route and same-task restart after lost replies`), candidate
retention (`Retain verified portable candidate for review only`) and a real
upload through the packaged transfer CLI (`Register and upload a nested result
to the fixture NAS with the packaged transfer CLI`: one create, complete,
commit and query each, zero failures). Step 19 of that run (`Verify production
CLI trusted TLS with disposable CurrentUser test root`) was an unconditional
throw and verified nothing, so the positive trusted-TLS assertion is not
verified; that step has since been removed from the workflow. These results qualify
the exact-source build, producer fixtures, package smoke and fixture-NAS upload
for this pin; they are not positive system-trust TLS evidence and not real
PC/NAS acceptance.

Run
[46286910959](https://github.com/particleflow/windows-endpoint/actions/runs/46286910959)
(2026-11-29, 16:57:55Z to 17:04:53Z) built branch `package/endpoint-20261129`
at tree-only source commit `d6cfe94cbf88f8023606dc51520062b3789d25d7`, whose
tree equals local `26bf5ae412a18a1035bb936cd54026c626505f68`, with the same
producer source `15f40f94b5e369be1fe63c355205cc3ff3c943c4` and runtime source
`9601ac062a3b65477db8db76bcaa521265ba7ee2`. All four jobs succeeded: the Linux
unit, Windows unit, official-dependency and explicit-host jobs. This is the
first packaging run to end in `success` since the trusted-certificate step was
added on 2026-10-23; that step failed from that date, was later only an
unconditional throw, and was removed in source commit `d6cfe94c`. Explicit-host
steps 2-18 all passed with the same steps as run `46261326471`, including the
real-component host smoke, producer native fixtures, Pi payload, production-EXE
explicit route, candidate retention and a real upload to the fixture NAS
through the packaged transfer CLI; the job now ends with the real-upload step.

The candidate artifact for that run is
`windows-endpoint-review-d6cfe94cbf88f8023606dc51520062b3789d25d7`, with
archive `windows-endpoint-review-d6cfe94cbf88-win32-x64.zip` (23,489,875 bytes,
112 entries, SHA-256
`c8272530b37c0964d1c7bbba824c832e2ee0405114b6977bbf1fdf050f78f238`),
`candidate.json` SHA-256
`8fc82fb94db12180d5a20dac94a1cf22d42f1a353edfe2a48dbd23dde550e407`,
`transfer/transferqueue.exe` SHA-256
`8d4bd1f444f3513a1b4c83570b4c5af91e212c09ad539adf3b94f907e8b0b9de`, the
same as run `46261326471`, and `transfer/SHA256SUMS.json` SHA-256
`798e4d6452b2d9ae2115eab0cde98d64ae6ae8347a8308570b47692f261fc45e`. The
archive and manifest hashes, byte count and entry count were recomputed and
matched after retrieval; all eight package-smoke checks passed
(`package-smoke.json`). Compared entry by entry with the `46261326471`
candidate, 111 of the 112 entries are byte-identical; only `candidate.json`
differs, and only in its `source_commit` field. The candidate manifest still
records `positive_production_tls: unverified`; the packaging workflow does not
perform that assertion.

The thirteenth packaging run,
[46305103861](https://github.com/particleflow/windows-endpoint/actions/runs/46305103861),
failed in the smoke script on one leftover reference. The fourteenth,
[46307956467](https://github.com/particleflow/windows-endpoint/actions/runs/46307956467),
succeeded overall but still carried the upgrade transaction.

The fifteenth packaging run was
[46309608148](https://github.com/particleflow/windows-endpoint/actions/runs/46309608148),
manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
04:59:55 to 05:09:26 Beijing time). It built endpoint commit
`c24c6229423bed8740eb0e0b5b6791f44bff75f7`, whose tree equals integration
commit `b2e5d0a3dbaad6ab554dce5c790b2f7263433da3`, with producer source
`d28434e231621efe340342c81102fdb36ca89041`. All four jobs succeeded:
`Official Windows dependencies in isolated roots`, `delivery (windows-2025)`,
`delivery (ubuntu-latest)` and `Explicit Windows host with source-built
transfer CLI`.

Its candidate artifact is
`windows-endpoint-review-c24c6229423b-win32-x64.zip` (23,447,806 bytes, 109
entries, SHA-256
`af3af58c85a3a8d3b7857e441e09ef8eb699b801d16c96bd5cf04ef3d4d491a5`), with
`candidate.json` SHA-256
`edb47ce9fd0a120f78eaf6855f53ac3538f1062cf3ba15a3db06fecafd07cd5e`. The 109
entries are three fewer than the previous version: `producer-upgrade.mjs`,
`producer-reference.mjs` and `producer-reference.ps1` were removed.
`transfer/transferqueue.exe` SHA-256 is
`05a54ed1b323abca741d86913fdac201f10a3e8bcd34a8ab65c63fcd889bc7f8`, the same as
run `46307956467`; all eight package-smoke checks passed.

This version makes three changes. Every upload record carries a server-issued
upload token (`Memoh-Transfer mtr_…`), and no device credential file remains on
the PC. The `probe` output is
`{"storage":"available","profile":"native-profile-v1"}`. Package replacement is
one `deploy update`: when `transfer.pluginRoot` points to a package registered
in the inventory, `update` redirects it to the new package, and the upgrade
transaction is removed.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

The sixteenth packaging run was
[46316503152](https://github.com/particleflow/windows-endpoint/actions/runs/46316503152),
manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
06:12:45 to 06:22:26 Beijing time). It built endpoint commit
`2fb8f64f5a605f423b4e001677bdef9304e5242d`, whose tree equals integration
branch `feat/ci-contract-sync` at commit
`cb4b32d6e911d91cf7319953063f63a884566e20`, with the same producer source
`d28434e231621efe340342c81102fdb36ca89041`. All four jobs succeeded:
`Official Windows dependencies in isolated roots`, `delivery (windows-2025)`,
`delivery (ubuntu-latest)` and `Explicit Windows host with source-built
transfer CLI`.

Its candidate artifact is
`windows-endpoint-review-2fb8f64f5a60-win32-x64.zip` (23,441,524 bytes, 108
entries, SHA-256
`573c2f24498e5f1bc67734708e4d8f2f9ce4c0421b04accb2db446c1312e61a9`), with
`candidate.json` SHA-256
`f54e23abb4439a047d26bd7648e448271f837a43d031713f257c8d6d1f8a3f5e`. The archive
has one fewer entry than the fifteenth candidate because `host-recovery.ps1`
was removed. `transfer/transferqueue.exe` SHA-256 is
`05a54ed1b323abca741d86913fdac201f10a3e8bcd34a8ab65c63fcd889bc7f8`, the same as
run `46309608148`. All eight package-smoke checks passed.

Before package replacement, recovery evidence now comes only from the host's
own Herdr pipe, and machine-wide process enumeration and classification were
removed along with `host-recovery.ps1`, the classifier and the start-time
lookback.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

The seventeenth packaging run was
[46370005331](https://github.com/particleflow/windows-endpoint/actions/runs/46370005331),
manually dispatched on branch `package/endpoint-20261129` (2026-11-30,
14:56:48 to 15:16:10 Beijing time). It built endpoint commit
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

Its candidate artifact is
`windows-endpoint-review-c923d93ed7e6-win32-x64.zip` (23,192,657 bytes, 108
entries, the same count as the sixteenth candidate, SHA-256
`578f034f8e667bfa01355cd4b4283669cc21dcdd5a590fe8512ba7a64a74cdb9`), with
`candidate.json` SHA-256
`b2cf13bc7063be63ed95379522bb9a4adfaee7c6d08a5c785717bd5345ac541a`.
`transfer/transferqueue.exe` is 11,517,440 bytes with SHA-256
`c64b1fad3a2bf943af0029a7a007b5312f710fd2796f6d0f90323f1616f5f7a8`. All eight
package-smoke checks passed.

The endpoint removed paths used only by older versions and the old data
service, along with entry points that had no callers (288 net lines of product
code removed), and the bundle pins the cleaned-up server snapshot `6efead16`
as the producer source. The API base URL accepts only the current spelling
without a trailing slash, and packaging removed the download smoke check
because the product has no download registration entry point.

The candidate manifest still records `positive_production_tls: unverified`;
the packaging workflow does not perform that assertion.

The eighteenth packaging run was `46421879321`
(2026-11-30, 20:46 to 20:56 Beijing time). All four jobs passed, and all eight
package-smoke checks passed on the packaging machine. The run built endpoint
source commit `e40b8c842587f97fe312f704c2a0d5b6c5113475` using producer source
`6efead1657cf038f521f07e9590b70fdad78e882`. The packaging source commit carries
the same tree as local `feat/pi-model-resolve` at `5c59103e`, which includes
local commits `58a693ce`, `19d526b0` and `5c59103e`.

Its candidate artifact is
`windows-endpoint-review-e40b8c842587-win32-x64.zip` (23,192,083 bytes, 108
entries, SHA-256
`b04fe696a6f02c7b4d172685ee826a502af2c98d37b658be4286523d806e5a6c`), with
`candidate.json` SHA-256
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

The current passing packaging run is `46435589936`, the nineteenth run
(2026-11-30, 22:08 to 22:15 Beijing time). All four jobs passed, and all eight
package-smoke checks passed on the packaging machine. The run built endpoint
source commit `756e28375cd40e55229be20d181d0f25c3ec1ee4` using producer source
`6efead1657cf038f521f07e9590b70fdad78e882`. The packaging source commit carries
the same tree as local `feat/pi-model-resolve` at `4ed73df7`. The local commits
since the eighteenth package are `3d093d46` (packaging documentation),
`e7f4da4a` and `4ed73df7`.

Its candidate artifact is
`windows-endpoint-review-756e28375cd4-win32-x64.zip` (23,191,262 bytes, 108
entries, SHA-256
`d454d0a7896ed0d07b6f36e2273b274a6d558d19baeb2b1e1400c2576c02c796`), with
`candidate.json` SHA-256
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

The candidate artifact
`windows-endpoint-review-6d5f904b110ef35a3c8a623c20f2e7e69b4545ec` contains
archive `windows-endpoint-review-6d5f904b110e-win32-x64.zip` (23,489,874
bytes, 112 entries, SHA-256
`385a393e6866015099161270f9ffd6659e0bf887a46d6d6afd0f31a5f7211c9e`),
`candidate.json` SHA-256
`134afcc3f3c3d84c67a3c70e3f4025b948b0c186c1a48d6c36efa9da33065b61`,
`transfer/transferqueue.exe` SHA-256
`8d4bd1f444f3513a1b4c83570b4c5af91e212c09ad539adf3b94f907e8b0b9de` and
`transfer/SHA256SUMS.json` SHA-256
`798e4d6452b2d9ae2115eab0cde98d64ae6ae8347a8308570b47692f261fc45e`. The
archive and manifest hashes, byte count and entry count were recomputed and
matched after retrieval; all eight package-smoke checks passed
(`package-smoke.json`).

Ten earlier runs on the same branch and pin preceded it: `46242895548`,
`46245137363`, `46247334707`, `46250771721`, `46251846896`, `46253258456`,
`46255769114`, `46257146882`, `46258450245` and `46259888881`. Each reached
further than the previous one, and every change was in tests and smoke checks,
not product code. Their causes fall into three classes: packaging-host-only
tests and smoke checks still asserted behavior from before the 2026-11-28
endpoint zeroing; smoke checks depended on the server repository module
`internal/computertarget/pi_result.cjs`, deleted on 2026-11-29 (commit
`dfe6a6e8a`); and objects the smoke checks created themselves failed the upload
program's checks on the packaging host (private files written directly by Node,
a configuration directory under the system temp folder). The reason the upload
program cannot open a configuration directory under the system temp folder on
the packaging host was not found; it affects only the smoke placement.

The existing Windows source-build workflow now selects the exact producer pin
and its unchanged seven-payload build script. Candidate inventory requires the
same source SHA, architecture and hashes and rejects changed or extra files.
Its existing compiled-test dispatcher additionally requires the four upstream
`TestSnapshotProducer*` cases and
`TestCLISnapshotScopeNeverActivatesRegisteredInput`, with exact inventory and
no zero/missing/duplicate/skipped tests. These cover retained private bytes after
source removal, registered/indexed input exclusion, missing-byte rejection and
original TLS/authorization guards. Existing Linux Go steps select the same
contract cases using ordinary strict TLS and go.sum resolution.

The separately owned native Pi host/deploy wiring through `7423bc8` is now
composed as source increments onto this retained-snapshot consumer. The existing
official dependency fixture also has a locked Pi 1.4 alias solely for its three
real-process native tests; the original Pi 1.2 dependency/launcher and every
previous npm lock entry remain unchanged. New profile/transaction units and the
three real-process tests are explicitly scheduled, with the required package
environment supplied instead of accepting skipped integration tests.

At the initial `2dae77c` composition, local checks passed 356/358 affected cases
(two Windows-only ACL skips), three actual Pi process cases and four packaging
cases. Its CI40591695300 built the exact 62d Windows EXE/test executables with
the unchanged upstream script and ordinary strict dependency TLS. Linux race
tests and the compiled Windows dispatcher passed all four snapshot Go tests and
the actual CLI dispatcher case, with zero skips. The existing full producer
suite also passed: 39 native and 10 CLI top-level cases, 30 API vectors and
13 task-boundary cases. This is exact-source build/fixture evidence, not positive
production-EXE system-trust TLS or real PC/NAS acceptance. CI40591695300 built
against the previous producer pin `3a75aa92b9ac7f7312ad3caaa4c85aa6a5ad4d1e`;
its build and fixture results, including its historical vector and case counts,
do not qualify `25c577ef45385b83ad3b6705d1032ef52a482fb8`. An exact-source
Windows CI build and producer fixtures for the then-current pin had not run at
that time and remained pending; the run recorded above supplies that record for
`15f40f94b5e369be1fe63c355205cc3ff3c943c4`.

That complete endpoint run remained failed: four obsolete file-writer positive
cases, a Windows mixed-separator fixture package reference, and the retained
transfer/TLS gate. Its review artifact12775301379 contains the original failed
source and cannot qualify the subsequent correction. The old writer has since
been removed after caller verification; strict descriptor/flag tests remain and
the current Windows native process test compares original profile ACLs exactly.
The fixture now resolves real package paths before creating synthetic config and
waits for actual registry discovery before recording its observation. Local
current native/safety checks pass 52/52, actual Pi process tests 3/3 and packaging
4/4. Those local checks still do not establish Windows PowerShell execution.
Only changed-source CI is requested; no unchanged run is repeated. The
original transfer/authentication/system-trust acceptance
gates remain required, and earlier failed ACL/entry records remain preserved.
There is no installation, production task replay, queue/root/profile migration,
credential copy or identity/permission change.
