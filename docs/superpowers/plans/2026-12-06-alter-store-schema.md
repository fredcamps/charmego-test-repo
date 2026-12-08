# Alter Store Schema and Node Editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an admin add, replace or remove the schema of an existing store in place (new `AlterStoreSchema` RPC), edit it from the web UI's Details tab, and make node create/edit/delete obvious and schema-aware in the Records tab.

**Architecture:** The store layer always wraps a store in the schema wrapper and gains `SetSchema`, which blocks schema-checked writes, scans records, runs a commit callback (catalog saves `catalog.json` first), writes the schema file, and swaps. The catalog exposes `Database.AlterStoreSchema` and publishes a new `StoreAltered` event; the server adds the RPC and `CATALOG_KIND_STORE_ALTERED`. The React app regenerates types, adds an "Edit schema" editor and reworks the Records tab.

**Tech Stack:** Go 1.26 (vendored, no new deps), buf codegen (`go generate ./internal/server`), React 19 + TypeScript + protobuf-es v2 + Vitest in `web-ui/frontend`.

**Spec:** [docs/superpowers/specs/2026-12-06-alter-store-schema-design.md](../specs/2026-12-06-alter-store-schema-design.md)

## Global Constraints

- Go: no new dependencies; regenerate Go code with `go generate ./internal/server`; `go test -race ./...` passes.
- Frontend: regenerate with `npm run generate` in `web-ui/frontend` and commit `src/gen`; `npm test`, `npm run typecheck`, `npm run build` pass with pristine output.
- `catalog.json` is authoritative; save order is `catalog.json`, then the schema file, then the in-memory swap.
- A no-op change (same `encode()` bytes, or both nil) scans nothing, saves nothing, publishes nothing.
- Store DDL needs ADMIN on the database. Violations → `INVALID_ARGUMENT` naming up to 5 records (`maxReportedViolations`).
- New proto values exactly: `rpc AlterStoreSchema(AlterStoreSchemaRequest) returns (AlterStoreSchemaResponse);`, `message AlterStoreSchemaRequest { StoreRef store = 1; Schema schema = 2; }`, `message AlterStoreSchemaResponse { StoreInfo store = 1; }`, `CATALOG_KIND_STORE_ALTERED = 6;`.
- Frontend rules from part 3 stay: errors as `CODE: message`, views reload on SSE `ready` (not `reset`), one EventSource per tab.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (omitted below).

## Review Focus

1. **A write racing a schema change** (insert of a record that the new schema rejects, issued while `SetSchema` scans): it either commits before the scan (and the scan then rejects the schema) or is rejected by the new schema — never a committed violating record. Test in Task 1.
2. **Store dropped (or database dropped) while its schema is being changed**: the alter returns NOT_FOUND and `catalog.json` gains no entry for the dropped store. Test in Task 2.
3. **Restart after a change and after a removal**: the reopened store has the new schema / no schema, for a durable graph store and for an in-memory `hnsw` store's catalog entry. Test in Task 2.
4. **Editing a schema whose enum values contain spaces (or a comma), and removing every rule**: the editor round-trips the current schema exactly; a schema with an enum value containing a comma (possible through the API, not the editor) cannot round-trip, so "Edit schema" shows "This schema has enum values containing commas; change it through the API." instead of the editor; an empty draft asks "Remove the schema from <store>?" and sends no `schema`. Test in Task 4.
5. **Record form on a store whose schema changes while the form is open**: the form picks up the new required/enum fields after `STORE_ALTERED` without losing typed values for keys that still exist. Test in Task 5.

---

### Task 1: Store layer — SetSchema

**Files:**
- Modify: `internal/store/schema.go` (wrapper, `withSchema`, `SchemaOf`, new `SetSchema`), `internal/store/store.go:218-235` (always wrap), `internal/store/batch.go:327` (`Apply` under the read lock)
- Test: `internal/store/schema_test.go`

