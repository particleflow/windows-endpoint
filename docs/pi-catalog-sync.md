# Pi catalog projection

`mergePiCatalog` is the pure model projection used by the native official Pi
extension. It preserves active model IDs with incomplete metadata and existing
model definitions, rejects duplicate or malformed input, and never writes a
profile or chooses a model. Before registering models at startup, the extension
reads the selected profile's private key file and fetches the catalog within a
five-second limit. The in-memory key authenticates refreshes and is registered
with Pi for inference.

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
