# Vinext package requirements

Status: Accepted. Date: 2026-10-16.

Delivery status: V01-V11 are implemented in core 2.2.0 and the Vinext package
1.0.0. V12 is proposed data-adoption work and is
not implemented. See [ADR-0008](../adr/0008-vinext-package-and-schema-driven-client.md)
and the [setup and API guide](../vinext-package.md).

## Scope

An application using Vinext and a D1 binding should provide its Wrangler file,
one TypeScript or JSON declarative sync configuration, authentication/policy hooks and its UI.
Generation supplies the model, typed client factory, server authority endpoint
and optional PWA wiring. Portable CRUD/query behavior belongs to the core
package. Vinext integration belongs to `@mintcd/sync-engine-vinext`.

## Implementation requirements

| ID | Requirement | Observable acceptance criterion |
| --- | --- | --- |
| V01 | Keep the dedicated package layered on core. | Public browser imports load without Node, Vite or Cloudflare server modules. Core CRUD and collection APIs work independently of Vinext. Node build/generator and server composition have explicit exports. |
| V02 | Use a shared declarative logical contract. | One validated TypeScript or JSON/JSONC configuration supplies collection fields, scalar types, optional/null/enum constraints, primary keys and named indexes. `defineSyncConfig` preserves literal types and gives configuration suggestions. Client, worker and authority derive compatible codecs and operations from the same generated literal definition. Invalid references and unsupported declarations fail before writes. TS modules/imports execute only as trusted build configuration; JSON is never evaluated. Automatic selection rejects ambiguous TS/JSON defaults; explicit selection remains available. |
| V03 | Preserve IDE inference through the generated client factory. | Type checks accept known table/field names, compatible predicate values and correct CRUD data; reject unknown names, wrong values and primary-key patches. Selected result rows expose the requested fields. Existing engine status, synchronization, subscriptions and resolution methods remain available. |
| V04 | Preserve offline and authority semantics. | Queries read local visible records, including pending optimistic changes. Supported predicates use declared bounded index intervals. Unsupported predicates fail explicitly. CRUD methods return durable local operation identities and flow through authority policy and reconciliation. No raw database mutation bypass is introduced. |
| V05 | Generate the required runtime compositions. | Generation produces the shared model, public runtime configuration, specialized client factory, D1 mapping, server handler and App Router endpoint. PWA configuration additionally produces compatible worker options and uses the existing shell/build/registration integration. Page/worker sessions share the package's registry and IndexedDB lifecycle helper. |
| V06 | Keep authentication and merge decisions explicit. | An application-owned hook resolves trusted identity, authorizes the requested stream and provides policy. The initial hook scaffold rejects requests until configured. Client-provided account IDs do not authorize access. Server-only hooks, bindings and mapping modules never enter browser/worker output. |
| V07 | Validate Wrangler bindings without changing infrastructure. | The selected file and environment contain exactly one matching D1 binding. A missing environment binding cannot use a top-level database silently. The binding's migration directory is respected; no remote queries, database creation, Wrangler rewrite or migration application occurs during normal generation/build. |
| V08 | Preserve safe source generation and initial migrations. | Write/dry-run/check modes reuse ownership, lock, journal and rollback protections. Handwritten or edited generated files cause conflicts without partial output. Server scaffolds and initial migrations are create-once. A changed initial migration fails clearly and is never overwritten or applied automatically. |
| V09 | Preserve replica identity and account isolation. | Explicit bootstrap persists a stable client identity and enables the replica after initialization. Recovery requires existing state. Page/worker sessions hold registry leases until native writes drain. Logout disables the replica and establishes quiescence before optional deletion; account/stream switching cannot reuse another enabled replica. |
| V10 | Verify generated consumer behavior and packaging. | Tests compile generated client/server modules with runtime binding types, exercise local CRUD and authority decisions, and check generator conflicts and environment selection. PWA claims use the existing native browser integration evidence plus checks of the new composition. Clean package consumers resolve browser, worker, server, Node and Vite entry points. Published status is reported only after registry verification. |
| V11 | Discover an explicitly selected D1 schema into a reviewed local draft. | A separate command uses the project's installed Wrangler, explicitly selected local/remote location, binding/environment and allowlisted tables. Metadata-reading PRAGMAs produce draft fields, keys and indexes with source table names, unresolved logical types and unsupported-feature diagnostics. A query-port API supports caller-owned connections. Normal generation/dev/build never introspect remote databases. Discovery reads no application rows and performs no database writes. |

## Proposed data-adoption requirement

The following requirement describes future work. Schema discovery is available
as a draft-generation step; attaching existing tables and importing their data
are not implemented.

| ID | Requirement | Proposed acceptance criterion |
| --- | --- | --- |
| V12 | Separate schema discovery from data adoption. | Discovery does not subscribe every table or modify existing SQL layouts. Adoption explicitly maps existing tables into a supported sync representation and imports data through canonical history or a supported snapshot/bootstrap protocol. Fresh clients can receive those records. Identity, authorization, tenant boundaries and merge policy remain application-authored; authority-only genesis data is not treated as a substitute for canonical delivery. |

## Validation boundaries

Generated schema types are separate from Wrangler's environment/binding types.
IDE inference cannot prove runtime input validity, authentication or deployed
migration state; runtime codecs and server authorization remain required.

Queries initially support the core collection facade's declared index intervals
and result projection. They do not promise arbitrary JavaScript filters,
unbounded scans, joins, full-text search or storage-level column projection.
PWA background scheduling remains best effort under
[W01-W16](pwa.md); missing storage and unsupported browser capabilities are
reported explicitly.

Automatic schema evolution, legacy migration, direct SQL-export parsing and
existing-data adoption require separate implementations before these documents
can mark them as delivered. No remote discovery is claimed as executed during
local implementation checks.
