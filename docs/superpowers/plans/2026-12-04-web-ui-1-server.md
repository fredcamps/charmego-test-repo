# Web UI, Part 1: CharmeGo Server Additions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give CharmeGo a paged `List` RPC, engine-level change capture, and a `MonitorService` (`Health`, `Stats`, `Watch` with a catalog feed), usable by any gRPC client.

**Architecture:** Engines report every record a committed write changed through a commit callback (`store.Config.OnCommit`); `catalog` routes commits and catalog changes to an in-process broker (`internal/changefeed`); `Auth` publishes grant changes. The server exposes `List` on `QueryService` and a new `MonitorService`; `Watch` is the first server-streaming RPC, so authentication and panic recovery gain stream interceptors. Stats come from a new unary interceptor that counts calls and latency.

**Tech Stack:** Go 1.26, grpc-go v1.85, protobuf; buf for codegen (`go generate ./internal/server`). No new Go dependency.

**Spec:** [docs/superpowers/specs/2026-12-04-web-ui-design.md](../specs/2026-12-04-web-ui-design.md) (revision 2), section "1. CharmeGo additions".

**Parts:** this is part 1 of 3. Part 2 ([web backend](2026-12-04-web-ui-2-backend.md)) and part 3 ([React app](2026-12-04-web-ui-3-app.md)) build on it.

## Global Constraints

- No new Go module dependency; `vendor/` unchanged.
- Existing behavior unchanged: `go test -race ./...` passes after every task.
- `List`: `page_size` 1-1000, `0` means 100; graph stores in string ID order, vector stores in numeric ID order; token opaque, encodes the last ID; malformed token → `INVALID_ARGUMENT`; READ on the database.
- Broker: per-subscriber queue of 1024 events; publishing never blocks; overflow ends the subscription with lag (`RESOURCE_EXHAUSTED` on `Watch`).
- `Watch`: first message `ready`; READ on the database (empty database = catalog feed, any valid session); stream ends `NOT_FOUND` when its database is dropped; permission and session re-checked at least every 5 s (`PERMISSION_DENIED` / `UNAUTHENTICATED`); `sequence` field reserved, always 0.
- `Health`: no token; `SERVING`, or `NOT_SERVING` once graceful stop has begun. `Stats`: superuser.
- Event kinds: change `INSERT`, `UPSERT`, `UPDATE`, `DELETE`; catalog `STORE_CREATED`, `STORE_DROPPED`, `DATABASE_CREATED`, `DATABASE_DROPPED`, `ACCESS_CHANGED`.
- A neighbor whose stored edges changed is reported as `UPDATE`.
- Commit callbacks run after the write is durable, before the write call returns, under the engine's write lock; a failed or rolled-back write reports nothing.
- `store` must not import `catalog`, `changefeed` or `server`.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (omitted below).

## Review Focus

1. **A slow or stuck `Watch` client during heavy writes**: writers must never block on it; the client gets `RESOURCE_EXHAUSTED` and other subscribers keep receiving. Test in Task 4 (broker) and Task 6 (Watch).
2. **Store dropped or database dropped while `Watch` streams and writes run**: no panic, no event after the drop event, stream ends `NOT_FOUND` for a dropped database. Test in Task 6.
3. **`List` paging during concurrent inserts and deletes**: no duplicates, no deleted records, termination. Test in Task 1.
4. **Graph delete of a node with many referrers** (directed and undirected): every referrer is reported `UPDATE` with the edge gone, the node `DELETE`. Test in Task 2.
5. **Server restart replaying a graph journal**: replay must not publish events or call the callback. Test in Task 3.

---

## File Structure

- `internal/store/store.go` — `Store.List`, `Config.OnCommit`, `Commit`, `Change`, `ChangeKind`.
- `internal/store/list.go` — shared paging helper + engine `List` methods; `list_test.go`.
- `internal/graph/graph.go`, `internal/graph/tx.go` — commit hook; `commit_hook_test.go`.
- `internal/store/graph.go`, `vector.go`, `olap.go`, `batch.go`, `schema.go` — call `OnCommit`; `commit_test.go`.
- `internal/changefeed/changefeed.go` — broker; `changefeed_test.go`.
- `internal/catalog/catalog.go` — wire `OnCommit` and catalog events to a `*changefeed.Broker`.
- `internal/server/auth.go` — publish access changes.
- `internal/server/proto/charmego/v1/charmego.proto` + `gen/` — `List`, `MonitorService`.
- `internal/server/monitor.go` — `MonitorService`, stats collector, stream interceptors; `monitor_test.go`.
- `internal/server/services.go` — `List`.
- `cmd/server/main.go` — create the broker and pass it to catalog and server.
- `docs/API.md`, `INTERNAL_PACKAGES.md`, `TODO_LIST.md`.

