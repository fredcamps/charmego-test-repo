# Rename a database (server) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A superuser can rename a database with `DefinitionService/RenameDatabase`; its stores, data and grants move to the new name, open watchers are told, and a crash mid-rename is finished on the next start.

**Architecture:** The catalog does the rename under its write lock: it saves `catalog.json` with the entry moved and a `renamed_from` marker, closes the stores that keep files, renames the directory, reopens them, and swaps in a new `*Database` (in-memory stores move over still open). Once the catalog step took effect, the server copies the grants, revokes the old ones, then clears the marker (`FinishRename`); startup finishes any rename still marked. A new changefeed kind, `DatabaseRenamed`, carries the new name to Watch streams and to the web backend's SSE.

**Tech Stack:** Go 1.26 (vendored, no new dependencies), gRPC + protobuf (`go generate ./internal/server`), protobuf-es v2 in `web-ui/frontend` (`npm run generate`, commit `src/gen`).

**Spec:** `docs/superpowers/specs/2026-12-06-graph-canvas-editor-design.md`, section "Part 1: `RenameDatabase` (server)" and its "Decisions after the builder check".

## Global Constraints

- Branch `feat/web-ui`. Never push or merge. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Go 1.26, vendored, no new Go dependencies. Proto changes go through `go generate ./internal/server`; then `cd web-ui/frontend && npm run generate` and commit `src/gen`.
- `rpc RenameDatabase(RenameDatabaseRequest) returns (RenameDatabaseResponse);` in `DefinitionService`; `message RenameDatabaseRequest { string name = 1; string new_name = 2; }` (both required); `message RenameDatabaseResponse {}`. Needs superuser.
- Status codes: `INVALID_ARGUMENT` (invalid name, or `new_name` equal to `name`), `NOT_FOUND` (`name` missing), `ALREADY_EXISTS` (`new_name` taken), `FAILED_PRECONDITION` (renaming the default database), `UNAVAILABLE` (shutdown).
- Marker field: `RenamedFrom string \`json:"renamed_from,omitempty"\`` on `databaseEntry`; no catalog version bump.
- Event: `changefeed.DatabaseRenamed`, appended after `StoreAltered`; proto `CATALOG_KIND_DATABASE_RENAMED = 7;` and `string new_name = 5;` on `CatalogChange`.
- Stores closed and reopened during a rename are exactly those whose `store.Config.Path` is non-empty (graph/graph-olap with `graph_journal = true`, every `diskann`). `hnsw` and graph with `graph_journal = false` stay open.
- Online order: save catalog with marker → rename directory → reopen stores → copy grants (only if the rename took effect) → revoke old grants → `FinishRename`.
- `Auth.CopyGrants(from, to)` overwrites grants users already have on `to`; grants on `*` are never touched.
- A failure only ever loses access, never grants it. No acknowledged write is lost.
- Web backend reset reason for a renamed database: `"database renamed"`.

## Review Focus

1. **Rename while writes run on the database's stores (disk and in-memory).** Every acknowledged write is present under the new name after a reopen; failed writes fail with `ErrClosed`/`ErrNotFound` (`UNAVAILABLE`/`NOT_FOUND`). Test in Task 2 (`TestCatalog_renameRacingWrites`).
2. **The directory rename fails** (e.g. a permission error). The catalog rolls back to the old name, the stores work again, the copied grants are removed, and the call fails. Tests in Task 2 (`TestCatalog_renameDirFailureRollsBack`) and Task 3 (`TestRenameDatabase_failureKeepsGrants`).
3. **Reusing the old name.** After a rename, `CreateDatabase(old)` succeeds and the new database has none of the moved grants; while a rename is still pending (marker present), `CreateDatabase(old)` and `RenameDatabase(x, old)` fail with `ErrExists`. Tests in Task 2 (`TestCatalog_pendingRenameReservesOldName`) and Task 3 (`TestRenameDatabase_grantsMove`).
4. **Commit events of stores that stayed open.** After renaming, an insert into an `hnsw` store publishes under the new database name. Test in Task 2 (`TestCatalog_renamePublishesUnderNewName`).
5. **Watch on the old database during the rename.** It receives `DATABASE_RENAMED` with `new_name`, nothing after it, then `NOT_FOUND`; the web backend sends `reset {"reason":"database renamed"}`. Tests in Task 4.

