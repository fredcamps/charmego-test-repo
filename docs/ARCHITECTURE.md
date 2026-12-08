# CharmeGo target architecture (v7.14)

**Status:** target design, not the current code. The current architecture
(single node, gRPC server, layered `internal/` packages) is described in
[INTERNAL_PACKAGES.md](../INTERNAL_PACKAGES.md); the milestones at the end
lead from it to this design. Earlier versions are kept in
[docs/architecture/](architecture/).

The same design runs as one process (embedded placement driver, one voter,
no archive), so CharmeGo stays usable as a `go get` library while the
distributed parts are added.

## Changes from v7.13

v7.14 folds in two points from a review of v7.13.

| # | Change | Gap it closes |
|---|---|---|
| S1 | The M0 revision is the database's commit sequence number, one counter per database, stamped on every record a commit changes. On the move to M3, and on any restore, the log starts above the highest version in the data | A Raft log starting at index 1 would make record versions go backwards, against invariant 46 |
| S2 | The system database is created on the first saved-query write, by the system and idempotently. Listing saved queries without it returns an empty list; an embedded library never creates it | A process that never serves the web IDE would carry an unused database |

## Blueprint

```
====================================================================================================
[ TIER 1: CLIENTS ]
  Web UI (React + Vite) ── Connect-RPC (binary protobuf; JSON in dev) ── BFF: encrypted LOGIN cookie
  Go SDK (public pkg/client) | grpcurl via reflection (behind a setting)
  Request meta : consistency = SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag)  (see matrix) + token
  Response meta: token {db_lsn | shard→raft_index}, read_lsn, is_stale, results_degraded,
                 no_global_cut (STANDALONE multi-shard), segments_searched / segments_skipped
  Tokens expire (token TTL, default 1 h); expired → FAILED_PRECONDITION "re-read"
  The Go SDK and the browser app keep the latest token per session, in memory, and send
  AT_LEAST by default. Tokens travel in the request message, only for the store queried;
  never in the cookie or in a header
  Every record returned carries its version: the database's commit sequence number at its last
  change (from M3 that number is the LSN; the log continues above every earlier version)
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ WEB IDE (in the web UI; three surfaces over one query model)                                     │
│ 1. GRAPH EDITOR (WYSIWYG, exists today): edit nodes, edges and metadata on the canvas; changes   │
│    stay pending and are drawn; Save = one Batch with "unchanged since X" checks; server          │
│    updates are held back while edits are unsaved                                                 │
│ 2. VISUAL QUERY BUILDER (WYSIWYG): draw a pattern of nodes, edges, filters and a vector-         │
│    similarity block. The block takes "similar to record X" (picked on the canvas; the server     │
│    reads X's vector) or a pasted or uploaded raw vector. Stage A: it runs as RPC calls.          │
│    Stage B (M6): it generates SQL/PGQ MATCH text, and text edits update the drawing while        │
│    the text stays inside the drawable subset; outside it the drawing is read-only and            │
│    marked "text only"                                                                            │
│ 3. SQL EDITOR (stage B, M6): schema-aware completion and syntax errors while typing, from the    │
│    server's parser (one grammar, none in the browser). EXPLAIN only on request: PLAN ONLY        │
│    (from catalog statistics; touches no shard) or EXPLAIN AND RUN (adds the filter path          │
│    F1–F5 taken, shards and segments touched and the read point). Results as a grid and as a      │
│    graph; a cell is editable when its row maps to one record → one Batch with checks             │
│ SHARED: consistency selector (SNAPSHOT | AT_LEAST | BOUNDED) with stale and degraded badges;     │
│    cancel and deadlines; results streamed and paged (top_k ≤ 100); read-only for READ grants;    │
│    run history in the browser (IndexedDB); saved queries in the system database, one row         │
│    per query, owned by its user, under a per-user quota                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
                                               │ TLS 1.3 + HTTP/2
                                               ▼
====================================================================================================
[ TIER 2: GATEWAY (AUTHENTICATION ONLY) + QUERY LAYER (STATELESS, ON EVERY DATA NODE) ]
  Gateway: password or OIDC/JWT login → principal | OTel trace context | makes NO authz decisions
                                               │ mTLS 1.3 (SPIFFE X.509)
                                               ▼
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ API SURFACES (both compile to the same physical ops)                                             │
│  ├── RPC API: Insert/Upsert/Batch(CAS)/Get/Search/List/Analytics — first-class, stable           │
│  ├── SQL/PGQ: ISO SQL:2023 Part 16 MATCH + VECTOR_DISTANCE() — milestone M6, not before          │
│  ├── Search takes a raw vector or like_record_id: the query layer reads that record's vector     │
│  │   at the snapshot point (3a for HYBRID, the owning shard for STANDALONE), under the           │
│  │   caller's grants and RLS, and then searches; the vector never goes through the client        │
│  └── IDE support: catalog introspection (stores, schemas, attribute states), Parse (automatic    │
│      while typing; parser and cached catalog only) and Explain (on request) from M6,             │
│      streamed results, Cancel; SYSTEM DATABASE for saved queries (rows owned by their user),     │
│      created by the system on the first save, never at start-up                                  │
│ TRANSACTIONS: one request each. Read-modify-write = read at X, then one Batch with               │
│   "unchanged since X" checks on the records read → ABORTED if any of them changed                │
│ BINDER: single authorization point — grants + RLS read from the PD catalog                       │
│ SCOPE: every query and transaction stays inside ONE database (no cross-database joins or txns)   │
│ STORE MODES (catalog-enforced, immutable per store):                                             │
│  ├── HYBRID     : graph + metadata + vectors; ordered by DB_LSN; all writes via the DB group     │
│  └── STANDALONE : vectors + metadata kept on the shards; Path A bulk ingest; per-shard raft_index│
│ VECTOR ENGINES: `diskann` (durable, default) | `hnsw` (in RAM; recovered from Raft snapshots)    │
│ FILTER PLANNER (PUBLIC attributes only; HYBRID has F1–F5, STANDALONE has F3–F5):                 │
│  F1 ≤512 IDs      → resolve each ID's versions (memtable + per-segment ID index), keep the       │
│                     one visible at X, read its sector → exact f32 distances                      │
│  F2 513..1M IDs   → Roaring64 sliced by vbucket range (≤ 4 MB per query); per segment the        │
│                     planner picks the cheaper check: small sets are projected into a slot        │
│                     bitset (merge join with the ID index), large sets are tested lazily in       │
│                     RAM through the slot → id array, before any sector is read                   │
│  F3 declared attrs→ per-segment side indexes (bitmaps for equality, sorted columns for           │
│                     ranges) checked during beam search; Filtered-Vamana labels only for          │
│                     low-cardinality equality attributes that existed when the segment sealed;    │
│                     a segment without the needed index is never skipped: HYBRID falls back       │
│                     to F2, STANDALONE scans that segment's metadata columns                      │
│  F4 >1M/unbounded → beam search; the filter is checked in RAM before a candidate's sector is     │
│                     read; exact reads only for the best 2 × top_k that pass; oversampling        │
│                     is capped → may set degraded                                                 │
│  F5 filter < ~1%  → no graph search: PQ distances in RAM for all matching slots, then exact      │
│                     reads for the best 2 × top_k                                                 │
│ READ ROUTING: no token → snapshot point X chosen by ReadIndex (leader lease read = optional      │
│               fast path); then any replica with applied_lsn ≥ X may serve; deadline 30 s         │
│               AT_LEAST(token) → any replica at or past the token | BOUNDED/long → learners       │
│ LIMITS: top_k ≤ 100 per query (more → paged requests)                                            │
└──────────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                               ▼
====================================================================================================
[ CONTROL PLANE (BESIDE THE DATA PATH) — PLACEMENT DRIVER: 3-node Raft; embedded in single-node ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ • Catalog: Cluster → Database (= tenant: quotas, placement, DEK ref) → Stores (mode, engine,     │
│   schema)                                                                                        │
│ • Users & grants (source of truth) | Key ring: KEK → DEK v1, v2 … (+ revocation state)           │
│ • VBucket map: 65,536 fixed vbuckets → contiguous ranges per shard; versioned by map epoch       │
│ • Split/merge records: {parents[], children[], vbucket ranges, fence_lsn F, split_epoch,         │
│   child_start_index per child, shared segment ids, created_at}; chained; kept ≥ token TTL        │
│   The intent and the fence are also entries in the parent's own Raft log; the fence entry        │
│   is the commit point: a rebuilt PD aborts a split that has not fenced and completes one         │
│   that has                                                                                       │
│ • Segment registry: sealed segment id → {content hash (the first valid registration wins),       │
│   store, vbucket range, codebook_ver, LSN range and LSN space (origin group + fence), side       │
│   indexes present, inherited flag, refs}; refs = shards + snapshots + backups; a segment         │
│   is deleted only at refs = 0                                                                    │
│ • Registry rules: from BACKFILL on, a segment without the attribute's index cannot be            │
│   registered; VALIDATE passes when no live entry lacks it, checked in the PD transaction         │
│   that advances the schema state                                                                 │
│ • Segment builds: the PD picks one builder per shard, a learner or the least-loaded voter,       │
│   not the leader                                                                                 │
│ • Placement measure: pinned off-heap bytes per node; a node without room refuses a NEW mount     │
│ • PQ codebook per store: trained at the first seal; retrained on drift; versions distributed     │
│ • Schema lease (10 s) + online DDL: DELETE_ONLY→WRITE_ONLY→BACKFILL→VALIDATE→PUBLIC;             │
│   advances to N+1 only after every DB group and shard acks N  (≤2 live schema versions)          │
│ • Placement: replica moves via Raft joint consensus (ConfChangeV2), new replica joins as learner │
│   and is promoted once caught up; shard MERGE = inverse split of adjacent ranges                 │
│ • Off the hot path: groups hold their own leader leases; routers cache maps and refresh on a     │
│   map-epoch mismatch error                                                                       │
│ • Disaster recovery: PD snapshots to the archive; a lost PD is rebuilt from the last snapshot    │
│   plus each group's self-reported {ranges, split_epoch, applied index, segment ids, pending      │
│   split intents}                                                                                 │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
[ TIER 3: ROUTER — in the query layer, from cached PD maps; etcd-io/raft groups, one batched
  multi-Raft transport ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ REQUEST                                   GOES TO                                                │
│ HYBRID write (graph, metadata, vectors)  → 3a: primary of that database                          │
│ HYBRID read of graph or metadata         → 3a: primary, voter (ReadIndex) or learner (BOUNDED)   │
│ HYBRID vector search, stage M0           → 3a only (the vector index lives in the DB group)      │
│ HYBRID vector search, stage M≥1          → 3a picks X and resolves filters → 3b: every shard of  │
│                                            the store → coordinator merges                        │
│ STANDALONE write (Path A)                → 3b: the shard owning the vbucket of hash(external_id) │
│ STANDALONE search                        → 3b: every shard of the store → coordinator merges     │
│ Analytics (BFS, PageRank, OLAP)          → 3a: learners                                          │
│ DDL, DCL, login                          → control plane (PD), then acked by 3a and 3b groups    │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
[ TIER 3a: PRIMARY–REPLICA GROUP — one Raft group per database; ACID source of truth ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ PRIMARY (Raft leader)                                                                            │
│ • Group-commit Raft log = the WAL; one log entry per transaction; DB_LSN = this log's index      │
│ • Read-write transactions are validated before they are proposed (OCC: compare-and-set checks    │
│   and the versions they read); commit order = log order → serializable; conflict → ABORTED       │
│ • Conflict unit = one record field or one edge, so adding edges to a hub node does not           │
│   conflict with other edges of that node; single-operation writes are retried by the server      │
│ • Reads use MVCC versions stamped with DB_LSN and never block writes                             │
│ • internal_id = vbucket(16b) ‖ seq(48b); vbucket = hash(external_id) → no hot last shard         │
│ • STAGE M0 (default): VIRTUAL SHARD 0 inside the state machine owns vbuckets 0..65535; the       │
│   vector index commits in the same transaction; no outbox                                        │
│ • M0 → M1 = the standard split protocol with virtual shard 0 as the parent; size-triggered       │
│   extraction goes straight to ≥2 shards                                                          │
│ REPLICAS                                                                                         │
│ • Voters: quorum and failover; serve reads at X through ReadIndex                                │
│ • Learners (non-voting): CSR BFS, PAX OLAP, BOUNDED reads; local MVCC GC                         │
│ OUTBOX (stage M≥1)                                                                               │
│ • Streams changes to vectors and filterable attributes with LSN ≤ CommitIndex to 3b. Each        │
│   shard has its own cursor over the log and its own send queue: frames are ordered per           │
│   shard, and a slow shard never delays another shard or store                                    │
│ • AdvanceLSN watermark: sent when DB_LSN moved without frames for a shard, at most 20 per        │
│   second, coalesced per node pair, repeated until the shard leader acknowledges it. A new        │
│   shard leader and any waiting read can also request it. Held in memory, never written to        │
│   the shard's log                                                                                │
│ • From 1 s of lag on a shard, transactions that feed that store's shards are slowed down,        │
│   more as the lag grows; other graph and metadata writes continue; BOUNDED reads keep            │
│   working. The throttle starts below the read wait (5 s), so writes slow before reads fail       │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
                    │ outbox: committed changes only, ordered by DB_LSN (HYBRID stores, M≥1)
                    ▼
[ TIER 3b: DISTRIBUTED VECTOR SHARDS — one Raft group per vbucket range ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ • Each shard = leader + voters (+ optional learners for long scans); owns a contiguous           │
│   vbucket range                                                                                  │
│ • HYBRID shards hold a DERIVED index: they apply the outbox in order, idempotently on            │
│   (split_epoch, db_lsn); a transaction's vectors become visible on every shard at one DB_LSN     │
│ • STANDALONE shards are the SOURCE OF TRUTH for their records: own Raft log, ACID per shard,     │
│   tokens = raft_index; a batch spanning shards is atomic per shard only                          │
│ • Vector tier (see Tier 4): HNSW memtable + sealed DiskANN segments (own or shared)              │
│ • SEAL is a command in the shard's log (memtable up to LSN L becomes segment S). One builder     │
│   builds S, registers its content hash and ships it; replicas keep the immutable memtable        │
│   until S arrives. A local fallback build is provisional: used only by its replica, never        │
│   shipped, and replaced by the registered file. Raft snapshots reference segments by id          │
│ • Each replica keeps a local SEGMENT MANIFEST: {id, the file's checksum, provisional or not}.    │
│   On restart a provisional file with a valid checksum is mounted; a corrupt file is fetched      │
│   again or restored from a peer. The log is truncated past a seal only once the segment is       │
│   durable and listed. If no registered file appears, a provisional build may be registered       │
│ • SNAPSHOT@X: begin_lsn ≤ X (sector) and end_lsn > X or absent (delete array, by slot)           │
│ • Reads wait until applied_lsn ≥ X, up to their deadline and at most 5 s → then UNAVAILABLE      │
│ • A replica with slow storage gives up leadership; the other voters keep the quorum              │
│ • The shard leader relays the AdvanceLSN watermark to its followers as (W, log index); a         │
│   follower uses W once it has applied up to that index                                           │
│ • One applier per shard, in log order, so no OCC on the vector side; replicas may build          │
│   different graphs, but the visible set of (id, begin_lsn, end_lsn) is identical                 │
│ COORDINATOR (query layer): merges M × top_k EXACT f32 distances (no cross-shard score bias);     │
│   results_degraded only on timeouts or skipped segments                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
  SPLIT PROTOCOL (virtual shard 0, hybrid and standalone alike; moves whole vbucket ranges):
   1. PD records split intent {parent, children, ranges}; the parent writes it to its own log
   2. Children take references to the parent's sealed segments (filtered by their vbucket range);
      only the parent's memtable contents are copied, from a snapshot at L0. A child on the same
      node shares the file. For a child on another node, or one owning less than half of a
      segment, the source writes a range-filtered segment and ships only that. The first
      extraction (M0 → M1) places the new shards on the DB group's nodes, so files are shared.
      Delete arrays are per (shard, segment): each child starts from the parent's and then
      records its own deletes. Deletes travel between replicas and shards as (internal_id,
      begin_lsn, end_lsn), never as slot arrays: slot numbers differ between builds.
   3. Catch up: archive [L0..sealed] + live log (DB group log, outbox, or parent's Raft log) → L1
   4. Fence: parent split_epoch++; outbox re-routes exactly at fence LSN F; parent rejects > F.
      The fence is an entry in the parent's log and is the commit point of the split.
   5. Children apply (L1..F]; PD publishes new map + split record with child_start_index per child
   6. Parent retired after its read leases drain; its segment refs pass to the children.
      Later merges inside each child rewrite shared segments into child-owned ones.
      Until then, out-of-range nodes of an inherited segment still route the search but are
      never returned; its search list is doubled; inherited segments go first in the merge queue.
      STANDALONE: when a child mounts an inherited segment it flattens the history once: every
      version alive at F becomes visible from child_start_index, every version deleted before F
      becomes dead. The mount keeps no parent LSNs, so chained splits need no fence chains.
      HYBRID has one DB_LSN space and needs no flattening.
  MERGE PROTOCOL: same steps with two parents and one child (the child references both parents'
  segments; no rebuild). Precondition: the parents hold ≤ 6 segments together; otherwise they
  compact first.
====================================================================================================
[ TIER 4: STORAGE ENGINE (PER NODE) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ GRAPH AND METADATA ENGINES                                                                       │
│ • CoW B+Tree (16 KB pages) + Roaring secondary indexes + OCC validator                           │
│ • MVCC graph: skip-list (hot edges) + immutable CSR slabs; PAX column segments on learners only  │
│ VECTOR TIER (`diskann` engine, per shard)                                                        │
│ • <4k vectors: exact f32 flat scan                                                               │
│ • MEMTABLE: HNSW over exact f32 in RAM (+ id → versions map and a bitmap index for declared      │
│   attributes). At the budget (default 1M vectors or 1 GiB) it becomes IMMUTABLE and stays        │
│   searchable in RAM while its segment is built or fetched (queue of ≤ 2); apply never waits      │
│ • MEMORY: the off-heap pool has two strict parts. PINNED: memtables, PQ codes, slot → id         │
│   arrays, delete arrays and entry points; a segment is mounted only after its pinned bytes       │
│   are reserved. EVICTABLE: the sector cache, with a guaranteed minimum share. The memtable       │
│   budget is per NODE and shared by all stores: when it is full, the largest memtable seals       │
│ • REPLACEMENTS (seal, merge, vacuum, provisional → registered file) reuse the pinned bytes of    │
│   what they replace and use a maintenance reserve while old and new overlap; they are never      │
│   refused. Admission control applies only to new mounts (replica moves, splits, new stores)      │
│ • SEALED SEGMENT (immutable, one file): Vamana graph; one 4 KB-aligned sector per node =         │
│   {internal_id, f32 vector, neighbor ids, begin_lsn, Filtered-Vamana labels}; PQ codes, the      │
│   slot → internal_id array (8 B per vector) and entry points in pinned RAM                       │
│ • ID INDEX per segment (immutable file): sorted (internal_id, slot); used by Get, updates,       │
│   F1 and F2                                                                                      │
│ • METADATA COLUMNS per segment (immutable file): each slot's record metadata; returned in        │
│   hits and scanned by the STANDALONE filter fallback                                             │
│ • DELETE ARRAY per (shard, segment), off-heap: slot → end_lsn. Keyed by slot, so several         │
│   versions of one id stay distinct; per shard, so children sharing a segment delete separately   │
│ • SIDE INDEXES per segment (immutable files beside it): bitmaps and sorted columns per           │
│   attribute; built at seal and at merge for every attribute in WRITE_ONLY or later, and by       │
│   backfill for older segments; VALIDATE checks every segment in the registry                     │
│ • SEARCH: memtable HNSW ∪ beam search per segment (PQ distances choose the path, sectors read    │
│   via O_DIRECT, full vectors give exact distances) → exact f32 top-k. Cost ≈ one sector read     │
│   per search-list entry (list ≥ top_k) per segment; exact distances come from those same reads   │
│ • TIERED MERGE (FreshDiskANN StreamingMerge): merge segments of similar size (ratio 4), drop     │
│   versions below the GC horizon, patch the graph instead of rebuilding; inherited segments       │
│   first; merges get more I/O as the segment count grows. No segment grows past 4M vectors        │
│   (split threshold / 2.5), so a full shard holds at most 3 full-size segments                    │
│ • VACUUM: a segment whose deleted slots pass 25% is rewritten on its own, rate-limited; only     │
│   versions below the GC horizon are dropped                                                      │
│ • BACKPRESSURE ON WRITES, NEVER ON READS: every applied version is searchable (memtable,         │
│   immutable memtable or segment). Writes slow down at 6 segments, are held to the merge rate     │
│   at 8, and stop at 12; the counts are taken from the slowest voter                              │
│ • BULK INGEST (Path A): large batches are built straight into segments of up to 4M vectors,      │
│   not through memtables                                                                          │
│ • SEGMENT TRANSFER: out of band (from a peer or the archive), checksummed and rate-limited;      │
│   merged segments are also built once and shipped                                                │
│ • PQ codebook per store (32–64 B per vector), used for navigation only; new codebook versions    │
│   apply to newly sealed or merged segments; drift monitor → retrain                              │
│ • `hnsw` engine: memtable only, no segments; vectors + serialized graph are part of the Raft     │
│   snapshot, restart = load snapshot + replay the log tail. `durability = none` (single node      │
│   only) keeps nothing on disk and comes back empty, as today                                     │
│ • SIMD: goat-generated AVX2/NEON + pure-Go fallback (PQ table lookups, f32 L2/IP/cosine);        │
│   integer kernels bit-exact, f32 within ε                                                        │
│ BUFFER MANAGER (its own component)                                                               │
│ • O_DIRECT 4 KB sector reads into the evictable part of the off-heap pool (Clock-Pro, hard       │
│   byte cap); hot sectors near entry points stay cached                                           │
│ • WAL: O_DIRECT + fdatasync | archive uploads with fadvise(DONTNEED)                             │
│ • Memory = GOMEMLIMIT (heap) + slab cap + kernel headroom; default 25/55/20, checked against the │
│   cgroup at start-up. Pinned vector RAM ≈ memtables + 40–72 B per sealed vector + deletes        │
│ ARCHIVE (S3-compatible, SeaweedFS by default; OPTIONAL in single-node)                           │
│ • Sealed log segments (wal-db{id}-lsn{l}) + DB snapshots + sealed .dann segments + PD snapshots  │
│   + audit log; SeaweedFS is never on the query path                                              │
│ • Envelope encryption KEK → DEK vN: rotation = new DEK; revocation = re-encrypt job              │
│ • Backup = snapshot + sealed segments + log | PITR = restore + replay to an LSN or time          │
│ • A restore, and the M0 → M3 upgrade, start the log above the highest version in the data        │
│ • NVMe log truncation waits only for QuorumCommittedLSN and ArchivedLSN                          │
│ • ARCHIVE OUTAGE: disk 70% → alert | 85% → throttle writes | 95% → archive_outage_policy:        │
│   block (default: stop writes, keep PITR) or shrink_pitr (truncate, record the PITR gap)         │
│ FORMATS: format_version in every file header and frame; rolling upgrades N → N+1 behind gates    │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
[ TIER 5: DETERMINISTIC SIMULATION TESTING (pkg/sim) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ • sim.Runtime interface: Go / Sleep / Now / Rand / Net / FS; production impl = real OS;          │
│   sim impl = one goroutine runs at a time (baton hand-off), seeded PCG → reproducible            │
│ • Linter: no raw `go`, time, os, net or sync blocking in internal/ outside the runtime package   │
│ • etcd-io/raft (pure state machine) runs unchanged under the simulator                           │
│ • Faults: torn writes, bit flips, lost fsyncs, partitions, S3 504s and full outages, full disks, │
│   clock jumps vs leases, leader changes and crashes mid-split/merge (incl. M0 → M1), crashes     │
│   mid-seal and mid-segment-merge, builder crashes and failed segment transfers, restarts with    │
│   a provisional build and a truncated log, full pinned pools, chained splits, replica moves,     │
│   PD loss and rebuild (also in the middle of a split)                                            │
│ • Oracle: linearizable writes per group | SNAPSHOT reads across DB group and shards | split      │
│   fencing | ≤2 schema versions | GC never drops a visible version | token monotonicity |         │
│   split-chain closure | token expiry honoured | no write acked past a full disk | exact scores   │
│   | no segment deleted while referenced | snapshot point never behind an acknowledged write      │
│   | every applied version searchable under ingest bursts | no segment skipped by a filter        │
│   while DDL backfill races seals and merges                                                      │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
[ CROSS-CUTTING: OBSERVABILITY ]
  Metrics (OpenMetrics) per group: commit p50/p99, apply lag, outbox lag, archive lag, slab hit
  rate, sector reads per query, segments per query, merge backlog, schema version, split/merge
  progress | Recall canary: periodic exact-vs-ANN sample per store → measured recall@k |
  Audit log of DDL, DCL and logins → archive | OTel traces end to end
====================================================================================================
```