---

### Task 1: `Store.List` and `QueryService.List`

**Files:**
- Modify: `internal/store/store.go` (interface at line 128), `internal/store/graph.go`, `internal/store/vector.go`, `internal/store/olap.go` (inherits from graphStore), schema wrapper in `internal/store/schema.go` (delegate), `internal/store/router.go` (`Router.List`)
- Create: `internal/store/list.go`, `internal/store/list_test.go`
- Modify: proto (`QueryService`), regenerate `gen/`; `internal/server/services.go`, `internal/server/validate.go`; test in `internal/server/server_test.go`

**Interfaces:**
- Produces:
  - `Store.List(after string, limit int) ([]Record, error)` — records with ID strictly greater than `after` in the engine's ID order (empty `after` = from the start), at most `limit` (`limit` 1-1000, else `ErrInvalid`). Graph engines: byte-wise string order. Vector engines: numeric order; `after` must be empty or a base-10 uint64 (else `ErrInvalid`). Returned records are copies (as `Get` returns them).
  - `func pageAfter[K cmp.Ordered](keys iter.Seq[K], after K, hasAfter bool, limit int) []K` in `list.go` — selects the `limit` smallest keys greater than `after` with a bounded max-heap (O(n log limit)), sorted ascending.
  - Proto: `rpc List(ListRequest) returns (ListResponse);` with the messages exactly as in the spec. Token = base64url (no padding) of `"v1:" + lastID`.

- [ ] **Step 1: Failing store tests** (`list_test.go`, table over all four engines, reusing the helpers the existing `store_test.go` uses to open each engine):

```go
func TestList_pagesInIDOrder(t *testing.T)        // graph: ids "b","a","c" → pages of 2: [a b], [c]; vector: 10,2,33 → [2 10], [33]
func TestList_emptyStore(t *testing.T)            // → empty slice, nil error
func TestList_invalid(t *testing.T)               // limit 0 and 1001 → ErrInvalid; vector after "x" → ErrInvalid
func TestList_concurrentWrites(t *testing.T)      // writer inserts and deletes while a reader pages with limit 7 until short page;
                                                  // ids strictly increasing, no id returned twice, every id present at start and
                                                  // never deleted is returned (Review Focus 3); run with -race
func TestList_closed(t *testing.T)                // → ErrClosed
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./internal/store -run TestList -v`.
- [ ] **Step 3: Implement** `pageAfter` and each engine's `List` under its read lock (graph: iterate node keys; diskann: `ScanMetadata` for IDs then `Get` per selected ID; hnsw: `metadata` map keys).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Proto + server.** Add `List` to `QueryService` and the two messages; `go generate ./internal/server`. Implement `queryService.List` (READ; validate `page_size` ≤ 1000; decode token: bad base64, missing `v1:` prefix → `INVALID_ARGUMENT`; call `List(after, size+1)` to know whether a next page exists; `next_page_token` empty on the last page). Server test:

```go
func TestServer_list(t *testing.T) // 250 graph records, page_size 0 → 100,100,50, last token empty;
                                   // page_size 1001 and token "garbage" → InvalidArgument;
                                   // reader-only user OK, user without grant → PermissionDenied
```

- [ ] **Step 6: Run** `go test -race ./...` → PASS.
- [ ] **Step 7: Commit** — `feat(store,server): add paged List for every engine`

---

### Task 2: Graph commit hook

**Files:**
- Modify: `internal/graph/graph.go` (Graph struct, new method), `internal/graph/tx.go` (`Commit`, undo log)
- Create: `internal/graph/commit_hook_test.go`

