# Alter a store's schema, and easier node editing — design

Status: approved 2026-12-06.

## Intent

A user created the graph store `shop/products` in the web admin UI without a
schema, then wanted to add rules to it and found no way to: CharmeGo fixes a
store's schema at creation ("Optional; fixed for the store's lifetime" in
`CreateStoreRequest`). They also want creating, editing and deleting nodes to
be obvious in the UI. The goal is to manage a store's rules and its records
from the web UI without recreating the store or losing data.

## Goals

- Add, replace or remove the schema of an existing store, for every engine,
  without restarting the server, closing the store, or losing records.
- Refuse a schema that existing records violate; name the offending records
  (first five, as store opening already does) so the user can fix them.
- An "Edit schema" action on the store's Details tab, using the existing
  schema editor pre-filled with the current schema.
- Records tab: node create/edit/delete is visible per row and from a
  "New node" button; the record form uses the schema (required keys
  pre-filled, enum values as a drop-down).
- Other open tabs see the new schema promptly (catalog event).

## Non-goals

- Migrating or rewriting records to fit a new schema (no defaults, no
  coercion). The user fixes records first, then applies the schema.
- Renaming stores, changing a store's engine, vector dimension or metric.
- Schema versioning or history.
- Typed metadata storage (values stay text, as today).

## Anti-goals

- A schema change that lets a non-conforming record in: a write racing the
  change must not commit a record the new schema rejects.
- A failed change that leaves the store, its schema file and `catalog.json`
  disagreeing.

## Constraints

- Go 1.26, vendored dependencies, no new Go dependencies. Proto changes go
  through `go generate ./internal/server`; the frontend regenerates with
  `npm run generate` and commits `src/gen`.
- Existing pieces to reuse: `checkSchemaForEngine`, `checkStoredRecords`
  (stops after 5 violations), the `schemaStore` wrapper and `schemaPath`
  (`internal/store/schema.go`); `catalog.json` already stores each store's
  `Schema` and passes it as `store.Config.Schema` on open
  (`internal/catalog/catalog.go:285`).
- `DefinitionService` store RPCs need ADMIN on the database (proto comment).
  The web backend already allows every unary `DefinitionService` method
  (`web-ui/backend/webui/rpc.go:25`), so it needs no change beyond docs.
- Frontend rules from part 3 apply (`docs/superpowers/plans/2026-12-04-web-ui-3-app.md`
  Global Constraints): views reload on SSE `ready`, errors shown as
  `CODE: message`, one EventSource per tab.

## Approaches

1. **In-place change through a new RPC (chosen).** New
   `DefinitionService/AlterStoreSchema`. The store checks every record
   against the new schema while writes are blocked, saves it, and swaps it
   in. Keeps the store's name, data and history; no restart. Costs a
   full scan of the store per change, with writes paused for that time.
2. **Recreate and copy.** Create a new store with the schema, copy records
   across, drop the old one. Needs no server change, but loses the name
   (or needs rename support, which does not exist), doubles disk use during
   the copy, and is manual and error-prone. Rejected.
3. **Close and reopen with the new schema.** `resolveSchema` already checks
   records on open. Rejected: in-memory stores (`hnsw`, graph with
   `graph_journal = off`) lose their data when closed (TODO_LIST notes this).

The user chose approach 1, plus the Records tab polish.

## Design

### Store layer (`internal/store`)

- Every opened store is wrapped by the schema wrapper, even with no schema
  (`schema == nil` passes writes through unchanged), so the schema can be
  set later on any store. `SchemaOf` keeps returning nil for "no schema".
- The wrapper keeps what `schemaPath` needs (the store's `Config` path and
  engine). Nothing wraps a store again above the schema wrapper today
  (catalog and server use the value `store.Open` returns); keep it that way,
  since `SchemaOf`/`SetSchema` find the wrapper by type.
- New function `SetSchema(s Store, schema *Schema, commit func() error) error`:
  - `schema == nil` removes the schema (and its file, if any).
  - Validates with `checkSchemaForEngine` (edge rules need a graph engine).
  - Blocks writes for the duration: the wrapper holds an `RWMutex`; each
    schema-checked write (`Insert`, `Upsert`, `Update`, `Apply` — `Apply`
    already checks insert/upsert/update ops, `batch.go:327`) holds the read
    lock from schema check through commit; `SetSchema` takes the write lock.
    Reads and deletes are not blocked (a delete cannot violate a schema).
  - Runs `checkStoredRecords` against the new schema; on violations returns
    `ErrInvalid` naming up to five records and changes nothing.
  - Then, in this order: calls `commit` (the catalog saves `catalog.json`);
    if it fails, returns its error and changes nothing. Durable stores then
    write the schema file atomically (`schemaPath`), or remove it when the
    schema is nil. Finally the in-memory schema is swapped.
  - A schema equal to the current one (same `encode()` bytes, or both nil)
    is a no-op: no scan, `commit` is not called.
  - No context cancellation: the scan runs to completion (engines' scans take
    no context today). Controller's call.