## Transaction model (ACID and BASE)

ACID is the default. Eventually consistent (BASE) behaviour exists only
where a client asks for it (`BOUNDED` reads) or where a STANDALONE store
spans several shards.

A transaction is one request: a single write or an atomic `Batch` with
compare-and-set checks. Interactive transactions over several requests are
not part of this design.

Read-modify-write without server-side state takes two requests: read at a
snapshot point X (every record carries its version, the LSN of its last
change), then send one `Batch` with the writes and "unchanged since X"
checks on the records that were read. The primary returns `ABORTED` if any
of them changed, and the client retries.

| Operation | Atomicity | Isolation | Durability | Model |
|---|---|---|---|---|
| HYBRID read-write transaction | All or nothing across graph, metadata and vectors of one database: one Raft log entry | Serializable: validated before proposal, committed in log order | Quorum-committed in the DB group | ACID |
| HYBRID vector index, stage M0 | Part of the same commit | Same as above | Same as above | ACID |
| HYBRID vector index, stage M≥1 | Applied after commit from the outbox; all of a transaction's vectors become visible at its `DB_LSN` | A read at X sees the transaction on every shard or on none | Each shard's own Raft log; rebuildable from the DB group's log | ACID as seen by `SNAPSHOT` and `AT_LEAST` reads (they wait for `applied_lsn ≥ X`) |
| HYBRID read, `SNAPSHOT` | n/a | Snapshot isolation at X across the DB group and every shard | n/a | ACID |
| HYBRID read, `AT_LEAST(token)` | n/a | State at or after the token; two reads may differ | n/a | Read-your-writes |
| Any read, `BOUNDED(max_lag)` | n/a | A consistent state at most `max_lag` old | n/a | BASE |
| Analytics on learners | n/a | Snapshot at the learner's applied LSN | n/a | BASE (bounded staleness) |
| STANDALONE write within one shard | All or nothing | Serializable (one applier per shard), linearizable | Quorum-committed in the shard | ACID per shard |
| STANDALONE batch spanning shards | Per shard only; the response reports each shard's outcome; compare-and-set checks must stay inside one shard | None across shards | Per shard | BASE |
| STANDALONE search across shards | n/a | Each shard's latest state; `no_global_cut` is set. The session's tokens are attached, so a client sees its own acknowledged writes | n/a | BASE |
| DDL, DCL | One change at a time through the PD | Linearizable; online DDL keeps ≤ 2 schema versions live | PD Raft group | ACID |
| Anything across databases | Not supported | n/a | n/a | n/a |

