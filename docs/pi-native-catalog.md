# Native Pi 1.4 in-process Magpie catalog (local implementation)

This path uses the actual existing Pi process's ExtensionAPI/registerProvider
and ctx.modelRegistry.refresh. It never creates a ModelRuntime/SDK session in
the endpoint host. The earlier models.json replacement mechanism and its ACL
guard are not the ordinary-profile solution and must not be enabled alongside
this extension. The ACL diagnostic archive remains historical evidence only.

## Loading contract for the existing launch/profile owner

Normal JSON product invocations now load the package entry through one new
nonsecret reference in the selected profile's native extensions directory.
The explicit stopped `deploy prepare-pi-catalog` transaction publishes that
reference without replacing settings/models/auth or editing ACLs. The actual
selected deploy/foreground host preflight and binding are implemented locally.
No extra task argv, SDK instance or service is used.
See [the completed local product wiring](pi-native-catalog-product-wiring.md)
for the exact normal entry, transaction, directed evidence and Windows limits.

The verified package entry is pi-magpie-native-profile-entry.mjs. Pi's loader
supplies the official SDK export parseArgs to the automatic profile reference.
No npm plugin, second Pi installation, external service or new credential is
required for production loading. No writer/profile configuration is changed here.

The launch owner must pass the already selected absolute PI_CODING_AGENT_DIR.
The automatic reference binds an existing provider in that profile's models.json.
`--magpie-native-interval-ms` defaults to 60000 and accepts integer values from
1 to 2147483647 milliseconds.
Do not copy settings from another profile or replace an existing extension list.

The implementation supplies the future writer's interface; it does not authorize or
perform onsite loading, deployment, package rebuilding, Git push or PR changes.
An already running process lacking this resource cannot be retroactively refreshed
by get_available_models. In --mode json each invocation is separate: later safe
loading applies to future invocations; it is not an external refresh protocol for
an older process. The writer must choose a safe existing reload/launch boundary.

## Same-process behavior

The automatic reference awaits the startup catalog. Its factory registers the
models and refresh callback before Pi resolves the CLI model. `session_start`
checks the registration and actual model for an explicit task, then starts the
unref'd refresh timer. It issues no startup GET and performs no registration.
The first `before_agent_start` for an explicit task uses the startup snapshot.
The `/model` command can invoke the callback through Pi's ordinary refresh.
Commands magpie-native-status, magpie-native-refresh and magpie-native-cancel
use official extension command handling, with no inference call. Status contains
only result/counts, process ID, session ID and the selected model reference.
Cancellation aborts the current catalog request, not an agent turn. Shutdown
clears the interval, aborts active I/O and waits for its refresh to settle.

The callback honors allowNetwork=false by returning its current in-memory list,
without a GET. Its scoped callers explicitly request allowNetwork=true; do not
use the provider opt-in when an entirely offline process is required. Discovery
uses the configured endpoint's models route and refuses redirects. Startup has
a five-second limit and bounds response bytes and model count. Later GETs retain
the 15-second timeout. In-flight file reads cannot be cancelled by the startup
deadline. An explicit task exits immediately on timeout. For ordinary startup,
the process continues and an in-flight file read may finish in the background.

Startup reads the selected profile's `private/magpie.key`. The extension uses
the key for catalog requests and registers its literal value in memory for Pi
inference. The provider's `models.json` API key is independent of this extension.
A missing or invalid private key causes `startup_configuration_required` for
an explicit task. Ordinary startup continues.

Existing configured models win over discoveries, and modelOverrides remain Pi's
topmost config layer. Complete discovered capabilities use the existing strict
projection; missing output limits are deferred. Returned model-level API/baseUrl
come from the same existing provider. No model is selected/switched. Display names
default to the ID. Missing cost uses the exact Pi 1.4 models.json parser convention
of zero accounting rates, NOT proof of an upstream zero price/free model; no
context/output/capability defaults are invented for discovered IDs. A selected
static model retains its configured cost/capabilities and user overrides.

No callback calls publish.persist; no dynamic entry is written to models.json,
models-store.json or another cache. Network failure retains already learned
models in that process. An explicit task with an unavailable startup catalog,
missing model, or mismatched registration or session model prints a fixed startup
code on stderr and exits with status 2. The resource contains no file write,
replacement, permission or ACL operation.

Pi itself may still create its own generic empty models-store.json on a READ:
FileModelsStore.read calls FileAuthStorageBackend.withLockAsync, whose
ensureFileExists writes `{}` when absent. Thus no persist means no persisted
catalog data, not that an official Pi process can never create any store file.
The integration fixture requires its exact empty bytes and no provider entries.

## Actual-process evidence and reproduction

The local Linux development fixture uses the official npm Pi 1.4.0 CLI bundle,
not a mocked SDK/runtime. The package version and CLI --version are 1.4.0;
published distribution integrity is
`sha512-Z41LpZ3yYHSC/UUps6Mr39UMFPwH8elhJBG9DY1P7kuzsE5qSK/6eMj2EHzO5evJRQWLbKSqUMw+4nCNtIyiQg==`.
Source API contract is pinned to official release
4a080252f06caf63a525d7873c5d94d3c23887e0. Dependencies were isolated under /tmp,
with no install scripts and an isolated npm cache; the user's Pi was not changed.

Run against an existing isolated official 1.4.0 package directory:

```sh
PI_NATIVE_FIXTURE_PACKAGE=/path/to/existing/pi-package node --test official-smoke/pi-native-catalog.test.mjs
```

The fixture starts a deterministic loopback directory endpoint and the real CLI
in RPC mode. Actual get_available_models calls read snapshots only. After the
endpoint's generation changes, the in-process timer makes new IDs appear under
the same PID and session ID; selected model, user override and messageCount=0
remain unchanged. It verifies startup with the synthetic private key file,
missing metadata deferral, live-process cancellation before exit, EOF shutdown
cancellation, no further requests after shutdown, network-failure retention,
and explicit offline restart failing with status 2. Original models.json
bytes/mtime and private key file bytes remain exact. The loopback server counts any non-directory
request as inference and requires zero. No real provider/model endpoint is used.

The first actual run failed only because it incorrectly required models-store.json
to be absent. Source inspection established the official empty-store read behavior
above. That failed assertion was replaced with exact `{}` bytes; no dynamic data
may be present. The subsequent run passed. A further real-process run strengthened
the cancellation check to prove abortion while the PID was still alive, then
separately checked cancellation on shutdown; it passed 1/1, zero skips, zero
inference requests. This is Linux JS CLI evidence, not onsite Windows loading,
task execution, or production functional acceptance. No paid turn was executed.

## Official references

- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/model-registry.ts#L55
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/provider-composer.ts#L618
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/provider-composer.ts#L242
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/models-store.ts
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/auth-storage.ts
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L488
- https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/docs/settings.md#resources
