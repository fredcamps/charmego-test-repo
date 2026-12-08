# CharmeGo target architecture (v7.3)

**Status:** target design, not the current code. The current architecture
(single node, gRPC server, layered `internal/` packages) is described in
[INTERNAL_PACKAGES.md](../INTERNAL_PACKAGES.md); the milestones at the end
lead from it to this design. Earlier versions are kept in
[docs/architecture/](architecture/).

The same design runs as one process (embedded placement driver, one voter,
no archive), so CharmeGo stays usable as a `go get` library while the
distributed parts are added.

## Changes from v7.2

v7.3 puts DiskANN, which CharmeGo already has, at the centre of the vector
tier. Until v7.2 the tier was built on compressed in-memory HNSW segments
with float32 copies in the archive.

| # | Change | Effect |
|---|---|---|
| D1 | Vector tier per shard: HNSW memtable (exact f32, RAM) → sealed DiskANN/Vamana segments on NVMe → tiered merge (FreshDiskANN StreamingMerge) → archive | Memory per vector drops to the PQ code; NVMe becomes a requirement for `diskann` stores |
| D2 | PQ codes guide the search only; each sector holds the full vector, so shards return **exact f32 distances** | Scores are comparable across shards and segments by construction; codebook versions only affect recall |
| D3 | Snapshot versions: `begin_lsn` per vector in its NVMe sector, `end_lsn` in an in-RAM delete map | The 16 B per-vector RAM header of v7.2 is gone; RAM cost is per deleted vector |
| D4 | Splits and merges share immutable sealed segments by reference, filtered by vbucket range; compaction separates them later | A split no longer rebuilds an index; only memtables are rebuilt |
| D5 | Sealed `.dann` segments are the archive artifact | The separate float32 extents are gone; SeaweedFS leaves the query path |
| D6 | Filters: F1 reads the sectors of ≤512 IDs directly (exact); F3 uses Filtered-Vamana labels | F1 no longer sets `results_degraded` |
| D7 | Codebook retraining affects new and merged segments only; no background re-encode; SQ8 stage removed | Simpler lifecycle |
| D8 | Store engines: `hnsw` (memory only) and `diskann` (durable, default for vector shards) | Matches the engines in the code today |
| D9 | Segment lifetime is reference-counted by the PD (shards, snapshots, backups) | Shared segments are never deleted while in use |

## Blueprint

