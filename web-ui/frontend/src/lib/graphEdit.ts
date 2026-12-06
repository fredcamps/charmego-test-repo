import { clone, create } from "@bufbuild/protobuf";
import { EdgeSchema, RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { buildGraph, edgesOf, type GraphEdge, type GraphNode } from "./graph";

/**
 * Graph canvas edits kept in memory until Save. Every action is pure: it returns a new Edits and
 * never modifies its inputs, the loaded records or the base records.
 */

export type PendingKind = "new" | "changed" | "deleted";

export type Edits = {
  pending: Map<string, { kind: PendingKind; record: Rec }>;
  /** For each touched loaded record, its state when first touched. New records have no entry. */
  base: Map<string, Rec>;
  serverMarks: Map<string, "changed on server" | "deleted on server">;
};

export const noEdits: Edits = { pending: new Map(), base: new Map(), serverMarks: new Map() };

/** The record as edited so far: pending (also when deleted) else loaded. */
function current(e: Edits, loaded: Map<string, Rec>, id: string): Rec | undefined {
  return e.pending.get(id)?.record ?? loaded.get(id);
}

/**
 * Applies change to a copy of record id (which must exist and not be pending deleted).
 * The copy starts from the record with the mirrors of other pending undirected edits applied, and
 * afterwards the mirrors of this record's undirected edits are applied to the other pending
 * records, so pending records are always what should be written (the server's Update replaces a
 * node's relations and their mirrors). No other record is added to pending; base is the loaded record.
 */
function touch(e: Edits, loaded: Map<string, Rec>, id: string, change: (r: Rec) => void): Edits {
  const p = e.pending.get(id);
  const from = p?.record ?? loaded.get(id);
  if (!from || p?.kind === "deleted") throw new Error(`Record ${id} not found`);
  const record = clone(RecordSchema, withMirrors(from, mirrorDiffs(e), true));
  change(record);
  return settle(e, loaded, id, { kind: p?.kind === "new" ? "new" : "changed", record });
}

/** Stores entry as id's pending entry (recording base once) and mirrors its edits onto the other pending records. */
function settle(e: Edits, loaded: Map<string, Rec>, id: string, entry: { kind: PendingKind; record: Rec }): Edits {
  const pending = new Map(e.pending);
  pending.set(id, entry);
  let base = e.base;
  const was = loaded.get(id);
  if (entry.kind !== "new" && was && !base.has(id)) {
    base = new Map(base);
    base.set(id, was);
  }
  const next = { ...e, pending, base };
  const diff = mirrorDiffs(next).get(id);
  if (diff) {
    const only = new Map([[id, diff]]);
    for (const [t, q] of next.pending) {
      if (t === id || q.kind === "deleted") continue;
      const r = withMirrors(q.record, only, true);
      if (r !== q.record) pending.set(t, { ...q, record: r });
    }
  }
  return next;
}

/**
 * For each pending undirected record, the targets whose edge differs from its base (or from no
 * edges, for a new record): the new weight, or undefined when the edge was removed.
 */
function mirrorDiffs(e: Edits): Map<string, Map<string, number | undefined>> {
  const out = new Map<string, Map<string, number | undefined>>();
  for (const [id, p] of e.pending) {
    if (p.record.directed) continue;
    const now = weightsByTarget(p.record);
    const before = e.base.get(id);
    const was = before ? weightsByTarget(before) : new Map<string, number>();
    const diff = new Map<string, number | undefined>();
    for (const t of new Set([...now.keys(), ...was.keys()])) {
      if (t !== id && now.get(t) !== was.get(t)) diff.set(t, now.get(t));
    }
    if (diff.size > 0) out.set(id, diff);
  }
  return out;
}

/**
 * r with its mirror entries matched to diffs (only when r is undirected): an entry back to a
 * source is removed when the source dropped the edge, else gets the source's weight; with add, a
 * missing entry is added. Returns r itself when nothing changes, else a copy.
 */
function withMirrors(r: Rec, diffs: Map<string, Map<string, number | undefined>>, add: boolean): Rec {
  if (r.directed) return r;
  let out = r;
  for (const [src, diff] of diffs) {
    if (src === r.id || !diff.has(r.id)) continue;
    const w = diff.get(r.id);
    const has = out.edges.some((x) => x.to === src);
    if (w === undefined) {
      if (!has) continue;
      if (out === r) out = clone(RecordSchema, r);
      out.edges = out.edges.filter((x) => x.to !== src);
    } else if (has) {
      if (out.edges.every((x) => x.to !== src || x.weight === w)) continue;
      if (out === r) out = clone(RecordSchema, r);
      for (const x of out.edges) if (x.to === src) x.weight = w;
    } else if (add) {
      if (out === r) out = clone(RecordSchema, r);
      out.edges.push(create(EdgeSchema, { to: src, weight: w }));
    }
  }
  return out;
}

export function addNode(
  e: Edits,
  loaded: Map<string, Rec>,
  id: string,
  directed: boolean,
  metadata: Record<string, string>,
): Edits {
  if (id === "") throw new Error("Key is empty");
  if (loaded.has(id) || e.pending.has(id)) throw new Error(`Key ${id} is already used`);
  const pending = new Map(e.pending);
  pending.set(id, { kind: "new", record: create(RecordSchema, { id, directed, metadata: { ...metadata } }) });
  return { ...e, pending };
}

export function setMetadata(e: Edits, loaded: Map<string, Rec>, id: string, metadata: Record<string, string>): Edits {
  return touch(e, loaded, id, (r) => {
    r.metadata = { ...metadata };
  });
}

export function addEdge(e: Edits, loaded: Map<string, Rec>, from: string, to: string, weight: number): Edits {
  // The server keeps one relation per target: an existing edge to `to` gets the new weight.
  return touch(e, loaded, from, (r) => {
    const existing = r.edges.filter((x) => x.to === to);
    if (existing.length > 0) for (const x of existing) x.weight = weight;
    else r.edges.push(create(EdgeSchema, { to, weight }));
  });
}

/** Splits an edgesOf ID into its listing candidates: [source, other end] for directed, [a, b] for undirected. */
function edgeEnds(edgeId: string): { undirected: boolean; a: string; b: string } {
  const [kind, a, b] = edgeId.split("\u0000");
  if ((kind !== "u" && kind !== "d") || a === undefined || b === undefined) throw new Error(`Bad edge ${edgeId}`);
  return { undirected: kind === "u", a, b };
}

const lists = (r: Rec | undefined, to: string) => r !== undefined && r.edges.some((x) => x.to === to);

/**
 * The ID of the record whose edges hold the edge. For undirected edges between two loaded
 * undirected nodes: the source as edgesOf names it if it lists the edge, else the other end.
 */
export function listingRecord(loaded: Map<string, Rec>, edits: Edits, edgeId: string): string {
  const { undirected, a, b } = edgeEnds(edgeId);
  if (!undirected) return a;
  const named = edgesOf(currentRecords(edits, loaded)).find((x) => x.id === edgeId);
  // edgesOf names as source a record that lists the edge.
  if (named) return named.source;
  return lists(current(edits, loaded, a), b) ? a : b;
}

/** The listing record and the end its edge entries point at. */
function listing(e: Edits, loaded: Map<string, Rec>, edgeId: string): { owner: string; other: string } {
  const { a, b } = edgeEnds(edgeId);
  const owner = listingRecord(loaded, e, edgeId);
  return { owner, other: owner === a ? b : a };
}

export function setEdgeWeight(e: Edits, loaded: Map<string, Rec>, edgeId: string, weight: number): Edits {
  const { owner, other } = listing(e, loaded, edgeId);
  return touch(e, loaded, owner, (r) => {
    for (const x of r.edges) if (x.to === other) x.weight = weight;
  });
}

export function retargetEdge(e: Edits, loaded: Map<string, Rec>, edgeId: string, to: string): Edits {
  const { owner, other } = listing(e, loaded, edgeId);
  // One relation per target: an existing edge to `to` is merged into the retargeted one, which keeps its weight.
  return touch(e, loaded, owner, (r) => {
    if (other === to) return;
    let placed = false;
    r.edges = r.edges.filter((x) => {
      if (x.to === to) return false;
      if (x.to !== other) return true;
      if (placed) return false;
      x.to = to;
      placed = true;
      return true;
    });
  });
}

export function removeEdge(e: Edits, loaded: Map<string, Rec>, edgeId: string): Edits {
  const { owner, other } = listing(e, loaded, edgeId);
  return touch(e, loaded, owner, (r) => {
    r.edges = r.edges.filter((x) => x.to !== other);
  });
}

/** Marks a loaded record deleted; a new record is simply dropped. Edges into it are left as they are. */
export function deleteNode(e: Edits, loaded: Map<string, Rec>, id: string): Edits {
  const p = e.pending.get(id);
  if (p?.kind === "new") return revert(e, id);
  const from = p?.record ?? loaded.get(id);
  if (!from) throw new Error(`Record ${id} not found`);
  return settle(e, loaded, id, { kind: "deleted", record: withMirrors(from, mirrorDiffs(e), true) });
}

/** Drops the pending entry (and base) of id only; other records that reference it are untouched. */
export function revert(e: Edits, id: string): Edits {
  if (!e.pending.has(id) && !e.base.has(id)) return e;
  const pending = new Map(e.pending);
  pending.delete(id);
  const base = new Map(e.base);
  base.delete(id);
  return { ...e, pending, base };
}

/**
 * Loaded records with pending applied (deleted ones included, for display), then new records.
 * The server mirrors undirected edges, so a loaded undirected record's entry back to a pending
 * undirected record that changed or removed that edge is matched to it (on a copy; it is not
 * added to pending). Pending records already hold their mirrors.
 */
export function currentRecords(e: Edits, loaded: Map<string, Rec>): Rec[] {
  const diffs = mirrorDiffs(e);
  const out: Rec[] = [];
  for (const [id, r] of loaded) out.push(e.pending.get(id)?.record ?? withMirrors(r, diffs, false));
  for (const [id, p] of e.pending) if (!loaded.has(id)) out.push(p.record);
  return out;
}

function weightsByTarget(r: Rec): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of r.edges) if (!m.has(x.to)) m.set(x.to, x.weight);
  return m;
}