---

### Task 1: `DatabaseRenamed` in the changefeed

**Files:**
- Modify: `internal/changefeed/changefeed.go` (kinds at :37-45, `Event`, `PublishCatalog` at :178, package doc at :9-13)
- Test: `internal/changefeed/changefeed_test.go`

**Interfaces:**
- Produces: `changefeed.DatabaseRenamed CatalogKind` (value 7, after `StoreAltered`); `Event.NewName string` (set only for `DatabaseRenamed`); `func (b *Broker) PublishRename(database, newName string)`.

- [ ] **Step 1: Write the failing test** `TestBroker_databaseRenamed`: subscribe a catalog feed (`Filter{}`), a subscriber of `"shop"`, and a subscriber of `"other"`. `b.PublishRename("shop", "store2")`. Assert: the catalog feed and the `shop` subscriber each receive one event with `*Catalog == DatabaseRenamed`, `Database == "shop"`, `NewName == "store2"`, `Store == ""`; the `shop` subscription's channel is then closed with `Lagged() == false`; the `other` subscriber receives nothing and stays open.
- [ ] **Step 2: Run** `go test ./internal/changefeed -run TestBroker_databaseRenamed` — expect a compile failure (`PublishRename` undefined).
- [ ] **Step 3: Implement.** Add the kind and `NewName`; `PublishRename` routes exactly like `DatabaseDropped` in `PublishCatalog` (send to catalog feed; send to subscribers of `database`, then `endLocked(sub, false)`). Update the package doc's routing bullet to name `DatabaseRenamed` next to `DatabaseDropped`.
- [ ] **Step 4: Run** `go test ./internal/changefeed` — PASS.
- [ ] **Step 5: Commit** `feat(changefeed): DatabaseRenamed event`.

---

### Task 2: `Catalog.RenameDatabase` with crash recovery

**Files:**
- Modify: `internal/catalog/catalog.go`
- Test: `internal/catalog/catalog_test.go`

**Interfaces:**
- Consumes: `changefeed.Broker.PublishRename(database, newName string)` (Task 1).
- Produces:
  - `func (c *Catalog) RenameDatabase(name, newName string) error`
  - `func (c *Catalog) PendingRenames() map[string]string` — new name → old name, for every entry with a marker; empty map (not nil) when none.
  - `func (c *Catalog) FinishRename(newName string) error` — clears the marker of `newName` and saves; a no-op returning nil if `newName` has no marker; `store.ErrNotFound` if `newName` is not a database; `store.ErrClosed`.

**Design decisions for this task (from the spec, made concrete):**
- `databaseEntry` gains `RenamedFrom string \`json:"renamed_from,omitempty"\``. `load` validates a non-empty `RenamedFrom` with `config.ValidateName("database", …)`.
- **Name holder.** `type nameRef struct{ p atomic.Pointer[string] }` with `load() string` / `set(string)`. Each `*Database` gets `ref *nameRef`; `storeConfig` takes `ref *nameRef` instead of `db string`, builds the directory from `ref.load()` at call time, and its `OnCommit` closure calls `b.PublishCommit(ref.load(), name, commit)`. The rename sets the holder to `newName` under the catalog write lock, and the new `*Database` shares the same `ref`.
- **Old handles.** `Database` gains `renamedTo string` (guarded by `catalog.mu`); `usable()` returns `fmt.Errorf("%w: database %q was renamed to %q", store.ErrNotFound, d.name, d.renamedTo)` when set.
- **`RenameDatabase` under `c.mu.Lock()`, in order:**
  1. `config.ValidateName` both names (`ErrInvalid`); `name == newName` → `ErrInvalid`; closed → `ErrClosed`; `name == settings.DefaultDatabase` → `ErrInvalid` ("the default database %q cannot be renamed"); `name` missing → `ErrNotFound`; `newName` exists, or equals the `RenamedFrom` of any entry → `ErrExists`; the entry of `name` itself has a marker → `ErrInvalid` ("database %q has an unfinished rename").
  2. Move the manifest entry to `newName` with `RenamedFrom = name`; `save()`. On failure restore the manifest and return the error: nothing changed.
  3. Close each store whose `storeConfig(...).Path != ""`; collect close errors.
  4. `c.renameDir(oldDir, newDir)` (field `renameDir func(oldpath, newpath string) error`, set to `os.Rename` in `Open`; tests replace it). If `databases/<name>` does not exist (a database with no store directories), skip the rename. **On failure, roll back:** move the entry back to `name` without a marker, `save()`, reopen the closed stores at the old paths into the same `*Database`, and return the rename error joined with any rollback error. If the rollback save fails, mark the old `*Database` `renamedTo = newName`, drop it from `c.databases`, and return both errors: the marker stays and the next `Open` finishes the rename.
  5. Set `ref` to `newName`; reopen the closed stores from the new paths. A store that fails to reopen is left out of the new `*Database`; its error is returned (joined, naming the store) after steps 6–7 still run, and the next `Open` reopens it.
  6. Build the new `*Database{name: newName, ref: same ref, stores: open in-memory stores + reopened stores}`; set `old.renamedTo = newName`; replace the map key.
  7. `c.broker.PublishRename(name, newName)` (if a broker is set), last, still under the lock.