Concurrency control per engine:

- **Graph and metadata (3a):** MVCC for reads, commit-time validation (OCC)
  for writes. The primary orders all commits, so writes are serializable
  without two-phase locking. The conflict unit is one record field or one
  edge; edge additions and removals are independent operations, so a hub
  node with thousands of edges is not a contention point. A failed
  validation returns `ABORTED`; the server retries single-operation writes.
- **Vector index (3b, or virtual shard 0):** no OCC. One applier per shard
  applies changes in log order; versions carry `begin_lsn` and `end_lsn`,
  which is the MVCC that filters search results. Latches inside the HNSW
  memtable are an implementation detail and do not affect visibility.
- **Why the vector side is not simply BASE:** the index is updated after
  the commit, but a `SNAPSHOT` read waits for it, so a search never shows a
  vector whose record was deleted, and never misses one that was committed
  before the read began. Clients that prefer speed over freshness choose
  `BOUNDED`.

## Consistency matrix

| Store mode | SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag) |
|---|---|---|---|
| HYBRID | Yes: one cut at `db_lsn` X across the DB group and every shard | Yes: `db_lsn` | Yes: learners |
| STANDALONE, one shard touched | Yes, within that shard | Yes: `raft_index` | Yes |
| STANDALONE, several shards | No global cut: each shard reads its own latest state; response sets `no_global_cut` | Yes: per-shard token map | Yes |
| `hnsw` engine | Yes; history is kept in memory and recovered from the Raft snapshot | Yes | Yes |
| `hnsw` with `durability = none` | Only while the process runs; empty after restart | Yes, until restart | Yes |