**Interfaces:**
- Produces:
  - `type Committed[T any] struct { Changed []*GraphNode[T]; Removed []string }` — `Changed`: every node the transaction created or modified that still exists, including neighbors whose relations changed, each once, in first-touch order; `Removed`: keys of nodes removed (a node created and removed in the same transaction appears in neither).
  - `func (g *Graph[T]) SetCommitHook(fn func(Committed[T]))` — nil clears. Called inside `Commit` after the journal append succeeds, with the graph write lock held, only when the transaction had successful operations. The hook must not call `Graph` methods (they would deadlock); it may read the nodes passed (`Key`, `Directed`, `Metadata`, `Relations`).

- [ ] **Step 1: Failing tests**

```go
func TestCommitHook_addReportsMirroredNeighbor(t *testing.T) // undirected a; add undirected b with relation to a → Changed keys {b, a}
func TestCommitHook_directedAddReportsOnlySource(t *testing.T) // directed b → a: Changed {b}
func TestCommitHook_removeReportsReferrers(t *testing.T)   // c, d (directed) and e (undirected, mirrored) relate to x; Remove(x)
                                                           // → Removed {x}, Changed {c, d, e}, none of them still has a relation to x (Review Focus 4)
func TestCommitHook_rollbackAndFailure(t *testing.T)        // Transaction returning error → hook not called; failing journal append → not called
func TestCommitHook_createThenRemove(t *testing.T)          // same tx → neither list contains the key
func TestCommitHook_notDuringReplay(t *testing.T)           // journal with 3 commits, replay into a graph whose hook is set only after replay → 0 calls
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./internal/graph -run TestCommitHook -v`.
- [ ] **Step 3: Implement.** The undo log already saves every touched node (`saveNodes`, `saveCreated`); keep an ordered, de-duplicated key list alongside it and resolve keys to live nodes at commit.
- [ ] **Step 4: Run, expect PASS**; `go test -race ./internal/graph`.
- [ ] **Step 5: Commit** — `feat(graph): report touched nodes to a commit hook`

---

### Task 3: Store commit callback

**Files:**
- Modify: `internal/store/store.go` (types, `Config.OnCommit`, `Open`), `internal/store/graph.go` (`openGraph` sets the hook after replay), `internal/store/vector.go`, `internal/store/batch.go`, `internal/store/olap.go`, `internal/store/schema.go`
- Create: `internal/store/commit_test.go`

**Interfaces:**
- Consumes: `Graph.SetCommitHook`, `Committed` (Task 2).
- Produces:

```go
type ChangeKind int
const (ChangeInsert ChangeKind = iota + 1; ChangeUpsert; ChangeUpdate; ChangeDelete)

// Change is one record changed by a commit. Record is the state after the
// write (zero for ChangeDelete, whose ID is in ID).
type Change struct { Kind ChangeKind; ID string; Record Record }

// Commit is one committed write: a single Insert/Upsert/Update/Delete or one
// Apply. Batch is true for Apply.
type Commit struct { Changes []Change; Batch bool }

// In Config: OnCommit, if set, is called once per committed write, in commit
// order, after the write is durable and before the write method returns. It
// must not call the store.
OnCommit func(Commit)
```

  Kind rules: the record named by the call gets the call's kind (`Insert`, `Upsert`, `Update`, `Delete`; within `Apply`, each op's kind, last op wins for a repeated ID); every other record in `Committed.Changed` is `ChangeUpdate`; every key in `Committed.Removed` not named by an op is `ChangeDelete`. `OpCheck` produces nothing. Vector engines report exactly the written IDs. `diskannStore` gains a write mutex so callback order equals commit order.

- [ ] **Step 1: Failing tests** (`commit_test.go`, every engine where applicable):

```go
func TestOnCommit_kinds(t *testing.T)          // insert, upsert (new and existing), update, delete → one Commit each, right Kind and Record
func TestOnCommit_graphNeighbors(t *testing.T) // undirected mirror: inserting b related to a → [Insert b, Update a]; delete a → [Delete a, Update b] and b.Edges empty
func TestOnCommit_apply(t *testing.T)          // Apply(insert x, upsert y, check z, delete w) → one Commit, Batch true, no entry for the check
func TestOnCommit_failedWrite(t *testing.T)    // insert existing ID, schema violation, failed Apply check → no call
func TestOnCommit_orderUnderConcurrency(t *testing.T) // 8 goroutines upsert the same ID with distinct metadata; the last callback's Record equals Get(ID)
func TestOnCommit_noCallOnReplay(t *testing.T) // reopen a journaled graph store with OnCommit set → 0 calls (Review Focus 5)
func TestOnCommit_olapSnapshotStillInvalidated(t *testing.T)
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./internal/store` → PASS.
- [ ] **Step 5: Commit** — `feat(store): report committed changes through OnCommit`