- The marker is **not** cleared here; the server calls `FinishRename` after moving grants.
- `CreateDatabase(name)` returns `ErrExists` ("database %q is being renamed to %q") while some entry has `RenamedFrom == name`.
- **Crash recovery in `Open`**, after `load` and before `removeLeftovers`, for each entry with `RenamedFrom`: old dir exists and new does not → `os.Rename` (via `c.renameDir`); both exist → return `fmt.Errorf("%w: both %s and %s exist for the rename of %q to %q", store.ErrInvalid, …)`; otherwise nothing. The marker stays (the server clears it).
- Package doc: add bullets for renaming and the marker; method doc comments state pre/postconditions and errors as the other methods do.

- [ ] **Step 1: Write the failing tests** in `internal/catalog/catalog_test.go`:
  - `TestCatalog_renameEveryEngine`: database `shop` with one store per engine (graph, graph-olap, hnsw, diskann; diskann/hnsw records with `Vector: []float32{1, 2}`), one record each. `RenameDatabase("shop", "store2")`. Assert: `Databases()` is `["default", "store2"]`; every store's `Get("1")` succeeds via `database(t, c, "store2")`; `databases/shop` no longer exists and `databases/store2` does; the old `*Database`'s `Store("graph")` and `Stores()` fail with `store.ErrNotFound`; a disk-backed store handle obtained before the rename returns `store.ErrClosed` on `Insert`; the hnsw handle obtained before still works (same store).
  - `TestCatalog_renameGraphJournalOff`: settings `GraphJournal = false`; graph store `g` in `shop` with a record; rename; record present under `store2`.
  - `TestCatalog_renameReopen`: rename `shop`→`store2` (graph + diskann stores with records), `FinishRename("store2")`, `Close`, `Open` the same settings: records present under `store2`, `PendingRenames()` is empty, `catalog.json` does not contain `"renamed_from"`.
  - `TestCatalog_renameMarkerUntilFinished`: after `RenameDatabase`, `PendingRenames()` equals `map[string]string{"store2": "shop"}`; after `FinishRename("store2")` it is empty; `FinishRename("store2")` again returns nil; `FinishRename("missing")` is `store.ErrNotFound`.
  - `TestCatalog_renameErrors`: table over `RenameDatabase` → `("default","x")` `ErrInvalid`; `("shop","shop")` `ErrInvalid`; `("shop","bad name")` `ErrInvalid`; `("missing","x")` `ErrNotFound`; `("shop","other")` with `other` existing `ErrExists`; `("shop","default")` `ErrExists`; after `Close`, `ErrClosed`.
  - `TestCatalog_pendingRenameReservesOldName`: rename `shop`→`store2` without `FinishRename`: `CreateDatabase("shop")` and `RenameDatabase("other","shop")` → `ErrExists`; `RenameDatabase("store2","x")` → `ErrInvalid`. After `FinishRename("store2")`, `CreateDatabase("shop")` succeeds and has no stores.
  - `TestCatalog_renameCrashBeforeDirRename`: create `shop` with a graph store and a record, `Close`. Edit `catalog.json` (decode into `map[string]any`, move `databases.shop` to `databases.store2` with `"renamed_from": "shop"`, write back). `Open`: record present under `store2`; `databases/shop` gone; `PendingRenames()` is `{"store2": "shop"}`.
  - `TestCatalog_renameCrashBothDirsExist`: same setup, but also `os.MkdirAll(databases/store2)` before `Open`: `Open` fails with `store.ErrInvalid` and the message contains both paths.
  - `TestCatalog_renameDirFailureRollsBack`: set `c.renameDir = func(string, string) error { return errors.New("boom") }`; `RenameDatabase("shop","store2")` returns an error containing `boom`; `Databases()` is `["default","shop"]`; the graph store under `shop` accepts `Insert` and has its earlier record; `PendingRenames()` is empty; after `Close` and `Open`, `shop` is still there with its record.
  - `TestCatalog_renamePublishesUnderNewName`: catalog with a broker; `shop` with an hnsw store `v`; subscribe the catalog feed and `Filter{Database: "shop"}` and `Filter{Database: "store2"}` (the last one before the rename). Rename. The `shop` subscriber receives `DatabaseRenamed` with `NewName == "store2"` and is ended; the catalog feed receives it too. Then `Insert` into `v` (via `store2`): the `store2` subscriber receives a change event with `Database == "store2"`; repeat with a journaled graph store to cover reopened stores.
  - `TestCatalog_renameRacingWrites`: `shop` with a journaled graph store `g` and an hnsw store `v`; two goroutines insert into handles taken before the rename (`id` = counter) until told to stop, recording acknowledged ids; each error must match `store.ErrClosed` or `store.ErrNotFound` (fail the test otherwise) and stops that goroutine. Rename after ~20 ms; stop; `FinishRename`; for `g` also `Close` and reopen the catalog. Every acknowledged id of `g` is present under `store2` after reopen; every acknowledged id of `v` is present under `store2` before the close.
