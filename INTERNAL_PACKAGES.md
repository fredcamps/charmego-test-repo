# Internal packages

This document explains what each package under `internal/` does, how the
packages depend on each other, and where data ends up on disk. The doc
comment at the top of each package has the exact contracts; this is the
map.

## Layers

CharmeGo is built in five layers, plus the `changefeed` broker beside them. Each layer only imports the layers below
it.

```
 server                     gRPC API, users and grants, monitoring
    |
 catalog                    databases -> stores, catalog.json
    |      \
    |       changefeed      in-process change broker (catalog, server -> watchers)
    |
 store ---------- config    one interface for every engine, schemas, routing
    |                       (config: settings file)
    +-- graph               transactional graph (OLTP)
    +-- olap                graph analytics on immutable snapshots
          +-- sssp          shortest paths (used by graph and olap)
    +-- vector              durable vector database
          +-- hnsw          in-memory ANN index
          +-- diskann       on-disk ANN index
          +-- wal           write-ahead log
          +-- distance      distance metrics

 fsutil                     atomic file writes (used by store and catalog)
 helper                     string helpers (not used yet)
```

Dependencies, as imported:

| Package | Imports (internal) |
|---|---|
| `webui` (`web-ui/backend`) | `server/gen/charmego/v1` (gRPC client only) |
| `server` | `catalog`, `changefeed`, `config`, `fsutil`, `graph`, `olap`, `store`, `vector/distance` |
| `catalog` | `changefeed`, `config`, `fsutil`, `store`, `vector/distance` |
| `changefeed` | `store` |
| `config` | `store`, `vector`, `vector/diskann`, `vector/distance`, `vector/hnsw` |
| `store` | `fsutil`, `graph`, `olap`, `vector`, `vector/distance`, `vector/hnsw` |
| `graph`, `olap` | `sssp` |
| `vector` | `vector/diskann`, `vector/distance`, `vector/hnsw`, `vector/wal` |
| `vector/diskann`, `vector/hnsw` | `vector/distance` |
| `sssp`, `fsutil`, `helper`, `vector/distance`, `vector/wal` | none |

---

## catalog

**Multi-database management.** A `Catalog` owns the data directory and
holds named databases; each `Database` is a namespace of stores, each with
its own engine, schema and vector shape.

- `catalog.Open(settings)` opens every database and store listed in
  `catalog.json`, creates the default database on first start, and removes
  leftovers of interrupted drops.
- `Catalog`: `CreateDatabase`, `DropDatabase`, `RenameDatabase`, `Databases`, `Database`,
  `Close`.
- `Database`: `CreateStore(name, StoreOptions)`, `DropStore`, `AlterStoreSchema`,
  `Store`, `Stores`.
- `catalog.json` is the source of truth and is replaced atomically on every
  change. A store's engine, vector dimension and metric are fixed at
  creation and recorded there (its schema can be changed with
  `AlterStoreSchema`), so changing global settings later never
  breaks an existing store.
- Dropping writes the catalog first, then closes and deletes files; a crash
  in between leaves files that the next `Open` removes. If `catalog.json` is
  missing while data exists, `Open` refuses to start instead of deleting it.
- Renaming records `renamed_from` (the marker) on the database entry in
  `catalog.json`, then renames the directory and reopens the stores that
  have files on disk (those with a `store.Config.Path`); in-memory stores
  stay open. A crash in between leaves the marker, and the next `Open`
  finishes the rename. Once the rename took effect the server copies the
  grants to the new name, revokes the old ones, then clears the marker
  (`FinishRename`).
- Errors match the `store` sentinels (`store.ErrNotFound`, `ErrExists`,
  `ErrInvalid`, `ErrClosed`).
- **Change publishing:** `catalog.Open(settings, catalog.WithBroker(b))`
  sets every store's `OnCommit` to publish its commits to `b`, and publishes
  `StoreCreated`, `StoreDropped`, `DatabaseCreated`, `DatabaseDropped` and
  `DatabaseRenamed` after each successful create, drop or rename.

## changefeed

**In-process change broker.** `NewBroker()`; publishers call
`PublishCommit(db, store, commit)`, `PublishCatalog(db, store, kind)` and
`PublishAccess(user)`; watchers call `Subscribe(Filter{Database, Stores})`
and read `Subscription.Events()`.

- A filter with a database gets that database's record changes and store
  events (optionally only some stores) and its `DatabaseDropped` or `DatabaseRenamed`, after
  which the subscription ends. An empty database is the catalog feed:
  `DatabaseCreated`, `DatabaseDropped`, `DatabaseRenamed` and `AccessChanged`.
