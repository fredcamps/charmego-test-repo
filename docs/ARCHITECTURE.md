# CharmeGo target architecture (v7.2)

**Status:** target design, not the current code. The current architecture
(single node, gRPC server, layered `internal/` packages) is described in
[INTERNAL_PACKAGES.md](../INTERNAL_PACKAGES.md); the milestones at the end
lead from it to this design. Earlier versions are kept in
[docs/architecture/](architecture/).

The same design runs as one process (embedded placement driver, one voter,
no archive), so CharmeGo stays usable as a `go get` library while the
distributed parts are added.

## Changes from v7.1

| # | Change | Gap it closes |
|---|---|---|
| C1 | `DB_LSN` is the DB group's Raft log index; the shard fence uses a separate **split epoch**, not the Raft term | Two counters with unclear relation |
| C2 | Consistency matrix per store mode; STANDALONE has no cross-shard SNAPSHOT | SNAPSHOT was implied for stores that have no shared LSN |
| C3 | Archive outage policy with disk watermarks | Truncation waits on the archive, so an outage filled the NVMe |
| C4 | Outbox backpressure (`max_outbox_lag`) | A lagging shard made SNAPSHOT reads wait or fail indefinitely |
| C5 | Read deadlines; long reads go to learners, which vector shards can now have too | Long SNAPSHOT reads on shards pinned GC |
| C6 | Membership changes (joint consensus, learner first) and shard merge | Only splits existed; no replica moves |
| C7 | Explicit scope limits: no cross-database queries or transactions | Left implicit |
| C8 | Observability: lag metrics, recall canary, audit log | Only OTel tracing was named |
| C9 | PD disaster recovery from archive + groups' self-reports | PD loss was unhandled |
| C10 | Default values and SLO assumptions, marked as such | All numbers were open |

## Blueprint