**Interfaces:**
- Produces: `func SetSchema(s Store, schema *Schema, commit func() error) error` in package `store`. `schema == nil` removes the schema. `commit` may be nil (no catalog). Errors: `ErrInvalid` (invalid schema, edge rule on a vector engine, stored records violate it, or `s` is not a store returned by `Open`), `ErrClosed`, the `commit` error unchanged, I/O errors. `SchemaOf(s)` keeps returning nil for "no schema".

- [ ] **Step 1: Write the failing tests** in `schema_test.go`:

```go
func TestSetSchema_addReplaceRemove(t *testing.T)      // every engine (reuse TestSchemaStore_everyEngine's engine table): open with no schema, insert a record with metadata name=a; SetSchema(required name:string) → nil; SchemaOf equals it; Insert without name → ErrInvalid; SetSchema(nil) → nil; SchemaOf == nil; Insert without name → nil
func TestSetSchema_violationsChangeNothing(t *testing.T) // 7 records lacking "name"; SetSchema(required name) → errors.Is ErrInvalid and the message names exactly 5 records; SchemaOf unchanged; commit not called
func TestSetSchema_commitOrderAndFailure(t *testing.T)  // durable graph store: commit returns errBoom → SetSchema returns errBoom, schema file unchanged, SchemaOf unchanged; commit ok → file "<path>.schema.json" written after commit ran (commit observes the old file content); SetSchema(nil) removes the file
func TestSetSchema_noOp(t *testing.T)                   // SetSchema(same schema) and SetSchema(nil) on a schema-less store → nil, commit never called
func TestSetSchema_edgeRuleOnVectorStore(t *testing.T)  // hnsw + schema with Edges → ErrInvalid
func TestSetSchema_racingWrite(t *testing.T)            // Review Focus 1: run SetSchema(required name) concurrently with 200 Inserts of records lacking "name" (go test -race); afterwards either SetSchema failed with ErrInvalid, or every stored record has "name" — scan the store to assert no violating record is stored under the new schema
func TestSetSchema_reopenUsesNewSchema(t *testing.T)    // durable graph store: SetSchema, Close, Open with Config.Schema nil → SchemaOf equals the new schema (file read)
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./internal/store -run 'TestSetSchema' -race` → undefined: SetSchema.

- [ ] **Step 3: Implement.** `withSchema(inner Store, schema *Schema, cfg Config) Store` always wraps (called for every `Open`, schema may be nil); the wrapper keeps `cfg.Path`, `cfg.Engine` and a `sync.RWMutex`. `Insert`/`Upsert`/`Update`/`Apply` hold the read lock across `schema.apply` and the inner write; a nil schema passes records through unchanged. `SetSchema` takes the write lock, then: `checkSchemaForEngine` (non-nil schema); no-op check on `encode()` bytes; `checkStoredRecords`; `commit()`; write the file with `fsutil.WriteFileAtomic(schemaPath(cfg), ...)` or `os.Remove` (ignore `ErrNotExist`) for nil; swap. `SchemaOf` returns nil when the wrapper's schema is nil. `clone` stays nil-safe. Keep the `analyticalSchemaStore` split.

- [ ] **Step 4: Run, expect PASS** — `go test -race ./internal/store/...` → ok (existing tests too).

- [ ] **Step 5: Commit** — `feat(store): change a store's schema in place with SetSchema`

---

### Task 2: Catalog — AlterStoreSchema and StoreAltered

**Files:**
- Modify: `internal/catalog/catalog.go`, `internal/changefeed/changefeed.go` (new kind + routing)
- Test: `internal/catalog/catalog_test.go`, `internal/changefeed/changefeed_test.go`

**Interfaces:**
- Consumes: `store.SetSchema` (Task 1).
- Produces: `func (d *Database) AlterStoreSchema(name string, schema *store.Schema) (StoreInfo, error)`; `changefeed.StoreAltered` (appended after `AccessChanged`, so existing values keep their numbers), routed exactly like `StoreCreated`/`StoreDropped` (subscribers of that database that want that store).