## Decisions and trade-offs

| # | Decision | Chosen | Rejected alternative | Cost accepted |
|---|---|---|---|---|
| 1 | Consistency of hybrid reads | SNAPSHOT at X: `begin_lsn` in the sector, `end_lsn` in the delete map | "At least X" (monotonic reads only) | 8 B per vector on NVMe and about 12 B per deleted slot off-heap. Shard GC is tied to the oldest reader, bounded by the 30 s read deadline. |
| 2 | Hot last shard | `internal_id = vbucket ‖ seq`, routed by hash | Monotonic IDs with range splits | IDs are not globally ordered. |
| 3 | Shard routing for both store modes | One vbucket scheme for hybrid and standalone | Separate schemes per mode | At most 65,536 shards. |
| 4 | When vectors leave the DB group | M0 as virtual shard 0; extraction uses the standard split | A separate migration path | Vector visibility goes through the outbox after the fence, so write-to-visible latency rises. |
| 5 | Vector tier | HNSW memtable + sealed DiskANN segments on NVMe | Compressed in-memory HNSW segments (v7.2) | A segment search reads about one 4 KB sector per search-list entry (list ≥ `top_k`; 30–60 reads ≈ 1–3 ms at `top_k` 10), so `top_k` is capped at 100 and writes are throttled as a shard approaches 8 segments. NVMe is required; two index types to maintain. |
| 6 | Scoring | Exact f32 from the sector read during the search; PQ only for navigation | ADC scores merged across shards (v7.2) | None at merge time; recall depends on PQ quality and beam width. |
| 7 | Splits and merges | Share sealed segments by reference, filtered by range | Rebuild child indexes | Out-of-range nodes still route searches but are never returned, so an inherited segment needs a doubled search list and keeps PQ codes for vectors it cannot return, until a prioritized merge rewrites it. Children on other nodes copy the files. Segments need reference counting. |
| 8 | Codebook changes | New versions apply to new and merged segments only | Re-encode every segment | Segments with older codebooks navigate slightly worse until merged. |
| 9 | Authorization | Gateway authenticates; binder authorizes | RBAC at the gateway as well | The gateway cannot reject early. |
| 10 | Query language | RPC API first; SQL/PGQ at M6 | A custom dialect | Less freedom in syntax. |
| 11 | Tenancy | One database = one tenant | `tenant_id` in every key | Many Raft groups, absorbed by batched heartbeats. |
| 12 | Memory | Own buffer manager with O_DIRECT 4 KB sector reads | mmap and the page cache | A large component to build; it matches DiskANN's I/O pattern. |
| 13 | Raft library | `etcd-io/raft` | `hashicorp/raft`, or a custom one | Transport and storage glue must be written. |
| 14 | Archive dependency | Optional, S3-compatible, never on the query path | SeaweedFS required, or used for re-ranking | A single node has no PITR without one. |
| 15 | Schema changes | F1 states plus a 10 s schema lease | Changes without leases | At least about 5 leases per change. |
| 16 | Token lifetime | A TTL; split records kept at least that long | Split records kept forever | Clients holding a token past its TTL must read again. |
| 17 | Ordering counter | `DB_LSN` = DB group's Raft index; separate split epoch | A separate LSN counter | Raft log compaction must keep index numbering stable (it does in etcd-io/raft). |
| 18 | STANDALONE consistency | No cross-shard SNAPSHOT | A global timestamp for standalone stores | Multi-shard standalone reads are not a consistent cut; the response says so. |
| 19 | Archive outage | Default `block` writes at 95% disk | Silently truncate | Writes stop during a long outage unless the operator picks `shrink_pitr`. |
| 20 | Lagging shards | From 1 s of lag, slow down only transactions that feed the lagging store's shards | Unbounded lag, or throttling every write | Vector and filter-attribute writes to that store drop to what the slowest shard can index; `SNAPSHOT` vector searches on it fail only if the lag passes the read wait. |
| 21 | Cross-database work | Not supported | Cross-database transactions | Applications that need it must coordinate themselves. |
| 22 | Snapshot point of a read without a token | ReadIndex; leader lease read as an optional fast path | Any caught-up voter, or leader only | One round trip to the leader per such read on followers; lease reads depend on bounded clock drift. |
| 23 | `hnsw` engine durability | Part of the Raft snapshot; `durability = none` only on a single node | Rebuild from the log, or always empty after restart | Snapshots of `hnsw` stores are as large as their vectors plus graph. |
| 24 | Filters on sealed segments | Immutable side indexes per segment; labels only for low-cardinality equality attributes; when an index is missing, fall back to F2 (HYBRID) or a metadata scan (STANDALONE) | Labels for every attribute, or always shipping ID bitmaps from the DB group | Extra files per segment and a backfill when an attribute is added; slower queries on segments still waiting for it. |
| 25 | Too many segments | Throttle writes (6 / 8 / 12); reads always see every applied version | A hard limit on searchable segments | Ingestion slows to the merge rate under sustained load; queries get slower before writes stop. |
| 26 | Deletes on shared segments | Delete array per (shard, segment) | One delete array inside the segment | One array per referencing shard, copied at split. |
| 27 | Finding a vector by ID | Immutable sorted ID index per segment | A global ID → location map | A lookup probes the memtable and each segment (a binary search per segment). |
| 28 | LSN spaces in STANDALONE stores | Flatten at mount: alive at the fence → visible from the child's start; deleted before it → dead | Rewriting LSNs inside the shared segment, or walking fence chains at read time | A child cannot serve reads older than its own start; tokens already translate to `child_start_index`. |
| 29 | Maximum segment size | 4M vectors (split threshold / 2.5), for bulk builds and merges | Unbounded segments, or a 2M cap | A full shard keeps up to 3 full-size segments that never merge together. Each child of a split rewrites only its half (≤ 2M vectors). |
| 30 | Filters in STANDALONE stores | F3, F4 and F5, evaluated on the shard | No filters, or indexes on a DB group | Filters by ID set (F1, F2) need a HYBRID store. |
| 31 | When an attribute becomes filterable | Only in the PUBLIC schema state | As soon as some segments have its index | A new filter attribute is unusable until its backfill has been validated on every segment. |
| 32 | Consistency of the vector index | Derived index with ACID visibility: reads wait for `applied_lsn ≥ X` | A BASE vector index (eventual consistency for every read) | `SNAPSHOT` and `AT_LEAST` reads can wait up to 5 s when a shard lags; `BOUNDED` gives the BASE behaviour on request. |
| 33 | Concurrency control in the DB group | MVCC reads, OCC validation at commit, conflict unit = one field or one edge | Two-phase locking, or node-level conflicts | Read-write transactions can abort under contention on the same field or edge and must be retried. |
| 34 | STANDALONE batches across shards | Atomic per shard only; compare-and-set checks confined to one shard | Two-phase commit across shards | A multi-shard batch can succeed on some shards and fail on others; stores that need atomicity use HYBRID mode. |
| 35 | Transaction scope | One request (single write or `Batch`); read-modify-write by "unchanged since X" checks | Interactive multi-request transactions, stored procedures | Read-modify-write takes two requests and a retry on `ABORTED`. |
| 36 | Sealed segment builds | Built once by a PD-chosen builder and shipped; a local fallback build is provisional until the registered file arrives | Built by every replica | Network transfer (about 16 GB per full segment per replica); a replica holds its immutable memtable until the file arrives. |
| 37 | Inherited segments across nodes | The source writes a range-filtered segment for the child | Ship the whole file | CPU and I/O on the source at split time. |
| 38 | F2 check | Chosen per segment by cost: project small sets, test large sets lazily | Always project, or always test lazily | The planner needs a cost estimate; the slot → id array costs 8 B of pinned RAM per vector. |
| 39 | AdvanceLSN watermark | In memory, sent when needed, coalesced per node pair | A replicated heartbeat every 50 ms per shard | A new shard leader, or a waiting read, requests the watermark once. |
| 40 | Session tokens | SDK and web app attach `AT_LEAST` by default | Explicit tokens only | Clients keep a small token map per session; `BOUNDED` must be requested. |
| 41 | Schema validation | The PD refuses non-compliant segments from BACKFILL on and validates in the state-change transaction | Validate a snapshot of segment ids | A seal or merge can be rejected and retried during a schema change. |
| 42 | I/O of filtered search | Check the filter in RAM first; exact reads for the best 2 × `top_k` that pass; PQ scan without the graph below about 1% selectivity | Grow the search list until enough results pass | Candidates are ranked by PQ distance before the exact reads, so recall depends on the 2× margin; the planner needs a selectivity estimate. |
| 43 | Deleted slots in large segments | Rewrite a single segment when 25% of its slots are deleted | Wait for a size-ratio merge | Up to 16 GB rewritten per vacuum, rate-limited. |
| 44 | Outbox delivery | One cursor and send queue per shard | One sequential sender per database | One log position per shard to track; a cursor behind log retention reads from the archive. |
| 45 | Commit point of a split | The fence entry in the parent's Raft log | State held only by the PD | A rebuilt PD must collect every group's report before it serves the map. |
| 46 | Memtable memory | Off-heap, with a budget per node; the largest memtable seals first | Up to 1 GiB per store on the Go heap | On a busy node a store can seal early and produce smaller segments. |
| 47 | Watermark on followers | The shard leader relays (W, log index) | Followers wait for real frames | A follower read can wait one heartbeat. |
| 48 | Identity of a segment | One content hash per segment id; the first valid registration wins | Any local build counts as the segment | A replica with a losing build downloads the registered file; deletes travel in logical form because slot numbers differ between builds. |
| 49 | Off-heap memory | Strict pinned and evictable parts; a segment is mounted only after its pinned bytes are reserved | One shared evictable pool | A node can refuse a segment while its sector cache still has room. |
| 50 | Read wait and write throttle | Throttle from 1 s of lag; reads wait up to their deadline, at most 5 s | A 2 s read wait with a 5 s throttle threshold | Writes to a lagging store slow down earlier. |
| 51 | Memory for replacements | Reuse the pinned bytes of what is replaced, plus a maintenance reserve sized for one full segment | Admission control on every mount | About 288 MB of pinned memory per node is kept free; a node runs as many replacements at once as the reserve covers. |
| 52 | Provisional builds across restarts | Local segment manifest with a checksum and a provisional flag per file | Reject any file whose hash differs from the registry | Startup handles three cases (registered, provisional, corrupt); a provisional file can stay in use for a while. |
| 53 | Query grammar in the IDE | One grammar: the server's parser, through `Parse` and `Explain` | A second parser in the browser | Error marks and completion need a round trip, so they are debounced. |
| 54 | Drawing and text | Two-way sync inside a drawable subset; read-only drawing outside it | Always two-way, or only generating text from the drawing | Some valid queries cannot be edited by drawing. |
| 55 | Editing query results | Only rows that map to one record, saved as an ordinary `Batch` with checks | Editing any result set | Joined and aggregated results are read-only. |
| 56 | IDE before SQL exists | The visual builder runs on RPC calls until M6 | Wait for M6 | The builder's query model has to map to both RPC calls and SQL/PGQ. |
| 57 | Saved queries and history | Saved queries in a system database, one row per query, owned by its user, with a per-user quota; run history in the browser | A per-user store inside each tenant database, or a grant exception for READ users | One more Raft group; saved queries are not in a tenant's backup; history does not follow the user to another browser. |
| 58 | Where session tokens live | In the browser app's memory, sent in the request message for the store queried | In the login cookie, or in a request header | A page reload drops the tokens, so the first read after it is a plain `SNAPSHOT` read. |
| 59 | Query vector for "find similar" | `like_record_id`, resolved by the server at the snapshot point; raw vectors are also accepted | The client downloads the vector and sends it back; an embedding service inside the product | One more read before the search; text or images must be embedded outside CharmeGo. |
| 60 | Record versions before replication | From M0, the database's commit sequence number, stamped on each record a commit changes; the M3 log continues from it | Wait for M3; compare metadata only; a counter per record | 8 B per record and a format change in M0; clients treat the version as opaque. |
| 61 | `Explain` | Only on request; plan-only uses catalog statistics, explain-and-run executes the query | An `Explain` on every typing pause | The plan-only form shows estimates, and they can differ from what a run does. |
| 62 | When the system database exists | Created on the first saved-query write, by the system through the PD, idempotently | Created at start-up, or when the web gateway is enabled | The first save in a cluster is slower; code that lists saved queries must accept that the database is missing. |