- `PublishRename(old, new)` sends `DatabaseRenamed` (`Event.NewName` is the
  new name) to the catalog feed and to the subscribers of `old`, then ends
  the latter.
- Events of one database arrive in publish order; the changes of one batch
  share a `BatchID`.
- Each subscription has a queue of `QueueSize` (1024) events. Publishing
  never blocks: a full queue ends that subscription with `Lagged()` true;
  others are unaffected.

## config

**Settings file loader.** Reads `config/charmego.conf` (one `key = value`
per line, `#` comments) into a `Settings` struct.

- `config.Load(path)` / `config.Parse(reader)`: missing keys take
  `config.Default()`; unknown or repeated keys and bad values fail with the
  line number; `Validate` reports every invalid setting at once.
- Value syntax: sizes with binary units (`512M`, `10G`), Go durations
  (`30s`), `on`/`off` booleans, metric names (`l2`, `cosine`,
  `inner_product`).
- Helpers: `Addr()` (host:port), `WorkerCount()` (0 means one per CPU),
  `VectorOptions()` (vector settings as `vector.Options`),
  `StoreConfig(name, engine)` (a `store.Config` for a standalone store),
  `ValidateName(kind, name)` (database and store names).
- Groups of settings: network, storage and engines, databases, graph,
  vector (HNSW and DiskANN tuning), memory, execution, logging. Several are
  parsed but not enforced yet; see [TODO_LIST.md](TODO_LIST.md).

## store

**One interface for every engine.** `store.Store` has the same verbs for
graph and vector data: `Insert`, `Upsert`, `Update`, `Delete`, `Get`,
`Search`, `Len`, `Close`, plus `Apply` (an atomic batch of operations, with
`OpCheck` preconditions for compare-and-set; a failed check is
`ErrConflict`), and `List(after, limit)` (records in ID order after an ID,
for paging). Records use one model, `store.Record` (ID, vector,
metadata, direction, edges); an engine rejects fields it cannot store with
`ErrUnsupported`.

| Engine | Implementation | Durable | Search |
|---|---|---|---|
| `graph` | `graph.Graph` | With a journal path | Metadata text match |
| `graph-olap` | `graph.Graph` plus a cached `olap.Snapshot` | With a journal path | Metadata text match, plus `Snapshot()` analytics |
| `hnsw` | `hnsw.Index` plus a metadata map | No | k nearest vectors |
| `diskann` | `vector.DB` | Yes | k nearest vectors |

- `store.Open(Config)` picks the engine. `Router` holds several named
  stores and sends each call to one (`Insert(route, rec)`, ...;
  `Snapshot(route)` for analytics).
- **Schemas** (`schema.go`): `Config.Schema` constrains metadata fields
  (types `string`, `int`, `float`, `bool`, `time`, `enum`; required fields;
  unknown keys rejected unless `AllowUnknown`) and, for graph engines, edges
  (weight range, forced direction). Values are checked on every write and
  normalized (`"042"` becomes `"42"`) but stored as text. Durable stores
  keep their schema in a file next to their data; a changed schema is
  accepted only if every stored record satisfies it.
- `Analytical` is the interface of stores that also have `Snapshot()`.
- **Commit reporting:** `Config.OnCommit` receives one `Commit` per
  committed write (its `Change`s: kind, ID, record after the write; `Batch`
  for `Apply`), after the write is durable and under the store's write lock.
  Graph stores also report neighbors whose stored edges changed as
  `ChangeUpdate` (from the `graph` commit hook). Failed writes and journal
  replay report nothing. `store` does not import `catalog` or
  `changefeed`.
- Errors: `ErrNotFound`, `ErrExists`, `ErrInvalid`, `ErrUnsupported`,
  `ErrConflict`, `ErrClosed`, `ErrNoRoute`, with the engine's own error
  kept in the chain.

## graph

**Transactional, in-memory mixed graph (OLTP).** Generic over the node
metadata type `T`.

- Nodes have a unique key per graph, metadata, a direction flag and
  weighted relations (`float64`). A relation between two undirected nodes is
  mirrored on both; otherwise it lives only on its source.
- Lookups by key are O(1) through an index. Each node counts its incoming
  relations, so add, update and remove cost time proportional to the
  relations involved, never to the size of the graph. Removed nodes leave
  gaps in the node list, which are closed at commit once they make up half
  of it.
- Nodes are read-only to callers (`Key`, `Directed`, `Metadata`,
  `Relations`); every change goes through `Graph` or `Tx`.