- [ ] **Step 1: Write the failing tests**

```go
// catalog_test.go
func TestDatabase_alterStoreSchema(t *testing.T)        // create graph store "g" without schema, insert {name:a}; AlterStoreSchema("g", required name) → info.Schema equals it; Stores() shows it; broker subscriber of the database gets one StoreAltered for "g"
func TestDatabase_alterStoreSchemaReopen(t *testing.T)  // Review Focus 3: alter, close catalog, reopen → Stores() schema equals new; then AlterStoreSchema(nil), reopen → nil. Also an hnsw store: catalog.json entry after alter has the schema (reopen shows it, data empty is fine)
func TestDatabase_alterStoreSchemaErrors(t *testing.T)  // unknown store → store.ErrNotFound; violations → store.ErrInvalid, catalog.json unchanged, no event; same schema twice → second call publishes nothing and does not rewrite catalog.json (compare mtime/bytes)
func TestDatabase_alterStoreSchemaDroppedDuringScan(t *testing.T) // Review Focus 2: drop the store from inside the commit window (use a test hook or a store large enough plus a goroutine; builder's choice) → ErrNotFound, catalog.json has no entry for it
// changefeed_test.go
func TestPublishCatalog_storeAlteredRouting(t *testing.T) // StoreAltered reaches a subscriber of (db, store) and not the catalog feed ("") or another database
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./internal/catalog ./internal/changefeed -run 'Alter|storeAltered'`.

- [ ] **Step 3: Implement.** `AlterStoreSchema` takes `c.mu.RLock` only to check `usable()` and fetch the store, releases it, then calls `store.SetSchema(st, schema, commit)`. `commit` takes `c.mu.Lock`, checks `usable()` and that the entry still exists (`store.ErrNotFound` otherwise), sets `entry.Schema`, saves the manifest (on save failure restore the previous `entry.Schema` and return the error), then `c.publish(d.name, name, changefeed.StoreAltered)`. Return the store's `StoreInfo` (same shape as `Stores()`). Map `ErrClosed` as other methods do.

- [ ] **Step 4: Run, expect PASS** — `go test -race ./internal/catalog/... ./internal/changefeed/...`.

- [ ] **Step 5: Commit** — `feat(catalog): alter a store's schema and publish StoreAltered`

---

### Task 3: Proto, server RPC, docs

**Files:**
- Modify: `internal/server/proto/charmego/v1/charmego.proto`, generated `internal/server/gen/...` (via `go generate ./internal/server`), `internal/server/services.go`, `internal/server/monitor.go:396-410` (`fromCatalogKind`), `docs/API.md`, `TODO_LIST.md:47`, `INTERNAL_PACKAGES.md` (store/catalog API lines, if they list functions)
- Test: `internal/server/server_test.go`, `internal/server/monitor_test.go`, `web-ui/backend/webui/rpc_test.go`

**Interfaces:**
- Consumes: `Database.AlterStoreSchema`, `changefeed.StoreAltered` (Task 2); existing `toSchema`, `fromStoreInfo` (`internal/server/validate.go`).
- Produces: `DefinitionService/AlterStoreSchema` with the exact proto from Global Constraints; `CatalogKind_CATALOG_KIND_STORE_ALTERED`. `CreateStoreRequest.schema` comment becomes `// Optional; change it later with AlterStoreSchema.`

- [ ] **Step 1: Write the failing tests**