## Invariants

The spec proves these; the simulator checks them.

1. **Quorum-gated outbox.** No frame with LSN > `CommitIndex` ever leaves
   the DB group.
2. **Idempotent apply.** A shard applies `(split_epoch, db_lsn)` at most
   once; older split epochs are rejected.
3. **SNAPSHOT reads.** A HYBRID read at X returns a vector version exactly
   when its `begin_lsn ≤ X` and its slot's `end_lsn` is absent or greater
   than X, on every group it touches.
4. **Fencing.** After step 4 of a split or merge, every parent (virtual
   shard 0 included) applies nothing above F.
5. **Schema versions.** At most two schema versions are live at any moment.
6. **GC safety.** No replica or segment merge drops a version that an
   active reader can still see.
7. **Truncation safety.** Local log truncation never passes
   `min(QuorumCommittedLSN, ArchivedLSN)`, unless `shrink_pitr` is set, and
   then the PITR gap is recorded.
8. **Token monotonicity.** A session token never moves backwards, including
   across splits and merges.
9. **Split-chain closure.** Every token `parent@k` with `k ≤ F` translates,
   through the whole chain, into child tokens whose state includes
   `parent@k`.
10. **Exact scores.** Every distance a shard returns is the full-precision
    distance between the query and the stored vector.