```
====================================================================================================
[ TIER 1: CLIENTS ]
  Web UI (React + Vite) ── Connect-RPC (binary protobuf; JSON in dev) ── BFF keeps encrypted cookie
  Go SDK (public pkg/client) | grpcurl via reflection (behind a setting)
  Request meta : consistency = SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag)  (see matrix) + token
  Response meta: token {db_lsn | shard→raft_index}, read_lsn, is_stale, results_degraded,
                 no_global_cut (STANDALONE multi-shard), codebook_vers[]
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
│ FILTER PLANNER (hybrid):                                                                         │
│  F1 ≤512 IDs      → per-shard scan of those IDs (SQ8/PQ); exact_rerank=true → f32 for top ≤50    │
│  F2 513..1M IDs   → Roaring64 sliced by vbucket range (high bits) → ACORN-HNSW per shard         │
│  F3 declared attrs→ shard-local replicated bitmap index → ACORN-HNSW                             │
│  F4 >1M/unbounded → HNSW + post-filter with adaptive oversampling → may set results_degraded     │
│ READ ROUTING: SNAPSHOT/AT_LEAST → leader or caught-up voter/shard; deadline 30 s                 │
│               BOUNDED or longer reads → learners (DB group and vector shards)                    │
└──────────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                               ▼
====================================================================================================
[ TIER 3a: CONTROL PLANE — PLACEMENT DRIVER (3-node Raft; embedded single voter in single-node) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ • Catalog: Cluster → Database (= tenant: quotas, placement, DEK ref) → Stores (mode, schema)     │
│ • Users & grants (source of truth) | Key ring: KEK → DEK v1, v2 … (+ revocation state)           │
│ • VBucket map: 65,536 fixed vbuckets → contiguous ranges per shard; versioned by map epoch       │
│ • Split/merge records: {parents[], children[], vbucket ranges, fence_lsn F, split_epoch,         │
│   child_start_index per child, created_at}; translation follows chains; kept ≥ token TTL         │
│ • Vector lifecycle per STORE: f32 → SQ8 → PQ and codebook retraining, once per store             │
│ • Schema lease (10 s) + online DDL: DELETE_ONLY→WRITE_ONLY→BACKFILL→VALIDATE→PUBLIC;            │
│   advances to N+1 only after every DB group and shard acks N  (≤2 live schema versions)          │
│ • Placement: replica moves via Raft joint consensus (ConfChangeV2), new replica joins as learner │
│   and is promoted once caught up; shard MERGE = inverse split of adjacent ranges (< 1M vectors)  │
│ • Off the hot path: groups hold their own leader leases; routers cache maps and refresh on a     │
│   map-epoch mismatch error                                                                       │
│ • Disaster recovery: PD snapshots to the archive; a lost PD is rebuilt from the last snapshot    │
│   plus each group's self-reported {ranges, split_epoch, applied index}                           │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
[ TIER 3b: DATA PLANE — etcd-io/raft groups over one batched multi-Raft transport ]
┌─────────────────────────────────────────────┐  ┌─────────────────────────────────────────────────┐
│ DB GROUP (one per database)                 │  │ VECTOR SHARDS (one Raft group each; own a       │
│ LEADER                                      │  │ contiguous vbucket range)                       │
│ • Group-commit Raft log = the WAL;          │  │ • Apply idempotent on (split_epoch, db_lsn)     │
│   DB_LSN = this log's index                 │  │ • Per-slot [begin_lsn, end_lsn) → SNAPSHOT@X    │
│ • internal_id = vbucket(16b) ‖ seq(48b)     │  │   (HNSW keeps soft-deleted nodes anyway)        │
│   vbucket = hash(external_id) → no hot tail │  │ • Replicated bitmaps for declared attributes    │
│ • STAGE M0 (default): VIRTUAL SHARD 0 inside│  │ • Reads wait until applied_lsn ≥ X, at most 2 s │
│   the state machine, owns vbuckets 0..65535;│  │   → then UNAVAILABLE (never hang)               │
│   no outbox, atomic hybrid commits          │  │ • Voters + optional learners (long scans)       │
│ • M0 → M1 = the standard split protocol,    │  │ • STANDALONE shards: same vbucket routing;      │
│   parent = virtual shard 0; size-triggered  │  │   own Raft log, tokens = raft_index             │
│   extraction goes straight to ≥2 shards     │  │                                                 │
│ • STAGE M≥1: Outbox streamer: only          │  │ COORDINATOR: merges M × min(top_k×3, 150)       │
│   LSN ≤ CommitIndex ────────────────────────┼──┼►candidates (ADC scores, f32 units); f32        │
│   + AdvanceLSN heartbeat every 50 ms        │  │ re-rank if top_k ≤ 50 or exact_rerank; flags    │
│ • BACKPRESSURE: if any shard of a store lags│  │ results_degraded on timeout                     │
│   > max_outbox_lag (5 s), hybrid writes to  │  │                                                 │
│   that store are throttled; BOUNDED reads   │  │                                                 │
│   keep working                              │  │                                                 │
│ VOTERS: quorum / HA only                    │  │                                                 │
│ LEARNERS (non-voting): CSR BFS, PAX OLAP,   │  │                                                 │
│   BOUNDED reads; local MVCC GC              │  │                                                 │
└─────────────────────────────────────────────┘  └─────────────────────────────────────────────────┘
  SPLIT PROTOCOL (virtual shard 0, hybrid and standalone alike; moves whole vbucket ranges):
   1. PD records split intent {parent, children, ranges}
   2. Snapshot parent at L0 → build child HNSW indexes off-line
   3. Catch up: archive [L0..sealed] + live log (DB group log, outbox, or parent's Raft log) → L1
   4. Fence: parent split_epoch++; outbox re-routes exactly at fence LSN F; parent rejects > F
   5. Children apply (L1..F]; PD publishes new map + split record with child_start_index per child
   6. Parent retired after its read leases drain (virtual shard 0: index dropped from the DB group)
  MERGE PROTOCOL: same six steps with two parents and one child (HNSW rebuilt for the union)
====================================================================================================
[ TIER 4: STORAGE ENGINE (PER NODE) ]
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ ENGINES                                                                                          │
│ • CoW B+Tree (16 KB pages) + Roaring secondary indexes + OCC validator                           │
│ • MVCC graph: skip-list (hot edges) + immutable CSR slabs; PAX column segments on learners only  │
│ • Vector lifecycle (STORE-WIDE, PD-driven): <4k exact f32 flat → ≥4k SQ8 → ≥100k PQ; background │
│   segment re-encode; segments tagged codebook_ver; shards score with ADC (asymmetric: f32 query  │
│   against code tables) per segment version, with 3× oversampling; drift monitor → retrain        │
│ • Slot MVCC header = 16 B per vector: about 0.5% of a 768-dim f32 vector, but 25–50% of a 32–64 B│
│   PQ code; budget it in the slab cap; heavy updates → more frequent tombstone compaction         │
│ • SIMD: goat-generated AVX2/NEON + pure-Go fallback; integer kernels bit-exact, f32 within ε     │
│ BUFFER MANAGER (its own component)                                                               │
│ • O_DIRECT reads into an off-heap slab pool (Clock-Pro, hard byte cap)                           │
│ • WAL: O_DIRECT + fdatasync | archive uploads with fadvise(DONTNEED)                             │
│ • Memory = GOMEMLIMIT (heap) + slab cap + kernel headroom; default 25/55/20, checked against the │
│   cgroup at start-up                                                                             │
│ ARCHIVE (S3-compatible, SeaweedFS by default; OPTIONAL in single-node)                           │
│ • Sealed log segments (wal-db{id}-lsn{l}) + snapshots + f32 extents + PD snapshots + audit log   │
│ • Envelope encryption KEK → DEK vN: rotation = new DEK; revocation = re-encrypt job              │
│ • Backup = snapshot + log | PITR = restore snapshot + replay to an LSN or time                   │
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
│   clock jumps vs leases, leader changes and crashes mid-split/merge (incl. M0 → M1), chained     │
│   splits, replica moves, PD loss and rebuild                                                     │
│ • Oracle: linearizable writes per group | SNAPSHOT reads across DB group and shards | split      │
│   fencing | ≤2 schema versions | GC never drops a visible version | token monotonicity |         │
│   split-chain closure | token expiry honoured | no write acked past a full disk                  │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
====================================================================================================
[ CROSS-CUTTING: OBSERVABILITY ]
  Metrics (OpenMetrics) per group: commit p50/p99, apply lag, outbox lag, archive lag, slab hit
  rate, schema version, split/merge progress | Recall canary: periodic exact-vs-ANN sample per store
  → measured recall@k | Audit log of DDL, DCL and logins → archive | OTel traces end to end
====================================================================================================
```