```
====================================================================================================
[ TIER 1: CLIENTS ]
  Web UI (React + Vite) ── Connect-RPC (binary protobuf; JSON in dev) ── BFF keeps encrypted cookie
  Go SDK (public pkg/client) | grpcurl via reflection (behind a setting)
  Request meta : consistency = SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag)  (see matrix) + token
  Response meta: token {db_lsn | shard→raft_index}, read_lsn, is_stale, results_degraded,
                 no_global_cut (STANDALONE multi-shard), segments_searched / segments_skipped
  Tokens expire (token TTL, default 1 h); expired → FAILED_PRECONDITION "re-read"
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
│  └── SQL/PGQ: ISO SQL:2023 Part 16 MATCH + VECTOR_DISTANCE() — milestone M6, not before          │
│ BINDER: single authorization point — grants + RLS read from the PD catalog                      │
│ SCOPE: every query and transaction stays inside ONE database (no cross-database joins or txns)  │
│ STORE MODES (catalog-enforced, immutable per store):                                             │
│  ├── HYBRID     : graph + metadata + vectors; ordered by DB_LSN; all writes via the DB group     │
│  └── STANDALONE : vectors + unindexed metadata; Path A bulk ingest; ordered per shard raft_index│
│ VECTOR ENGINES: `diskann` (durable, default) | `hnsw` (memory only: caches, tests, single node)  │
│ FILTER PLANNER (hybrid):                                                                         │
│  F1 ≤512 IDs      → read those IDs' sectors directly → exact f32 distances                       │
│  F2 513..1M IDs   → Roaring64 sliced by vbucket range → bitmap checked during beam search        │
│  F3 declared attrs→ Filtered-Vamana labels in segments + bitmap index in the memtable            │
│  F4 >1M/unbounded → beam search + post-filter with adaptive oversampling → may set degraded      │
│ READ ROUTING: SNAPSHOT/AT_LEAST → leader or caught-up voter/shard; deadline 30 s                 │
│               BOUNDED or longer reads → learners (DB group and vector shards)                    │
└──────────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                               ▼
====================================================================================================
[ TIER 3a: CONTROL PLANE — PLACEMENT DRIVER (3-node Raft; embedded single voter in single-node) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ • Catalog: Cluster → Database (= tenant: quotas, placement, DEK ref) → Stores (mode, engine,    │
│   schema)                                                                                        │
│ • Users & grants (source of truth) | Key ring: KEK → DEK v1, v2 … (+ revocation state)           │
│ • VBucket map: 65,536 fixed vbuckets → contiguous ranges per shard; versioned by map epoch       │
│ • Split/merge records: {parents[], children[], vbucket ranges, fence_lsn F, split_epoch,         │
│   child_start_index per child, shared segment ids, created_at}; chained; kept ≥ token TTL        │
│ • Segment registry: sealed segment id → {store, vbucket range, codebook_ver, LSN range, refs};   │
│   refs = shards + snapshots + backups; a segment is deleted only at refs = 0                     │
│ • PQ codebook per store: trained at the first seal; retrained on drift; versions distributed     │
│ • Schema lease (10 s) + online DDL: DELETE_ONLY→WRITE_ONLY→BACKFILL→VALIDATE→PUBLIC;            │
│   advances to N+1 only after every DB group and shard acks N  (≤2 live schema versions)          │
│ • Placement: replica moves via Raft joint consensus (ConfChangeV2), new replica joins as learner │
│   and is promoted once caught up; shard MERGE = inverse split of adjacent ranges                 │
│ • Off the hot path: groups hold their own leader leases; routers cache maps and refresh on a     │
│   map-epoch mismatch error                                                                       │
│ • Disaster recovery: PD snapshots to the archive; a lost PD is rebuilt from the last snapshot    │
│   plus each group's self-reported {ranges, split_epoch, applied index, segment ids}              │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
[ TIER 3b: DATA PLANE — etcd-io/raft groups over one batched multi-Raft transport ]
┌─────────────────────────────────────────────┐  ┌─────────────────────────────────────────────────┐
│ DB GROUP (one per database)                 │  │ VECTOR SHARDS (one Raft group each; own a       │
│ LEADER                                      │  │ contiguous vbucket range)                       │
│ • Group-commit Raft log = the WAL;          │  │ • Apply idempotent on (split_epoch, db_lsn)     │
│   DB_LSN = this log's index                 │  │ • Vector tier (see Tier 4): HNSW memtable +     │
│ • internal_id = vbucket(16b) ‖ seq(48b)     │  │   sealed DiskANN segments (own or shared)       │
│   vbucket = hash(external_id) → no hot tail │  │ • SNAPSHOT@X: begin_lsn ≤ X (sector) and        │
│ • STAGE M0 (default): VIRTUAL SHARD 0 inside│  │   end_lsn > X or absent (delete map)            │
│   the state machine, owns vbuckets 0..65535;│  │ • Reads wait until applied_lsn ≥ X, at most 2 s │
│   no outbox, atomic hybrid commits          │  │   → then UNAVAILABLE (never hang)               │
│ • M0 → M1 = the standard split protocol,    │  │ • Voters + optional learners (long scans)       │
│   parent = virtual shard 0; size-triggered  │  │ • STANDALONE shards: same vbucket routing;      │
│   extraction goes straight to ≥2 shards     │  │   own Raft log, tokens = raft_index             │
│ • STAGE M≥1: Outbox streamer: only          │  │                                                 │
│   LSN ≤ CommitIndex ────────────────────────┼──┼►COORDINATOR: merges M × top_k EXACT f32       │
│   + AdvanceLSN heartbeat every 50 ms        │  │ distances (no cross-shard score bias);          │
│ • BACKPRESSURE: if any shard of a store lags│  │ results_degraded only on timeouts or skipped    │
│   > max_outbox_lag (5 s), hybrid writes to  │  │ segments                                        │
│   that store are throttled; BOUNDED reads   │  │                                                 │
│   keep working                              │  │                                                 │
│ VOTERS: quorum / HA only                    │  │                                                 │
│ LEARNERS (non-voting): CSR BFS, PAX OLAP,   │  │                                                 │
│   BOUNDED reads; local MVCC GC              │  │                                                 │
└─────────────────────────────────────────────┘  └─────────────────────────────────────────────────┘
  SPLIT PROTOCOL (virtual shard 0, hybrid and standalone alike; moves whole vbucket ranges):
   1. PD records split intent {parent, children, ranges}
   2. Children take references to the parent's sealed segments (filtered by their vbucket range);
      only the parent's memtable contents are copied, from a snapshot at L0
   3. Catch up: archive [L0..sealed] + live log (DB group log, outbox, or parent's Raft log) → L1
   4. Fence: parent split_epoch++; outbox re-routes exactly at fence LSN F; parent rejects > F
   5. Children apply (L1..F]; PD publishes new map + split record with child_start_index per child
   6. Parent retired after its read leases drain; its segment refs pass to the children.
      Later merges inside each child rewrite shared segments into child-owned ones.
  MERGE PROTOCOL: same steps with two parents and one child (the child references both parents'
  segments; no rebuild)
====================================================================================================
[ TIER 4: STORAGE ENGINE (PER NODE) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ GRAPH AND METADATA ENGINES                                                                       │
│ • CoW B+Tree (16 KB pages) + Roaring secondary indexes + OCC validator                           │
│ • MVCC graph: skip-list (hot edges) + immutable CSR slabs; PAX column segments on learners only  │
│ VECTOR TIER (`diskann` engine, per shard)                                                        │
│ • <4k vectors: exact f32 flat scan                                                               │
│ • MEMTABLE: HNSW over exact f32 in RAM (+ bitmap index for declared attributes); sealed at the  │
│   memtable budget (default 1M vectors or 1 GiB)                                                  │
│ • SEALED SEGMENT (immutable, one file): Vamana graph; one 4 KB-aligned sector per node =        │
│   {f32 vector, neighbor ids, begin_lsn, Filtered-Vamana labels}; PQ codes + entry points in RAM │
│ • DELETE MAP per segment in RAM: id → end_lsn (updates = delete + insert into the memtable)      │
│ • SEARCH: memtable HNSW ∪ beam search per segment (PQ distances choose the path, sectors read    │
│   via O_DIRECT, full vectors give exact distances) → exact f32 top-k                             │
│ • TIERED MERGE (FreshDiskANN StreamingMerge): merge segments of similar size (ratio 4), drop     │
│   versions below the GC horizon, patch the graph instead of rebuilding; target ≤ 8 segments     │
│   searched per query                                                                             │
│ • PQ codebook per store (32–64 B per vector), used for navigation only; new codebook versions    │
│   apply to newly sealed or merged segments; drift monitor → retrain                              │
│ • `hnsw` engine: memtable only, no segments, nothing on disk (as today)                          │
│ • SIMD: goat-generated AVX2/NEON + pure-Go fallback (PQ table lookups, f32 L2/IP/cosine);        │
│   integer kernels bit-exact, f32 within ε                                                        │
│ BUFFER MANAGER (its own component)                                                               │
│ • O_DIRECT 4 KB sector reads into an off-heap slab pool (Clock-Pro, hard byte cap); hot         │
│   sectors near entry points stay cached                                                          │
│ • WAL: O_DIRECT + fdatasync | archive uploads with fadvise(DONTNEED)                             │
│ • Memory = GOMEMLIMIT (heap) + slab cap + kernel headroom; default 25/55/20, checked against the │
│   cgroup at start-up. Vector RAM ≈ memtable + PQ codes + delete maps                             │
│ ARCHIVE (S3-compatible, SeaweedFS by default; OPTIONAL in single-node)                           │
│ • Sealed log segments (wal-db{id}-lsn{l}) + DB snapshots + sealed .dann segments + PD snapshots │
│   + audit log; SeaweedFS is never on the query path                                              │
│ • Envelope encryption KEK → DEK vN: rotation = new DEK; revocation = re-encrypt job              │
│ • Backup = snapshot + sealed segments + log | PITR = restore + replay to an LSN or time          │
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
│   mid-seal and mid-segment-merge, chained splits, replica moves, PD loss and rebuild             │
│ • Oracle: linearizable writes per group | SNAPSHOT reads across DB group and shards | split      │
│   fencing | ≤2 schema versions | GC never drops a visible version | token monotonicity |         │
│   split-chain closure | token expiry honoured | no write acked past a full disk | exact scores   │
│   | no segment deleted while referenced                                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
[ CROSS-CUTTING: OBSERVABILITY ]
  Metrics (OpenMetrics) per group: commit p50/p99, apply lag, outbox lag, archive lag, slab hit
  rate, sector reads per query, segments per query, merge backlog, schema version, split/merge
  progress | Recall canary: periodic exact-vs-ANN sample per store → measured recall@k |
  Audit log of DDL, DCL and logins → archive | OTel traces end to end
====================================================================================================
```