- [ ] **Step 2: Run** `go test ./internal/catalog -run 'TestCatalog_rename|TestCatalog_pendingRename'` — expect compile failures (`RenameDatabase` undefined).
- [ ] **Step 3: Implement** per the decisions above in `internal/catalog/catalog.go`.
- [ ] **Step 4: Run** `go test -race ./internal/catalog` — PASS (all existing tests too).
- [ ] **Step 5: Commit** `feat(catalog): rename a database, finishing interrupted renames on open`.

---

### Task 3: `RenameDatabase` RPC with grant move

**Files:**
- Modify: `internal/server/proto/charmego/v1/charmego.proto` (DefinitionService at :155-171, messages after `DropDatabaseResponse` at :181, `CatalogKind` at :665-672, `CatalogChange` at :674-679)
- Regenerate: `internal/server/gen/...` (`go generate ./internal/server`), `web-ui/frontend/src/gen/...` (`npm run generate`)
- Modify: `internal/server/auth.go`, `internal/server/services.go` (beside `DropDatabase`/`dropDatabase` at :139-175), `internal/server/server.go` (`New`, `grantMu` comment at :50-53)
- Test: `internal/server/auth_test.go`, `internal/server/server_test.go`

**Interfaces:**
- Consumes: `Catalog.RenameDatabase`, `Catalog.PendingRenames`, `Catalog.FinishRename` (Task 2).
- Produces: proto `RenameDatabase` RPC and messages; `pb.CatalogKind_CATALOG_KIND_DATABASE_RENAMED`; `CatalogChange.NewName` (Task 4 fills it); `func (a *Auth) CopyGrants(from, to string) ([]string, error)` (returns the users given a grant on `to`, sorted); `func (s *Server) renameDatabase(name, newName string) error`; `func (s *Server) finishRenames()`.

**Decisions:**
- Proto comments: `// Renames a database with its stores, data and grants. Superuser only.` on the RPC; `CATALOG_KIND_DATABASE_RENAMED = 7; // a database was renamed; new_name holds its new name`; `string new_name = 5; // DATABASE_RENAMED only`.
- Service `RenameDatabase`: `validateName("name", "database", …)` and `validateName("new_name", "database", …)`; `requireSuperuser`; `name == DefaultDatabase` → `FAILED_PRECONDITION` "the default database %q cannot be renamed"; `name == new_name` → `INVALID_ARGUMENT` "new_name must differ from name"; then `s.renameDatabase`.
- `renameDatabase` under `grantMu.Lock()`: `s.finishRenames()`; `catalog.Database(name)` (NOT_FOUND early); `CopyGrants(name, newName)`; `err := catalog.RenameDatabase(name, newName)`; if `catalog.Database(newName)` fails (the rename did not take effect): `RevokeDatabase(newName)` (logs on error) and return `status(err)`. Otherwise `RevokeDatabase(name)`, then `FinishRename(newName)` (log either error; a FinishRename failure leaves the marker for the next start) and return `status(err)` (non-nil only if a store failed to reopen).
- `dropDatabase` also calls `s.finishRenames()` first, under its `grantMu`.
- `finishRenames()` (caller holds `grantMu`, or startup): for each new→old in `PendingRenames()`: `CopyGrants(old, new)`, `RevokeDatabase(old)`, `FinishRename(new)`; log errors with `s.log.Error("finish rename", "database", new, "renamed_from", old, "error", err)` and continue. `New` calls it once before returning.
- `CopyGrants` uses `a.change`, skips `*` (never a valid `from`/`to`; return `store.ErrInvalid` for an invalid name via `validateGrantTarget` rejecting `*` too), and publishes access changes for the users it changed.