---

### Task 4: Change feed broker

**Files:**
- Create: `internal/changefeed/changefeed.go`, `internal/changefeed/changefeed_test.go`

**Interfaces:**
- Consumes: `store.Commit`, `store.Change` (Task 3).
- Produces:

```go
type CatalogKind int
const (StoreCreated CatalogKind = iota + 1; StoreDropped; DatabaseCreated; DatabaseDropped; AccessChanged)

// Event is one message to subscribers. Exactly one of Change or Catalog is set.
type Event struct {
	Database string
	Store    string            // empty for database-level catalog events
	Change   *store.Change
	BatchID  uint64            // shared by the events of one Commit; 0 if not a batch
	Catalog  *CatalogKind
	User     string            // AccessChanged only: the user whose access changed
	Time     time.Time
}

type Filter struct {
	Database string   // "" = catalog feed: database-level catalog events and AccessChanged
	Stores   []string // nil = every store of Database
}

func NewBroker() *Broker
func (b *Broker) Subscribe(f Filter) *Subscription
func (s *Subscription) Events() <-chan Event   // closed when the subscription ends
func (s *Subscription) Lagged() bool           // true if it ended because the queue was full
func (s *Subscription) Close()
func (b *Broker) PublishCommit(database, store string, c store.Commit) // one Event per Change, shared BatchID for batches
func (b *Broker) PublishCatalog(database, store string, kind CatalogKind)
func (b *Broker) PublishAccess(user string)
func (b *Broker) Subscribers() int
const QueueSize = 1024
```

  Routing: change events and `StoreCreated`/`StoreDropped` go to subscribers of that database whose `Stores` is nil or contains the store; `DatabaseCreated`/`DatabaseDropped` go to catalog-feed subscribers and, for `DatabaseDropped`, to that database's subscribers (then their subscriptions end); `AccessChanged` goes to catalog-feed subscribers only (the server filters by user). Per-database delivery order equals publish order. A full queue closes that subscription with `Lagged() == true`; publishing never blocks.

- [ ] **Step 1: Failing tests**

```go
func TestBroker_routesByDatabaseAndStore(t *testing.T)
func TestBroker_batchSharesID(t *testing.T)
func TestBroker_overflowEndsOnlySlowSubscriber(t *testing.T) // slow sub never reads; publish 2000 events within 1s (no block);
                                                            // slow: channel closed, Lagged true; fast sub received all 2000 (Review Focus 1)
func TestBroker_databaseDroppedEndsSubscriptions(t *testing.T)
func TestBroker_catalogFeed(t *testing.T)                    // gets DatabaseCreated/Dropped and AccessChanged, no change events
func TestBroker_closeIsIdempotent(t *testing.T)
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./internal/changefeed` → PASS.
- [ ] **Step 5: Commit** — `feat(changefeed): add in-process change broker`

---

### Task 5: Wire catalog and auth to the broker

**Files:**
- Modify: `internal/catalog/catalog.go` (`Open` signature or option, `openStore`, `CreateDatabase`, `DropDatabase`, `CreateStore`, `DropStore`), `internal/catalog/catalog_test.go`
- Modify: `internal/server/auth.go` (`OpenAuth` gets the broker via a setter), `internal/server/auth_test.go`
- Modify: `cmd/server/main.go`, `internal/server/server_test.go` (`newTestServer` creates a broker)