/**
 * The graph with pending edits applied, and the status of each changed node and edge (keyed by
 * node ID or edge ID). Edges into or out of a pending-deleted node are deleted; edges listed by a
 * pending record are new when absent before the edits, changed when their weight differs.
 */
export function editView(
  e: Edits,
  loaded: Map<string, Rec>,
): { nodes: GraphNode[]; edges: GraphEdge[]; status: Map<string, PendingKind> } {
  const { nodes, edges } = buildGraph(currentRecords(e, loaded));
  const status = new Map<string, PendingKind>();
  for (const [id, p] of e.pending) status.set(id, p.kind);
  const before = new Map(
    edgesOf([...loaded.values()].map((r) => e.base.get(r.id) ?? r)).map((x) => [x.id, x]),
  );
  const isDeleted = (id: string) => e.pending.get(id)?.kind === "deleted";
  for (const x of edges) {
    if (isDeleted(x.source) || isDeleted(x.target)) {
      status.set(x.id, "deleted");
      continue;
    }
    if (!e.pending.has(x.source) && (x.directed || !e.pending.has(x.target))) continue;
    const old = before.get(x.id);
    if (!old) status.set(x.id, "new");
    else if (old.weight !== x.weight) status.set(x.id, "changed");
  }
  return { nodes, edges, status };
}

export function pendingCount(e: Edits): number {
  return e.pending.size;
}