11. **Membership safety.** A replica counts toward the quorum only after it
    has caught up as a learner; at most one membership change per group is
    in flight.
12. **PD recovery.** A PD rebuilt from its snapshot and the groups' reports
    never assigns a vbucket to two shards.
13. **Segment immutability and lifetime.** A sealed segment is never
    modified, and it is deleted only when no shard, snapshot or backup
    references it.
14. **Range ownership.** A search returns a vector from a shared segment
    only if its vbucket lies in the searching shard's range.
15. **Linearizable snapshot points.** The snapshot point of a read without
    a token is at or after every write acknowledged before the read began.
16. **Recoverable stores.** Every store except `durability = none` can be
    rebuilt from the latest Raft snapshot plus the log after it.
17. **Nothing withheld.** Every applied version is searchable, in a
    memtable, an immutable memtable or a segment; the segment count limits
    writes only.
18. **Filter completeness.** A filtered search never skips a segment
    because an index is missing; it falls back to a slower exact path.
19. **One LSN space per comparison.** Versions are compared with a read
    point only inside one LSN space; an inherited STANDALONE segment is
    flattened when mounted and keeps no parent LSNs.
20. **Separate deletes.** A delete recorded by one shard never hides a
    vector from another shard that shares the segment.
21. **Public filters only.** A query filters only on attributes whose
    schema state is PUBLIC.