**Interfaces:**
- Consumes: `changefeed.Broker` (Task 4), `store.Config.OnCommit` (Task 3).
- Produces:
  - `catalog.Open(settings config.Settings, opts ...Option) (*Catalog, error)` with `func WithBroker(b *changefeed.Broker) Option`. Every store opened (at `Open` and `CreateStore`) gets `OnCommit` publishing to `(database, store)`. Successful `CreateStore`/`DropStore`/`CreateDatabase`/`DropDatabase` publish their catalog event after `catalog.json` is saved. Without a broker nothing is published.
  - `func (a *Auth) SetBroker(b *changefeed.Broker)` — `Grant`, `Revoke`, `RevokeDatabase` (one event per affected user), `DropUser` and `CreateUser` publish `AccessChanged` for the user after the change is saved.

- [ ] **Step 1: Failing tests** — catalog: insert into a store → subscriber of the database gets the change with the right store name; create/drop store and database → catalog events in order; drop store then write via an old handle → no event. Auth: `Grant` → `AccessChanged{User}`; failed `Grant` (unknown user) → none.
- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement**; `cmd/server/main.go` creates one broker and passes it to `catalog.Open(settings, catalog.WithBroker(b))` and `auth.SetBroker(b)`. (Task 6 also passes it to `server.New` through `server.WithBroker`.)
- [ ] **Step 4: Run** `go test -race ./...` → PASS.
- [ ] **Step 5: Commit** — `feat(catalog,server): publish store, catalog and access changes`

---

### Task 6: `MonitorService` (Health, Stats, Watch)

**Files:**
- Modify: proto (new service and messages), regenerate `gen/`
- Create: `internal/server/monitor.go`, `internal/server/monitor_test.go`
- Modify: `internal/server/server.go` (`New` options, stream interceptors, stats interceptor, draining flag, connection count from `limitedListener`), `cmd/server/main.go`

**Interfaces:**
- Consumes: `changefeed.Broker`, `Subscription`, `Event` (Task 4); `Auth.Allowed`, `Auth.IsSuperuser`, `Auth.Authenticate` (existing).
- Produces:
  - `server.New(settings, cat, auth, log, opts ...Option)`, `func WithBroker(b *changefeed.Broker) Option`. Without a broker, `Watch` returns `UNIMPLEMENTED`.
  - Proto:

```proto
service MonitorService {
  rpc Health(HealthRequest) returns (HealthResponse);   // no token
  rpc Stats(StatsRequest) returns (StatsResponse);      // superuser
  rpc Watch(WatchRequest) returns (stream WatchEvent);  // READ on database; "" = catalog feed
}
message HealthRequest {}
message HealthResponse { ServingStatus status = 1; string version = 2; int64 uptime_seconds = 3; }
enum ServingStatus { SERVING_STATUS_UNSPECIFIED = 0; SERVING_STATUS_SERVING = 1; SERVING_STATUS_NOT_SERVING = 2; }
message StatsRequest {}
message StatsResponse {
  int64 uptime_seconds = 1;
  uint32 open_connections = 2;
  uint32 max_connections = 3;
  uint32 rpcs_in_flight = 4;
  repeated MethodStats methods = 5;   // sorted by method name
  RuntimeStats runtime = 6;
  repeated DatabaseStats databases = 7; // sorted by name
  uint32 watch_streams = 8;
}
message MethodStats {
  string method = 1;            // e.g. "/charmego.v1.QueryService/Search"
  uint64 calls = 2;             // since start
  uint64 errors = 3;            // since start, status != OK
  uint64 calls_last_minute = 4;
  double mean_ms_last_minute = 5;
  double p99_ms_last_minute = 6;
}
message RuntimeStats { uint32 goroutines = 1; uint64 heap_in_use_bytes = 2; uint64 sys_bytes = 3; uint32 gc_count = 4; }
message DatabaseStats { string name = 1; uint32 stores = 2; uint64 records = 3; }
message WatchRequest { string database = 1; repeated string stores = 2; }
message WatchEvent {
  uint64 sequence = 1; // reserved: always 0
  oneof event { Ready ready = 2; Change change = 3; CatalogChange catalog = 4; }
}
message Ready {}
enum ChangeKind { CHANGE_KIND_UNSPECIFIED = 0; CHANGE_KIND_INSERT = 1; CHANGE_KIND_UPSERT = 2; CHANGE_KIND_UPDATE = 3; CHANGE_KIND_DELETE = 4; }
message Change {
  string store = 1; ChangeKind kind = 2;
  Record record = 3; // unset for DELETE
  string id = 4;
  uint64 batch_id = 5; // 0 when not part of a batch
  int64 time_unix_ms = 6;
}
enum CatalogKind {
  CATALOG_KIND_UNSPECIFIED = 0; CATALOG_KIND_STORE_CREATED = 1; CATALOG_KIND_STORE_DROPPED = 2;
  CATALOG_KIND_DATABASE_CREATED = 3; CATALOG_KIND_DATABASE_DROPPED = 4; CATALOG_KIND_ACCESS_CHANGED = 5;
}
message CatalogChange { CatalogKind kind = 1; string database = 2; string store = 3; int64 time_unix_ms = 4; }
```

  - Stats collection: a unary interceptor (outermost after `recoverPanics`) records per method: calls, errors, and a 60-slot ring of one-second buckets, each holding count, sum of ms and a fixed-bucket latency histogram (bounds in ms: 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, +Inf); p99 = upper bound of the bucket holding the 99th percentile. `Version` comes from `debug.ReadBuildInfo` main module version, `"devel"` if empty.
  - Stream interceptors: `recoverPanics` and `authenticate` gain stream variants registered with `grpc.ChainStreamInterceptor`; `Health` is exempt from authentication in the unary interceptor like `Login`.
  - `Watch` flow: check permission → `Subscribe` → send `ready` → forward events (catalog feed: database events only for databases the caller may see — superuser all, others where `Allowed(p, db, READ)`, checked at send time; `AccessChanged` only when `User` equals the caller) → every 5 s re-run `Authenticate(token)` and the READ check; end with `UNAUTHENTICATED` / `PERMISSION_DENIED`; subscription lagged → `RESOURCE_EXHAUSTED`; `DatabaseDropped` for the watched database → send it, then `NOT_FOUND`; client cancel → return. `GracefulStop` ends watches with `UNAVAILABLE` so the stop can finish.