- [ ] **Step 1: Write the failing tests:**
  - `auth_test.go` `TestAuth_copyGrants`: users `ann` (READ on `shop`, ADMIN on `store2`), `bob` (WRITE on `shop`), `cat` (`*` READ only). `CopyGrants("shop","store2")` returns `["ann","bob"]`; `ann` now has READ on `store2` (overwritten), `bob` WRITE on `store2`, both keep `shop`; `cat`'s grants unchanged. `CopyGrants("*","x")` and `CopyGrants("shop","*")` → `store.ErrInvalid`.
  - `server_test.go` `TestRenameDatabase`: create `shop` with a graph store and a record; `RenameDatabase{Name:"shop", NewName:"store2"}` succeeds; `ListDatabases` has `store2` not `shop`; `Get` the record via `ref("store2","g")`; `Get` via `ref("shop","g")` → `NOT_FOUND`.
  - `TestRenameDatabase_grantsMove`: user `ann` with WRITE on `shop`; rename; `ann` can insert into `store2`, gets `PERMISSION_DENIED` on a re-created `shop` (`CreateDatabase shop` after rename); `ListUsers` shows `ann`'s grant on `store2` only.
  - `TestRenameDatabase_errors`: non-superuser → `PERMISSION_DENIED`; `name` empty or `"bad name"` → `INVALID_ARGUMENT`; `new_name == name` → `INVALID_ARGUMENT`; `name` = `default` → `FAILED_PRECONDITION`; missing `name` → `NOT_FOUND`; `new_name` taken → `ALREADY_EXISTS`.
  - `TestRenameDatabase_failureKeepsGrants`: `ann` with READ on `shop`; make `databases/` read-only (`os.Chmod(…/databases, 0o500)`, restored in cleanup) so the directory rename fails; the call fails; `shop` still exists, `ann` keeps READ on `shop` and has no grant on `store2`.
  - `TestServer_finishesPendingRenamesAtStartup`: open catalog + auth on a temp dir, create `shop` with a graph store, grant `ann` READ on `shop`, call `cat.RenameDatabase("shop","store2")` directly (no FinishRename), close both; open again and call `New`: `PendingRenames()` is empty and `ann` has READ on `store2`, none on `shop`.
- [ ] **Step 2: Run** `go test ./internal/server -run 'TestAuth_copyGrants|TestRenameDatabase|TestServer_finishesPendingRenames'` — expect compile failures.
- [ ] **Step 3: Edit the proto, run `go generate ./internal/server`, then `cd web-ui/frontend && npm run generate`.**
- [ ] **Step 4: Implement** `CopyGrants`, the service method, `renameDatabase`, `finishRenames`, the `dropDatabase` call and the `New` call; extend the `grantMu` comment to mention renames.
- [ ] **Step 5: Run** `go test -race ./internal/server ./internal/catalog` and `cd web-ui/frontend && npm test -- --run && npx tsc -b` — PASS.
- [ ] **Step 6: Commit** `feat(server): RenameDatabase RPC moving grants with the database` (include regenerated Go and TS code).

---

### Task 4: Watch, web backend reset, and docs