- **ACID transactions** (`tx.go`): `Begin`/`Commit`/`Rollback` or
  `Transaction(fn)`. A transaction holds the graph's write lock, so
  transactions are serializable; an undo log restores every touched node on
  rollback.
- **Journal** (`journal.go`): `FileJournal` appends each committed
  transaction as one JSON line and syncs it before `Commit` returns;
  `Replay` rebuilds a graph from it, ignoring a torn last line.
- **Commit hook:** `SetCommitHook` registers a callback that `Commit` calls
  after the journal append, under the write lock, with the nodes the
  transaction changed (including neighbors whose relations changed) and the
  keys it removed. Not called on rollback, failure or `Replay`; the hook must
  not call `Graph` methods.
- **Shortest paths:** `ShortestPath` / `ShortestPathWith` (also on `Tx`,
  seeing uncommitted changes) copy the part of the graph reachable from the
  source under the read lock, then run Delta-Stepping (`sssp`) without
  holding any lock. Errors: `ErrNoPath`, `ErrNegativeWeight`,
  `ErrInvalidOptions`.
- Lock order: Graph, then GraphNode (in address order), then relation.

## olap

**Graph analytics on an immutable snapshot.** `olap.Build(nodes)` turns a
graph into compressed sparse row (CSR) arrays, one per direction, indexed by
dense node numbers. A snapshot never changes, so queries run concurrently
without locks.

| Method | Computes |
|---|---|
| `Degree`, `TopByDegree` | Edge counts; most connected nodes |
| `BFS` | Hop distance to every reachable node |
| `ShortestPath`, `ShortestPathWith` | Least total edge weight (parallel Delta-Stepping; bucket width and workers tunable); rejects negative weights |
| `PageRank` | Node importance, iterations split across goroutines |
| `ConnectedComponents` | Groups linked in either direction |
| `CountBy` | Node counts per value of a metadata field |

The `graph-olap` store engine builds snapshots from its graph and rebuilds
them only after writes.

## sssp

**Single-source shortest paths** with parallel Delta-Stepping (Meyer and
Sanders), over any graph given as node numbers and an adjacency function.
Shared by `graph` (live graph) and `olap` (snapshots).

- `Search(n, edges, source, target, Options)` returns distances and the
  path tree; `Result.Path(target)` walks it.
- `Options{Delta, Workers}`: bucket width (default: `MeanPositive` of the
  edge weights) and parallel workers (default: one per CPU). Frontiers of at
  least `ParallelFrontier` nodes are relaxed in parallel; results are
  deterministic.
- A negative weight fails the search with `*NegativeWeightError`
  (`ErrNegativeWeight`).

## vector

**Durable vector database with ACID transactions.** Records are a `uint64`
ID, a `float32` vector of the configured dimension, and string metadata.

- **Writes:** each transaction is written to the write-ahead log as one
  checksummed record and synced, then applied to an in-memory HNSW index
  (the memtable). Write transactions run one at a time; readers never wait
  for them and see only committed data.
- **Checkpoint:** `DB.Checkpoint()` merges the memtable and the current
  DiskANN segment into a new segment (written to a temporary file and
  renamed), then empties the log. It only runs when called.
- **Search** merges results from the memtable and the segment, skipping
  deleted and overwritten records.
- `ScanMetadata` lists every live record's metadata (used to check stored
  data against a new schema).
- Files in a database directory: `segment.dann` and `wal.log`.

### vector/hnsw

In-memory Hierarchical Navigable Small World index for approximate nearest
neighbor search. Layered graph, neighbor-selection heuristic, soft deletes
(deleted nodes stay to keep the graph navigable). Tuned by `M`,
`EfConstruction` and `EfSearch`.

### vector/diskann

DiskANN (Vamana) index stored in one file and searched from disk. Built once
from a set of vectors (`Build`) and immutable afterwards. Fixed-size record
per node, CRC-32C footer checked on open, the log sequence number it
contains recorded in the header, and caller data (the vector package's
metadata) in an extra section. Tuned by `R` (maximum degree), `L` (build
list size) and `Alpha` (pruning).

### vector/wal

Write-ahead log: an append-only file of records framed as length, CRC-32C,
log sequence number and payload. `Append` syncs before returning; `Open`
truncates at the first incomplete or corrupt record, since only the tail can
be damaged by a crash.

### vector/distance

Distance metrics: `L2` (squared Euclidean), `Cosine` (1 minus cosine
similarity) and `InnerProduct` (negated dot product). `Metric.Func()` returns
the function for a metric.