## Consistency matrix

| Store mode | SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag) |
|---|---|---|---|
| HYBRID | Yes: one cut at `db_lsn` X across the DB group and every shard | Yes: `db_lsn` | Yes: learners |
| STANDALONE, one shard touched | Yes, within that shard | Yes: `raft_index` | Yes |
| STANDALONE, several shards | No global cut: each shard reads its own latest state; response sets `no_global_cut` | Yes: per-shard token map | Yes |
| `hnsw` engine (any mode) | Only versions still in memory; no history after restart | Yes | Yes |

## Decisions and trade-offs

| # | Decision | Chosen | Rejected alternative | Cost accepted |
|---|---|---|---|---|
| 1 | Consistency of hybrid reads | SNAPSHOT at X: `begin_lsn` in the sector, `end_lsn` in the delete map | "At least X" (monotonic reads only) | 8 B per vector on NVMe and 16 B per deleted vector in RAM. Shard GC is tied to the oldest reader, bounded by the 30 s read deadline. |
| 2 | Hot last shard | `internal_id = vbucket ‖ seq`, routed by hash | Monotonic IDs with range splits | IDs are not globally ordered. |
| 3 | Shard routing for both store modes | One vbucket scheme for hybrid and standalone | Separate schemes per mode | At most 65,536 shards. |
| 4 | When vectors leave the DB group | M0 as virtual shard 0; extraction uses the standard split | A separate migration path | Vector visibility goes through the outbox after the fence, so write-to-visible latency rises. |
| 5 | Vector tier | HNSW memtable + sealed DiskANN segments on NVMe | Compressed in-memory HNSW segments (v7.2) | Each segment search costs about 30–60 random 4 KB reads (≈1–3 ms on NVMe); NVMe is required; two index types to maintain. |
| 6 | Scoring | Exact f32 from the sector read during the search; PQ only for navigation | ADC scores merged across shards (v7.2) | None at merge time; recall depends on PQ quality and beam width. |
| 7 | Splits and merges | Share sealed segments by reference, filtered by range | Rebuild child indexes | Searches skip out-of-range nodes in shared segments until a merge rewrites them; segments need reference counting. |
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
| 20 | Lagging shards | Throttle hybrid writes past `max_outbox_lag` | Unbounded lag | Write throughput drops to what the slowest shard can index. |
| 21 | Cross-database work | Not supported | Cross-database transactions | Applications that need it must coordinate themselves. |