**Files:**
- Modify: `internal/server/monitor.go` (spec comment :20-41, stream loop :320-345, `watchEvent` :347-385, `fromCatalogKind` :398-412)
- Modify: `web-ui/backend/webui/hub.go` (reset reasons :29-34, `feed` struct, `runWatch` :278-328)
- Test: `internal/server/monitor_test.go`, `web-ui/backend/webui/events_test.go`, `web-ui/backend/webui/hub_test.go` if the hub's unit tests cover reasons
- Docs: `docs/API.md` (new `### RenameDatabase` after `### DropDatabase`; Watch section around :879-897), `docs/WEBUI.md` (reset reasons at :158), `TODO_LIST.md` (:50), `INTERNAL_PACKAGES.md` (catalog and changefeed sections)

**Interfaces:**
- Consumes: `changefeed.DatabaseRenamed`, `Event.NewName` (Task 1); proto `CATALOG_KIND_DATABASE_RENAMED`, `CatalogChange.new_name` (Task 3).
- Produces: SSE `catalog` events carrying `newName` (protobuf JSON of `CatalogChange`); SSE `reset {"reason":"database renamed"}`.

**Decisions:**
- `fromCatalogKind` maps `DatabaseRenamed`; `watchEvent` sets `NewName: e.NewName`. On the catalog feed a `DatabaseRenamed` is forwarded if `m.auth.Allowed(p, e.NewName, PrivilegeRead)` (grants are on both names while the event is published).
- In the stream loop, after sending a `DatabaseRenamed` of the watched database, return `status.Errorf(codes.NotFound, "database %s was renamed to %s", db, newName)`.
- `hub.go`: constant `resetRenamed = "database renamed"`; the feed remembers `renamed bool`, set (under `h.mu`) when `runWatch` forwards a catalog event with kind `CATALOG_KIND_DATABASE_RENAMED` and `database == f.key.database`; the `codes.NotFound` (ready) case sends `resetEvent(resetRenamed)` when set, else `resetDropped`.
- Docs: `RenameDatabase` section in the style of `DropDatabase` (fields, needs superuser, errors, what moves, that calls on old-name stores fail with `NOT_FOUND` or `UNAVAILABLE`, grpcurl example `-d '{"name":"shop","new_name":"store2"}'`); Watch docs list `DATABASE_RENAMED` and `new_name`; WEBUI.md lists the `"database renamed"` reason; TODO_LIST line becomes `- [ ] **P3** Rename stores.` with a ticked `- [x] **P3** Rename databases.` above it; INTERNAL_PACKAGES describes the rename, the marker and recovery in the catalog section and `DatabaseRenamed` in changefeed.

- [ ] **Step 1: Write the failing tests:**
  - `monitor_test.go` `TestWatch_databaseRenamed`: like `TestWatch_databaseDropped` (concurrent inserts into `shop/g`, a watch on `shop`, ready), then `RenameDatabase shop→store2`. Skip change events; the first catalog event has kind `CATALOG_KIND_DATABASE_RENAMED`, `database "shop"`, `new_name "store2"`; nothing follows it; the stream ends with `NOT_FOUND`. The insert goroutine stops on any error, which must be `NOT_FOUND` or `UNAVAILABLE`.
  - `monitor_test.go` `TestWatch_catalogFeedRenamed`: a reader `ann` with READ on `shop` and a reader `bob` with READ on `other` both watch the catalog feed; rename `shop`; `ann` receives `DATABASE_RENAMED` with `new_name "store2"`; `bob` receives nothing within 300 ms (`quiet`).
  - `events_test.go` `TestEvents_databaseRenamed`: like the drop test at :330: SSE `database=shop`, ready, `DefinitionService/RenameDatabase` with `{"name":"shop","newName":"store2"}`; a `catalog` event with `kind == "CATALOG_KIND_DATABASE_RENAMED"` and `newName == "store2"` arrives, then `reset` with `reason == "database renamed"`.
- [ ] **Step 2: Run** `go test ./internal/server -run 'TestWatch_databaseRenamed|TestWatch_catalogFeedRenamed'` and `go test ./web-ui/backend/webui -run TestEvents_databaseRenamed` — FAIL.
- [ ] **Step 3: Implement** the monitor and hub changes; update the `monitor.go` spec comment and `hub.go` comments.
- [ ] **Step 4: Write the docs** listed above.
- [ ] **Step 5: Run** `go vet ./... && go test -race ./...` and `cd web-ui/frontend && npm test -- --run && npm run build` — PASS.
- [ ] **Step 6: Commit** `feat(server,web-ui): watchers follow a database rename; document RenameDatabase`.