## Consistency matrix

| Store mode | SNAPSHOT | AT_LEAST(token) | BOUNDED(max_lag) |
|---|---|---|---|
| HYBRID | Yes: one cut at `db_lsn` X across the DB group and every shard | Yes: `db_lsn` | Yes: learners |
| STANDALONE, one shard touched | Yes, within that shard | Yes: `raft_index` | Yes |
| STANDALONE, several shards | No global cut: each shard reads its own latest state; response sets `no_global_cut` | Yes: per-shard token map | Yes |

## Decisions and trade-offs

| # | Decision | Chosen | Rejected alternative | Cost accepted |
|---|---|---|---|---|
| 1 | Consistency of hybrid reads | SNAPSHOT at X, using per-slot `[begin, end)` LSNs | "At least X" (monotonic reads only) | 16 B per slot, which is 25–50% on top of PQ codes in memory. Shard GC is tied to the oldest reader, bounded by the 30 s read deadline. |
| 2 | Hot last shard | `internal_id = vbucket ‖ seq`, routed by hash | Monotonic IDs with range splits | IDs are not globally ordered. |
| 3 | Shard routing for both store modes | One vbucket scheme for hybrid and standalone | Separate schemes per mode | At most 65,536 shards. |
| 4 | When vectors leave the DB group | M0 as virtual shard 0; extraction uses the standard split | A separate migration path | Vector visibility goes through the outbox after the fence, so write-to-visible latency rises. |
| 5 | Vector lifecycle | Store-wide, driven by the PD | Each shard on its own | Stage changes are coordinated across shards. |
| 6 | Scoring compressed vectors | ADC per segment's codebook version, ×3 oversampling, f32 re-rank | Decoding codes to f32, or symmetric tables (SDC) | Re-ranking needs f32 vectors, which may come from the archive. |
| 7 | Authorization | Gateway authenticates; binder authorizes | RBAC at the gateway as well | The gateway cannot reject early. |
| 8 | Query language | RPC API first; SQL/PGQ at M6 | A custom dialect | Less freedom in syntax. |
| 9 | Tenancy | One database = one tenant | `tenant_id` in every key | Many Raft groups, absorbed by batched heartbeats. |
| 10 | Memory | Own buffer manager with O_DIRECT | mmap and the page cache | A large component to build. |
| 11 | Raft library | `etcd-io/raft` | `hashicorp/raft`, or a custom one | Transport and storage glue must be written. |
| 12 | Archive dependency | Optional, S3-compatible | SeaweedFS required | A single node has no PITR without one. |
| 13 | Schema changes | F1 states plus a 10 s schema lease | Changes without leases | At least about 5 leases per change. |
| 14 | Token lifetime | A TTL; split records kept at least that long | Split records kept forever | Clients holding a token past its TTL must read again. |
| 15 | Ordering counter | `DB_LSN` = DB group's Raft index; separate split epoch | A separate LSN counter | Raft log compaction must keep index numbering stable (it does in etcd-io/raft). |
| 16 | STANDALONE consistency | No cross-shard SNAPSHOT | A global timestamp for standalone stores | Multi-shard standalone reads are not a consistent cut; the response says so. |
| 17 | Archive outage | Default `block` writes at 95% disk | Silently truncate | Writes stop during a long outage unless the operator picks `shrink_pitr`. |
| 18 | Lagging shards | Throttle hybrid writes past `max_outbox_lag` | Unbounded lag | Write throughput drops to what the slowest shard can index. |
| 19 | Cross-database work | Not supported | Cross-database transactions | Applications that need it must coordinate themselves. |