```go
// server_test.go
func TestAlterStoreSchema(t *testing.T)            // admin: create graph store, insert {name:a}; AlterStoreSchema(required name) → resp.Store.Schema matches; DescribeStore shows it; Insert without name → INVALID_ARGUMENT; AlterStoreSchema with schema unset → DescribeStore schema nil
func TestAlterStoreSchema_errors(t *testing.T)     // no store ref → INVALID_ARGUMENT; unknown store → NOT_FOUND; violations → INVALID_ARGUMENT whose message contains a violating record id; user with READ (not ADMIN) on the database → PERMISSION_DENIED; edge rule on hnsw → INVALID_ARGUMENT
// monitor_test.go
func TestWatch_storeAltered(t *testing.T)         // Watch(database, stores=[g]) receives catalog kind CATALOG_KIND_STORE_ALTERED for g after AlterStoreSchema
// web-ui/backend/webui/rpc_test.go
func TestRPC_alterStoreSchemaPassesThrough(t *testing.T) // POST /api/v1/rpc/DefinitionService/AlterStoreSchema {"store":{...},"schema":{"fields":{"name":{"type":"FIELD_TYPE_STRING","required":true}}}} → 200 with store.schema.fields.name
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./internal/server ./web-ui/... -run 'AlterStoreSchema|storeAltered|alterStoreSchema'`.

- [ ] **Step 3: Implement.** Proto changes (exact values from Global Constraints) and `go generate ./internal/server`. `definitionService.AlterStoreSchema`: `validateRef`, `d.database(ctx, "store.database", db, PrivilegeAdmin)`, `toSchema(req.GetSchema())` (nil when unset), `db.AlterStoreSchema`, `d.status(err)`, `fromStoreInfo`. `fromCatalogKind` maps `StoreAltered`. Docs: `docs/API.md` gets the RPC (request/response tables, ADMIN, errors, the 5-record violation message, the no-op rule) and the new catalog kind in the Watch section; tick the `TODO_LIST.md` item "Change the schema of an existing store through the catalog".

- [ ] **Step 4: Run, expect PASS** — `go test -race ./...` → ok.

- [ ] **Step 5: Commit** — `feat(server): AlterStoreSchema RPC and STORE_ALTERED events`

---

### Task 4: Web UI — Edit schema on the Details tab

**Files:**
- Modify: `web-ui/frontend/src/gen/` (`npm run generate`), `src/lib/schema.ts`, `src/lib/schema.test.ts`, `src/stores/DetailsTab.tsx`, `src/stores/StorePage.tsx`
- Test: `src/stores/details.test.tsx` (create)

**Interfaces:**
- Consumes: `DefinitionService.method.alterStoreSchema`, `CatalogKind.STORE_ALTERED` (generated); `SchemaEditor` (`src/stores/SchemaEditor.tsx`), `buildSchema`, `SchemaDraft`, `emptyDraft` (`src/lib/schema.ts`).
- Produces: `export function hasCommaEnumValue(s: Schema | undefined): boolean` and `export function draftFromSchema(s: Schema | undefined): SchemaDraft` in `src/lib/schema.ts` — fields sorted by name; enum values joined so `enumValues()` splits them back (round-trip); weights as strings (`""` when unset); `directed` `"any" | "directed" | "undirected"`. StorePage re-reads `DescribeStore` on a catalog `STORE_ALTERED` event whose `database`/`store` match the open store.

- [ ] **Step 1: Write the failing tests**

```ts
// schema.test.ts
test("draftFromSchema round-trips through buildSchema")      // schema with name: string required, status: enum ["open now", "closed"], edges min 0 max 10 directed → buildSchema(draftFromSchema(s)).schema deep-equals s's init shape
test("hasCommaEnumValue detects values the editor cannot round-trip") // enum ["a,b"] → true; ["open now"] → false
test("draftFromSchema of undefined is the empty draft")
// details.test.tsx
test("Edit schema opens the editor filled with the current schema")
test("Save sends AlterStoreSchema and shows the new schema")   // body {store:{database,store}, schema:{fields:{name:{type:"FIELD_TYPE_STRING",required:true}}}}
test("violation error is shown inline")                          // apiError(400,"INVALID_ARGUMENT","stored records do not satisfy the schema: p1 ...") → text "INVALID_ARGUMENT: stored records…"
test("a schema with a comma in an enum value is not editable here")  // shows "This schema has enum values containing commas; change it through the API."
test("removing every rule asks for confirmation and sends no schema") // Review Focus 4: confirm text "Remove the schema from products?"; request body has no "schema" key
test("STORE_ALTERED for the open store re-reads DescribeStore")  // emit catalog {kind:"CATALOG_KIND_STORE_ALTERED", database, store} → second DescribeStore call; an event for another store → no call
```