## Invariants

The spec proves these; the simulator checks them.

1. **Quorum-gated outbox.** No frame with LSN > `CommitIndex` ever leaves
   the DB group.
2. **Idempotent apply.** A shard applies `(split_epoch, db_lsn)` at most
   once; older split epochs are rejected.
3. **SNAPSHOT reads.** A HYBRID read at X returns a vector exactly when
   `begin_lsn ≤ X` and its `end_lsn` is absent or greater than X, on every
   group it touches.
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

## Defaults and SLO assumptions

Starting values to validate with benchmarks; none is a measurement yet.

| Setting or target | Default / assumption |
|---|---|
| Token TTL | 1 h |
| Schema lease | 10 s |
| `AdvanceLSN` heartbeat | 50 ms |
| Wait for `applied_lsn ≥ X` | 2 s, then `UNAVAILABLE` |
| SNAPSHOT read deadline on leaders, voters and shards | 30 s (longer reads go to learners) |
| `max_outbox_lag` | 5 s |
| Disk watermarks | 70% alert, 85% throttle, 95% policy |
| Split / merge thresholds | split at 10M vectors per shard, merge below 1M |
| Exact flat scan | below 4k vectors |
| Memtable seal | 1M vectors or 1 GiB |
| PQ code size | 32–64 B per vector; trained at the first seal |
| Tiered merge | size ratio 4; ≤ 8 segments searched per query |
| Beam search | beam width 4, search list 100 (tuned by the recall canary) |
| p99 point read (leader, same region) | 5 ms |
| p99 write commit (3 voters, same region) | 10 ms |
| p99 filtered hybrid search (10M vectors, top_k 10, NVMe) | 50 ms |
| Recall@10 floor (recall canary alert) | 0.95 |