22. **Segment size bound.** No segment exceeds the maximum segment size,
    whether built by a seal, a merge or a bulk load.
23. **Atomic visibility.** The effects of a HYBRID transaction become
    visible at one `DB_LSN`: a read at X sees all of them, on every group,
    or none.
24. **Serializable writes.** The committed HYBRID transactions of a
    database are equivalent to running them one at a time in log order.
25. **Shard-local checks.** A compare-and-set check in a STANDALONE store
    never spans shards.
26. **Same visible set.** All replicas of a vector shard agree on the
    set of (id, `begin_lsn`, `end_lsn`), even if their index graphs differ.
27. **Canonical segments.** The registry holds one content hash per
    segment id. Only that file is shipped, archived or shared; a provisional
    local build is used by the replica that built it and by nothing else.
28. **Read-set validation.** A `Batch` with "unchanged since X" checks
    commits only if none of the listed records changed after X.
29. **Watermark safety.** A shard's AdvanceLSN watermark W is set only
    when no outbox frame with LSN ≤ W is missing; a lost W can always be
    requested again.
30. **Indexed segments.** Once an attribute is in BACKFILL or later, no
    segment without its index enters the registry.
31. **Split commit point.** A split whose fence entry is in the parent's
    log is always completed; one without it leaves no visible effect.
32. **Per-shard order.** Outbox frames reach each shard in `DB_LSN`
    order; nothing depends on the order between shards.
33. **Follower watermark.** A follower uses a watermark only after it has
    applied the log index the watermark was issued at.
34. **Throttle before failure.** The lag at which writes to a store are
    slowed is below the longest time a read waits.
35. **Pinned memory.** Nothing in the pinned part of the off-heap pool is
    evicted, and a segment is mounted only after its pinned bytes are
    reserved.
36. **Logical deletes.** Deletes cross replicas and shards as
    (`internal_id`, `begin_lsn`, `end_lsn`), never as slot numbers.
37. **Replacements always fit.** A seal, merge, vacuum or file switch is
    never refused for lack of pinned memory.
38. **Durable before truncation.** A replica truncates its log past a
    seal point only after that segment is durable on its disk and listed in
    its manifest.
39. **A registered file always follows.** For every sealed LSN range, some
    replica registers a segment: the builder, or any replica holding a valid
    provisional build.