## Invariants

The spec proves these; the simulator checks them.

1. **Quorum-gated outbox.** No frame with LSN > `CommitIndex` ever leaves
   the DB group.
2. **Idempotent apply.** A shard applies `(split_epoch, db_lsn)` at most
   once; older split epochs are rejected.
3. **SNAPSHOT reads.** A HYBRID read at X sees exactly the versions where
   `begin ≤ X < end`, on every group it touches.
4. **Fencing.** After step 4 of a split or merge, every parent (virtual
   shard 0 included) applies nothing above F.
5. **Schema versions.** At most two schema versions are live at any moment.
6. **GC safety.** No replica collects a version that one of its active
   readers can still see.
7. **Truncation safety.** Local log truncation never passes
   `min(QuorumCommittedLSN, ArchivedLSN)`, unless `shrink_pitr` is set, and
   then the PITR gap is recorded.
8. **Token monotonicity.** A session token never moves backwards, including
   across splits and merges.
9. **Split-chain closure.** Every token `parent@k` with `k ≤ F` translates,
   through the whole chain, into child tokens whose state includes
   `parent@k`.
10. **One codebook version per segment score.** Every compressed score in a
    query comes from the codebook version tagged on its segment, and
    `codebook_vers[]` in the response lists exactly those versions.
11. **Membership safety.** A replica counts toward the quorum only after it
    has caught up as a learner; at most one membership change per group is
    in flight.
12. **PD recovery.** A PD rebuilt from its snapshot and the groups' reports
    never assigns a vbucket to two shards.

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
| Vector lifecycle | SQ8 at 4k vectors, PQ at 100k |
| p99 point read (leader, same region) | 5 ms |
| p99 write commit (3 voters, same region) | 10 ms |
| p99 filtered hybrid search (10M vectors, top_k 10) | 50 ms |
| Recall@10 floor (recall canary alert) | 0.95 |

## Milestones from the current code

| Milestone | Builds | Reuses from the repo today |
|---|---|---|
| **M0** Harden the single node | Directory lock, journal compaction, automatic checkpoints, TLS, `context` on store operations, format versions, disk watermarks | `graph`, `vector`, `catalog`, `server` |
| **M1** Runtime abstraction | `sim.Runtime`, the linter, a simulator covering single-node crashes and full disks | All packages (inject the runtime) |
| **M2** Durable ordered log | One log per database, archive with outage policy, backup and PITR, a resumable `Watch`, audit log | `vector/wal` framing, `changefeed` |
| **M3** Replication | `etcd-io/raft` DB groups, learners, membership changes, embedded PD with DR snapshots, lag metrics | `store.Apply` as the state machine |
| **M4** Storage engines | B+tree, buffer manager, MVCC, store-wide vector lifecycle with ADC, recall canary | `hnsw`, `diskann`, `olap` (CSR) |
| **M5** Vector shards | Vbuckets, virtual shard 0 and extraction, outbox with backpressure, split and merge with chained tokens, filter paths F1–F4 | `sssp` and `olap` stay on learners |
| **M6** Query language | SQL/PGQ on top of the RPC ops | `QueryService` |

## Open questions

- Validate every value in *Defaults and SLO assumptions* with benchmarks
  before M3; the split, merge and lifecycle thresholds depend on them.
- Maximum number of databases (Raft groups) per cluster and per node.
- Whether multi-region deployments are in scope; every latency above
  assumes one region.