## Milestones from the current code

| Milestone | Builds | Reuses from the repo today |
|---|---|---|
| **M0** Harden the single node | Directory lock, journal compaction, automatic checkpoints, TLS, `context` on store operations, format versions, disk watermarks | `graph`, `vector`, `catalog`, `server` |
| **M1** Runtime abstraction | `sim.Runtime`, the linter, a simulator covering single-node crashes and full disks | All packages (inject the runtime) |
| **M2** Durable ordered log | One log per database, archive with outage policy, backup and PITR, a resumable `Watch`, audit log | `vector/wal` framing, `changefeed` |
| **M3** Replication | `etcd-io/raft` DB groups, learners, membership changes, embedded PD with DR snapshots, lag metrics | `store.Apply` as the state machine |
| **M4** Storage engines | B+tree, buffer manager, MVCC graph; vector tier: several sealed segments per store with tiered merge, PQ codes in RAM, LSN-stamped delete maps, `begin_lsn` in sectors, O_DIRECT sector reads, recall canary | `vector.DB` (WAL + HNSW memtable + checkpoint), `diskann` (Vamana, sector layout, CRC footer), `hnsw`, `olap` (CSR) |
| **M5** Vector shards | Vbuckets, virtual shard 0 and extraction, outbox with backpressure, split and merge with shared segments and chained tokens, segment registry, filter paths F1–F4 | `sssp` and `olap` stay on learners |
| **M6** Query language | SQL/PGQ on top of the RPC ops | `QueryService` |

## Open questions

- Validate every value in *Defaults and SLO assumptions* with benchmarks
  before M3; the split, merge, seal and merge-ratio thresholds depend on
  them.
- Maximum number of databases (Raft groups) per cluster and per node.
- Whether multi-region deployments are in scope; every latency above
  assumes one region.
- Whether the `hnsw` engine should offer SNAPSHOT history across restarts
  (today it keeps nothing on disk).
