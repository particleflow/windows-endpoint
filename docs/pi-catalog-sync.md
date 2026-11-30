# Pi catalog projection

`mergePiCatalog` is the pure model projection used by the native official Pi
extension. It adds only fully described new models, preserves existing model
metadata and overrides, rejects duplicate/malformed input, and never writes a
profile or chooses a model. Authentication and the bounded Magpie model-list GET
remain in the native extension's existing resolver; no OAuth, login, credential
copy or inference is added.

Current product preparation/startup follows
[native catalog wiring](pi-native-catalog-product-wiring.md). The selected
profile must be explicitly prepared while stopped.

The former replacement writer, lifecycle and their positive fixtures were
removed after caller verification. Their actual inherited-ACE failures and
refusal-only checkpoint remain in the
[historical ACL evidence](evidence/pi-catalog-acl.md). Strict descriptor/flag
negative tests remain in `test-support/pi-catalog-acl.test.mjs`; the actual
Windows native selected-deploy test reads and compares original settings,
models and auth ACLs exactly before and after preparation and Pi shutdown.
It changes no ACL. Historical replacement results do not qualify native refresh.