- [ ] **Step 1: Failing tests** (`monitor_test.go`, bufconn harness from `server_test.go`):

```go
func TestHealth_noToken(t *testing.T)                 // SERVING, version non-empty
func TestStats_superuserOnly(t *testing.T)            // reader → PermissionDenied; admin → after 3 ListDatabases, method entry calls ≥ 3, calls_last_minute ≥ 3; databases contains "default"
func TestWatch_readyThenChanges(t *testing.T)         // ready first; insert, update, delete → INSERT, UPDATE, DELETE with record/id and store name
func TestWatch_storeFilter(t *testing.T)              // stores=["a"] → no events for store b
func TestWatch_graphNeighborUpdate(t *testing.T)      // undirected mirror produces INSERT b + UPDATE a
func TestWatch_permission(t *testing.T)               // no grant → PermissionDenied; revoke during stream → PermissionDenied within 6s
func TestWatch_logoutEndsStream(t *testing.T)         // Logout → Unauthenticated within 6s
func TestWatch_databaseDropped(t *testing.T)          // → DATABASE_DROPPED event then NotFound; concurrent writes in another goroutine, no panic (Review Focus 2)
func TestWatch_storeDroppedMidStream(t *testing.T)    // STORE_DROPPED event, stream continues
func TestWatch_catalogFeedFiltered(t *testing.T)      // reader with grant on "a" sees DATABASE_CREATED for "a" only after grant; sees own ACCESS_CHANGED, not other users'
func TestWatch_slowClientLagged(t *testing.T)         // client stops reading, 5000 inserts finish within 5s, stream ends ResourceExhausted (Review Focus 1)
func TestWatch_gracefulStop(t *testing.T)             // GracefulStop returns within 2s with an open watch; Health NOT_SERVING during drain
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./...` → PASS (including `stress_test.go`).
- [ ] **Step 5: Docs.** `docs/API.md`: `List` under QueryService; new `MonitorService` section (Health, Stats fields, Watch: ready, kinds, ordering per store, lag, re-check interval, catalog feed). `INTERNAL_PACKAGES.md`: `changefeed` package, commit hook in `graph`, `OnCommit`/`List` in `store`, broker wiring in `catalog`, monitor in `server`; update the dependency table. `TODO_LIST.md`: tick the `List` and change-capture/`MonitorService` items.
- [ ] **Step 6: Commit** — `feat(server): add MonitorService with Health, Stats and Watch`