40. **IDE edits are ordinary transactions.** Nothing the IDE does bypasses
    `Batch`, grants or RLS.
41. **Round trip.** For a query inside the drawable subset, text → drawing
    → text gives an equivalent query.
42. **One grammar.** Every syntax error and plan the IDE shows comes from
    the server that would run the query.
43. **The cookie is only a login.** No session token or query state is
    stored in it.
44. **Similar-to is a read.** A search by `like_record_id` fails exactly
    when the caller could not read that record.
45. **Typing costs no data access.** Nothing the IDE does on a keystroke
    reads a shard or a database group; only an explicit run or explain does.
46. **Versions only grow.** A record's version increases with every
    change to its fields or edges, also across the M0 → M3 upgrade and across
    a restore: a log never starts at or below a version already in its data.
47. **No IDE cost without the IDE.** A process that never receives a
    saved-query write holds no system database.

## Defaults and SLO assumptions

Starting values to validate with benchmarks; none is a measurement yet.

| Setting or target | Default / assumption |
|---|---|
| Token TTL | 1 h |
| Schema lease | 10 s |
| `AdvanceLSN` watermark | sent when needed, at most 20 per second per shard, coalesced per node pair |
| Wait for `applied_lsn ≥ X` | the request's deadline, at most 5 s, then `UNAVAILABLE` |
| SNAPSHOT read deadline on leaders, voters and shards | 30 s (longer reads go to learners) |
| Outbox lag throttle | starts at 1 s of lag and tightens; always below the read wait |
| Disk watermarks | 70% alert, 85% throttle, 95% policy |
| Split / merge thresholds | split at 10M vectors per shard, merge below 1M |
| Exact flat scan | below 4k vectors |
| Memtable seal | 1M vectors or 1 GiB per store, or earlier when the node's memtable budget is full |
| Vacuum trigger | 25% of a segment's slots deleted |
| Filtered search | exact reads for the best 2 × `top_k` passing candidates; F5 below about 1% selectivity; oversampling capped at 10× |
| PQ code size | 32–64 B per vector; trained at the first seal |
| Pinned RAM per sealed vector | 40–72 B (PQ code plus the slot → id entry) |
| Sector cache minimum | 20% of the off-heap pool |
| Maintenance reserve | pinned bytes of one full segment (about 288 MB); one replacement at a time per reserve |
| Tiered merge | size ratio 4; inherited segments first |
| Maximum segment size | 4M vectors (about 16 GB of sectors) = split threshold / 2.5 |
| Sharing a segment by reference at a split | child on the same node and owning at least half of it; otherwise a range-filtered copy |
| Write backpressure by segments per shard | slow at 6, merge rate at 8, stop at 12 |
| Immutable memtables waiting for a seal | at most 2 per shard |
| Sustained ingest per shard | 5k vectors/s (bounded by segment builds; bursts go to the memtable queue) |
| Shard merge precondition | parents hold ≤ 6 segments together |
| F2 budget | 4 MB of ID bitmaps per query; beyond that F4 |
| `top_k` cap | 100 per query |
| Beam search | beam width 4, search list max(100, 2 × `top_k`), doubled on inherited segments (tuned by the recall canary) |
| p99 point read (leader, same region) | 5 ms |
| p99 write commit (3 voters, same region) | 10 ms |
| p99 filtered hybrid search (10M vectors, top_k 10, NVMe) | 50 ms |
| Recall@10 floor (recall canary alert) | 0.95 |
| IDE checks while typing | `Parse` after 300 ms without a keystroke; a newer keystroke cancels the one in flight; query text up to 64 KB |
| Saved queries per user | 1,000 queries, 64 KB each |
| Run history in the browser | the last 500 runs per database |

## Milestones from the current code

| Milestone | Builds | Reuses from the repo today |
|---|---|---|
| **M0** Harden the single node | Directory lock, journal compaction, automatic checkpoints, TLS, `context` on store operations, format versions, disk watermarks, a commit sequence number per database, stamped on records, returned by reads and checkable in `Batch` | `graph`, `vector`, `catalog`, `server` |
| **M1** Runtime abstraction | `sim.Runtime`, the linter, a simulator covering single-node crashes and full disks | All packages (inject the runtime) |
| **M2** Durable ordered log | One log per database, archive with outage policy, backup and PITR, a resumable `Watch`, audit log | `vector/wal` framing, `changefeed` |
| **M3** Replication | `etcd-io/raft` DB groups, learners, membership changes, embedded PD with DR snapshots, ReadIndex reads, the log of each DB group starts above the last M0 sequence number, so record versions become LSNs without going backwards ("unchanged since X" checks in `Batch`), `hnsw` stores in Raft snapshots, lag metrics | `store.Apply` as the state machine |
| **M4** Storage engines | B+tree, buffer manager, MVCC graph; vector tier: several sealed segments per store with tiered merge, immutable memtable queue, node-wide off-heap memtable budget, pinned and evictable memory parts with a maintenance reserve, local segment manifest, slot → id arrays, write backpressure, vacuum by deleted share, PQ codes in RAM, off-heap delete arrays by slot, per-segment ID index, metadata columns and side indexes, maximum segment size, `begin_lsn` in sectors, O_DIRECT sector reads, recall canary | `vector.DB` (WAL + HNSW memtable + checkpoint), `diskann` (Vamana, sector layout, CRC footer), `hnsw`, `olap` (CSR) |
| **M5** Vector shards | Vbuckets, virtual shard 0 and extraction, outbox with per-shard cursors, per-store backpressure and on-demand watermarks relayed to followers, split entries in the parent's log, build-once segment shipping with content hashes, split and merge with shared segments, per-shard delete arrays, flatten-at-mount for inherited segments and chained tokens, segment registry, filter paths F1–F5 | `sssp` and `olap` stay on learners |
| **M6** Query language | SQL/PGQ on top of the RPC ops | `QueryService` |
| **UI-A** IDE stage A (after M0; needs no cluster work) | Visual query builder on RPC calls, `like_record_id` in `Search`, catalog introspection, cancel, consistency selector, run history in the browser, saved queries in the system database (created on the first save); the graph editor's save checks record revisions (M0) | Graph canvas editor in `web-ui/frontend`, `QueryService`, `MonitorService` |
| **UI-B** IDE stage B (with M6) | SQL editor, `Parse` while typing, `Explain` on request (plan only, explain and run), EXPLAIN panel, two-way sync of drawing and text, editable result grid, streamed results | Stage A's query model |

## Open questions

- Validate every value in *Defaults and SLO assumptions* with benchmarks
  before M3; the split, merge, seal and merge-ratio thresholds depend on
  them.
- Maximum number of databases (Raft groups) per cluster and per node.
- Whether multi-region deployments are in scope; every latency above
  assumes one region.