## fsutil

**File system helpers.** `WriteFileAtomic` replaces a file so it always
holds either the old or the new contents, even across a crash (write a
temporary file, sync, rename, sync the directory). `SyncDir` and
`RemoveTemp` (delete leftover temporary files) support it. Used for schema
files and `catalog.json`.

## helper

`Sanitize` trims surrounding whitespace and lowercases a string. Nothing
uses it yet.

## server

**gRPC server** for client connections; `cmd/server/main.go` runs it. Client
usage is documented in [docs/API.md](docs/API.md).

- **Contract:** `proto/charmego/v1/charmego.proto`, one service per
  statement class: `DefinitionService` (DDL: databases, stores, schemas),
  `DataService` (DML: insert, upsert, update, delete, and atomic `Batch`
  with compare-and-set checks), `QueryService` (DQL: get, search, count,
  list, and graph analytics on `graph-olap` stores), and `ControlService`
  (DCL: users and grants), plus `AuthService` (login, logout) and
  `MonitorService` (health, statistics, live changes). Go code is
  generated into `gen/` with `go generate ./internal/server` (buf); commit
  it after changing the proto.
- **Strict validation** (`validate.go`): every request is checked before it
  runs. Status codes are fixed per error: `NOT_FOUND`, `ALREADY_EXISTS`,
  `INVALID_ARGUMENT`, `FAILED_PRECONDITION`, `ABORTED` (a failed batch
  check), `PERMISSION_DENIED`, `UNAUTHENTICATED`, `UNAVAILABLE` (shutting
  down). Internal errors are logged, never sent.
- **Access control** (`auth.go`): users in `data/users.json` with salted
  PBKDF2-SHA256 password hashes; `Login` returns a bearer token (12 h, in
  memory). Grants are `READ` < `WRITE` < `ADMIN` per database or `*`;
  superusers do database DDL and DCL. The first start creates the `admin`
  superuser from `CHARMEGO_ADMIN_PASSWORD`. Permission is checked before
  existence, so callers cannot probe for databases they cannot use.
- **Concurrency:** calls run in parallel; the catalog, stores and `Auth`
  lock themselves. A store or database dropped under a running call reports
  `NOT_FOUND`. `DropDatabase` removes the database's grants first and
  restores them if the drop fails, under a lock that keeps `Grant` and
  `Revoke` out, so no grant outlives its database. `stress_test.go` runs
  writers, compare-and-set counters, readers, store and database churn and
  logins together under `-race`.
- **Monitoring** (`monitor.go`): `Health` (no token; `NOT_SERVING` once a
  graceful stop begins), `Stats` (superuser; per-method counters and a
  60-second latency ring recorded by a unary interceptor, connections,
  runtime, per-database record counts) and `Watch`, which streams a
  `changefeed` subscription (`server.New(..., server.WithBroker(b))`; the
  same broker is given to `catalog` and `Auth.SetBroker`). `Watch`
  re-checks the session and READ every 5 s; lag ends it with
  `RESOURCE_EXHAUSTED`, a dropped database with `NOT_FOUND`, a stop with
  `UNAVAILABLE`.
- **Settings enforced:** `host`/`port`, `max_connections`,
  `max_receive_message_length`, `number_of_workers`,
  `slow_query_logging`. SIGINT/SIGTERM stop gracefully.

---

## webui

**Web backend** in `web-ui/backend/webui` (not under `internal/`; the program
is `web-ui/backend/main.go`). It is an HTTP front for a CharmeGo server: it
serves the frontend, logs users in, keeps their CharmeGo token in an
AES-256-GCM cookie (no server-side sessions), forwards allowed unary RPCs as
JSON, and turns `MonitorService` streams into Server-Sent Events shared per
session. It imports only the generated `server` API types, not the server.
Details, flags and deployment: [docs/WEBUI.md](docs/WEBUI.md).
The React app it serves is in `web-ui/frontend`; see
[web-ui/frontend/README.md](web-ui/frontend/README.md).

---

## Data directory layout

With the default `data_directory = data`:

```
data/
  catalog.json                       databases, stores, engines, schemas
  users.json                         users, password hashes, grants
  databases/
    <database>/
      <store>/                       one folder per store
        graph.journal                graph and graph-olap stores
        graph.journal.schema.json    their schema, if any
        vector/                      diskann stores
          segment.dann
          wal.log
          schema.json
```

`hnsw` stores, and graph stores with `graph_journal = off`, keep nothing on
disk; they come back empty after a restart (their schema is kept in
`catalog.json`).
