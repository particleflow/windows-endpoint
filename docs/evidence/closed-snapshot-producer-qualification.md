# Retained snapshot consumer and producer qualification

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
Windows CI build and producer fixtures for the current pin have not run yet and
remain pending.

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