- Errors: `ErrInvalid` (bad schema, wrong engine, violations), `ErrClosed`,
  the `commit` error, I/O errors.

**Which copy wins after a crash.** `catalog.json` is authoritative, as today:
on open, `catalog.json`'s schema is passed as `Config.Schema`, which
overrides the schema file, and `resolveSchema` re-checks records and
rewrites the file when they differ. Saving `catalog.json` first therefore
makes a crash between the two writes safe: no write happened in between
(writes are blocked), so the records already satisfy the catalog's schema.
If the schema-file write fails after `catalog.json` was saved, `SetSchema`
returns the error with the old schema still in memory; the next open
resolves to the catalog's (new) schema, which the records satisfy.

### Catalog (`internal/catalog`)

- New `Database.AlterStoreSchema(name string, schema *store.Schema) (StoreInfo, error)`:
  - Looks the store up under the catalog read lock, then calls
    `store.SetSchema` without holding the catalog lock, so the scan does not
    block other catalog operations (other stores and databases stay usable).
  - The `commit` callback takes the catalog write lock, checks the database
    and store still exist (`store.ErrNotFound` otherwise: dropped during the
    scan), sets the entry's `Schema`, saves `catalog.json` (restoring the
    in-memory manifest entry if the save fails) and publishes the new
    catalog event `StoreAltered` (db, store).
  - A no-op change (same schema) saves nothing and publishes nothing.
  - Two concurrent alters of one store serialize on the store's lock.
- Errors: `store.ErrNotFound` (database or store), `ErrInvalid`, `ErrClosed`.

### Server and proto

- `rpc AlterStoreSchema(AlterStoreSchemaRequest) returns (AlterStoreSchemaResponse)`
  in `DefinitionService`.
  - `AlterStoreSchemaRequest { StoreRef store = 1; Schema schema = 2; }`:
    `store` required; `schema` unset removes the schema (the RPC is new, so
    no old client sends it by accident).
  - `AlterStoreSchemaResponse { StoreInfo store = 1; }`.
  - Needs ADMIN on the database, as other store DDL.
  - Status codes: `INVALID_ARGUMENT` (bad schema, violations: the message
    names the records), `NOT_FOUND`, `PERMISSION_DENIED`, `UNAVAILABLE` on
    shutdown.
- `CatalogKind`: add `CATALOG_KIND_STORE_ALTERED = 6;`, delivered on the
  catalog feed like `STORE_CREATED`.
- Update the `CreateStoreRequest.schema` comment ("Optional; can be changed
  later with AlterStoreSchema").
- Docs: `docs/API.md` (RPC, event kind), `docs/WEBUI.md` (nothing new for
  the backend beyond listing the method in examples if helpful),
  `TODO_LIST.md` (tick the "Change the schema of an existing store" item).

### Web backend

- No code change (the method is allowed by service name). A test that
  `AlterStoreSchema` passes through end to end is welcome.

### Frontend (`web-ui/frontend`)

- `src/lib/schema.ts`: `draftFromSchema(s: Schema | undefined): SchemaDraft`,
  the inverse of `buildSchema` (round-trips). An all-empty draft means
  "remove the schema".
- Details tab: "Edit schema" button, shown to everyone who can open the
  store: the UI does not know a non-superuser's grants (no "who am I" RPC
  yet), so the server enforces ADMIN and `PERMISSION_DENIED` shows inline.
  Controller's call. It opens `SchemaEditor` filled from the
  current schema, with Save and Cancel. Save calls `AlterStoreSchema`;
  errors (including the violation list) show inline as `CODE: message`;
  success re-reads the description. Removing every rule asks for
  confirmation ("Remove the schema from <store>?").
- Live: on a `STORE_ALTERED` catalog event for the open store, the store page
  re-reads `DescribeStore`, so Details, the record form and Search see the
  new schema. The sidebar ignores it (no list change).
- Records tab:
  - A "New node" button above the table (graph engines; "New record" for
    vector engines) opens the record form empty.
  - Each row has Edit and Delete actions. Edit opens the form with that
    record; Delete asks for confirmation inline, then deletes.
  - The form moves to a side panel beside the table, with Save
    (insert for new, update for existing), Upsert, Delete and Close.
  - With a schema: required fields appear pre-filled as metadata rows (key
    fixed, value empty), enum fields offer a drop-down of allowed values,
    bool fields a true/false select; unknown keys can be added only when
    the schema allows them. Client-side checks mirror only "required key
    present" and "enum value allowed"; values are sent as typed and the
    server canonicalizes and judges types (no TypeScript copy of
    `Field.canonical`). Controller's call.
- The tab that saved a schema re-reads on the RPC response and again on its
  own `STORE_ALTERED` event; the second read is harmless. Controller's call.

## Left to the builder

- Exact component structure and CSS of the side panel.
- How the Go tests force a write to race `SetSchema` (e.g. a hook in tests).
- Whether `draftFromSchema` lives beside `buildSchema` or in its own file.