- [ ] **Step 2: Run, expect FAIL** — `npx vitest run src/lib/schema.test.ts src/stores/details.test.tsx`.

- [ ] **Step 3: Implement.** Details tab: "Edit schema" button → `SchemaEditor` (edge rule only for graph engines) with Save/Cancel; Save runs `buildSchema`, shows its errors, else calls `rpc(DefinitionService.method.alterStoreSchema, {store, schema})`; on success tells StorePage to re-read (callback prop). StorePage handles `STORE_ALTERED` in its existing `useLiveEvents` handler, guarded by its sequence counter.

- [ ] **Step 4: Run, expect PASS** — `npm test && npm run typecheck && npm run build` in `web-ui/frontend`.

- [ ] **Step 5: Commit** — `feat(web-ui): edit a store's schema from the Details tab`

---

### Task 5: Web UI — Records tab node editing

**Files:**
- Modify: `src/stores/RecordsTab.tsx`, `src/lib/record.ts`, `src/lib/record.test.ts`, `src/styles.css`
- Test: `src/stores/records.test.tsx`

**Interfaces:**
- Consumes: `buildRecord`, `RecordDraft` (`src/lib/record.ts`); the store's `Schema` from `DescribeStore` (passed to RecordsTab as today with the store info).
- Produces: `export function draftWithSchema(d: RecordDraft, s: Schema | undefined): RecordDraft` in `src/lib/record.ts` — adds an empty metadata row for every required field missing from `d` (in field-name order), keeps existing rows and values; `export function schemaProblems(d: RecordDraft, s: Schema | undefined): string[]` — exactly `"<key> is required"` for a missing/empty required key, `"<key> must be one of: a, b"` for a disallowed enum value, `"<key> is not in the schema"` when `allowUnknown` is false. Labels: "New node" (graph engines) / "New record" (vector engines); row actions "Edit" and "Delete"; panel buttons "Save", "Upsert", "Delete", "Close". "Save" = Insert for a new record, Update for an opened one.

- [ ] **Step 1: Write the failing tests**

```ts
// record.test.ts
test("draftWithSchema adds required keys and keeps typed values")
test("schemaProblems: required, enum, unknown key")
// records.test.tsx
test("New node opens an empty panel and Save inserts")
test("row Edit opens the record and Save updates")
test("row Delete asks for confirmation, then deletes")
test("enum fields render a select of allowed values; bool fields true/false")
test("schema problems block the request")                       // missing required → "name is required", no Insert call
test("schema change while editing keeps typed values")           // Review Focus 5: type name=x, emit STORE_ALTERED + new DescribeStore adding required "price" → panel shows name=x and an empty price row
```

- [ ] **Step 2: Run, expect FAIL** — `npx vitest run src/lib/record.test.ts src/stores/records.test.tsx`.

- [ ] **Step 3: Implement.** Toolbar: the "New node"/"New record" button beside Get by ID. Each row gets Edit/Delete buttons (Delete inline confirm). The form becomes a side panel (`.record-panel`, CSS grid beside the table); it applies `draftWithSchema` when opened and when the schema changes, renders a `<select>` for enum and bool fields, and blocks Save/Upsert on `schemaProblems` (shown as a list). Existing behaviour (live updates, paging, deleted marker) stays.

- [ ] **Step 4: Run, expect PASS** — `npm test && npm run typecheck && npm run build`.

- [ ] **Step 5: Final check and commit.** Also `go test -race ./...` from the repo root. Commit — `feat(web-ui): node editing panel with schema-aware form`.
