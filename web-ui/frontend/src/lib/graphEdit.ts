import { clone, create } from "@bufbuild/protobuf";
import { EdgeSchema, RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { buildGraph, edgesOf, type GraphEdge, type GraphNode } from "./graph";

/**
 * Graph canvas edits kept in memory until Save. Every action is pure: it returns a new Edits and
 * never modifies its inputs, the loaded records or the base records.
 */

export type PendingKind = "new" | "changed" | "deleted";

export type ServerMark = "changed on server" | "deleted on server";

export type Edits = {
  pending: Map<string, { kind: PendingKind; record: Rec }>;
  /** For each touched loaded record, its state when first touched. New records have no entry. */
  base: Map<string, Rec>;
  /** Pending records the server changed or deleted since they were touched. */
  serverMarks: Map<string, ServerMark>;
};

export const noEdits: Edits = { pending: new Map(), base: new Map(), serverMarks: new Map() };

/** The record as edited so far: pending (also when deleted) else loaded. */
function current(e: Edits, loaded: Map<string, Rec>, id: string): Rec | undefined {
  return e.pending.get(id)?.record ?? loaded.get(id);
}

/**
 * Applies change to a copy of record id (which must exist and not be pending deleted).
 * Undirected relations are mirrored, and the server's Update replaces a node's relations and
 * their mirrors, so pending undirected records must agree on every edge between them. The copy
 * first takes, for each other pending undirected record, that record's entry for id; afterwards
 * each other pending undirected record takes the new record's entry for it. A loaded record also
 * loses the mirrors the server drops when a pending record switches to directed. No other record
 * is added to pending; base is the loaded record, recorded once.
 */
function touch(e: Edits, loaded: Map<string, Rec>, id: string, change: (r: Rec) => void): Edits {
  const p = e.pending.get(id);
  const from = p?.record ?? loaded.get(id);
  if (!from || p?.kind === "deleted") throw new Error(`Record ${id} not found`);
  const record = clone(RecordSchema, mirrorsFromPending(e, p ? from : withoutSwitchedMirrors(e, loaded, from), true));
  change(record);
  const pending = new Map(e.pending);
  pending.set(id, { kind: p?.kind === "new" ? "new" : "changed", record });
  if (!record.directed) {
    for (const [t, q] of e.pending) {
      if (t === id || !mirrors(q)) continue;
      const r = withEntry(q.record, id, entryFor(record, t), true);
      if (r !== q.record) pending.set(t, { ...q, record: r });
    }
  }
  return { ...e, pending, base: withBase(e.base, loaded, id, p?.kind) };
}

/** base with the loaded record of id added the first time a loaded record is touched. */
function withBase(base: Map<string, Rec>, loaded: Map<string, Rec>, id: string, kind: PendingKind | undefined): Map<string, Rec> {
  const was = loaded.get(id);
  if (kind === "new" || !was || base.has(id)) return base;
  return new Map(base).set(id, was);
}

/** A pending record whose undirected edges the other ends mirror: undirected and not deleted. */
const mirrors = (q: { kind: PendingKind; record: Rec }) => !q.record.directed && q.kind !== "deleted";

/** Whether r has an edge to `to`. */
const lists = (r: Rec | undefined, to: string) => r !== undefined && r.edges.some((x) => x.to === to);

/** r's weight for its (first) edge to target, or undefined when it has none. */
function entryFor(r: Rec, target: string): number | undefined {
  return r.edges.find((x) => x.to === target)?.weight;
}

/**
 * r with its edge to target set to weight (undefined: removed). An absent edge is added only with
 * add. Returns r itself when nothing changes, else a copy.
 */
function withEntry(r: Rec, target: string, weight: number | undefined, add: boolean): Rec {
  const has = r.edges.some((x) => x.to === target);
  if (weight === undefined) {
    if (!has) return r;
    const out = clone(RecordSchema, r);
    out.edges = out.edges.filter((x) => x.to !== target);
    return out;
  }
  if (has) {
    if (r.edges.every((x) => x.to !== target || x.weight === weight)) return r;
    const out = clone(RecordSchema, r);
    for (const x of out.edges) if (x.to === target) x.weight = weight;
    return out;
  }
  if (!add) return r;
  const out = clone(RecordSchema, r);
  out.edges.push(create(EdgeSchema, { to: target, weight }));
  return out;
}

/** r (when undirected) with each other pending undirected record's entry for r mirrored onto it. */
function mirrorsFromPending(e: Edits, r: Rec, add: boolean): Rec {
  if (r.directed) return r;
  let out = r;
  for (const [src, q] of e.pending) {
    if (src !== r.id && mirrors(q)) out = withEntry(out, src, entryFor(q.record, r.id), add);
  }
  return out;
}

/**
 * r (a loaded record, when undirected) without its entries for pending records the server will
 * switch from undirected to directed: their Update drops the mirrors of their relations. Only
 * entries the switched record's loaded version mirrors are dropped; r's own edges stay.
 */
function withoutSwitchedMirrors(e: Edits, loaded: Map<string, Rec>, r: Rec): Rec {
  if (r.directed) return r;
  let out = r;
  for (const [src, q] of e.pending) {
    const was = loaded.get(src);
    if (src === r.id || q.kind === "deleted" || !q.record.directed || !was || was.directed || !lists(was, r.id)) continue;
    out = withEntry(out, src, undefined, false);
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

/**
 * Sets the directed flag of record id and keeps its edges. The mirrors follow: becoming directed,
 * every other pending undirected record drops its entry for id (loaded ends drop it in the view
 * only). Becoming undirected, id first lists back every undirected record that lists it, then
 * every other pending undirected target gains id with the same weight (loaded ends match in the
 * view only). The same direction returns e.
 */
export function setDirected(e: Edits, loaded: Map<string, Rec>, id: string, directed: boolean): Edits {
  const was = current(e, loaded, id);
  if (!was || e.pending.get(id)?.kind === "deleted") throw new Error(`Record ${id} not found`);
  if (was.directed === directed) return e;
  if (!directed) {
    // The server keeps an undirected record's edge to id, and would mirror it only one way.
    const listers = currentRecords(e, loaded).filter(
      (r) => r.id !== id && !r.directed && e.pending.get(r.id)?.kind !== "deleted" && lists(r, id),
    );
    return touch(e, loaded, id, (r) => {
      r.directed = false;
      for (const l of listers) if (!lists(r, l.id)) r.edges.push(create(EdgeSchema, { to: l.id, weight: entryFor(l, id)! }));
    });
  }
  const out = touch(e, loaded, id, (r) => {
    r.directed = true;
  });
  const pending = new Map(out.pending);
  for (const [t, q] of out.pending) {
    if (t === id || !mirrors(q)) continue;
    const r = withEntry(q.record, id, undefined, false);
    if (r !== q.record) pending.set(t, { ...q, record: r });
  }
  return { ...out, pending };
}

/** The schema's weight problems of r's edges, worded as the server words them. */
export function weightProblems(r: Rec, rule: { minWeight?: number; maxWeight?: number } | undefined): string[] {
  if (!rule) return [];
  return r.edges
    .filter((x) => (rule.minWeight !== undefined && x.weight < rule.minWeight) || (rule.maxWeight !== undefined && x.weight > rule.maxWeight))
    .map((x) => `edge to "${x.to}": weight ${x.weight} is outside the schema range`);
}

/** Splits an edgesOf ID into its listing candidates: [source, other end] for directed, [a, b] for undirected. */
function edgeEnds(edgeId: string): { undirected: boolean; a: string; b: string } {
  const [kind, a, b] = edgeId.split("\u0000");
  if ((kind !== "u" && kind !== "d") || a === undefined || b === undefined) throw new Error(`Bad edge ${edgeId}`);
  return { undirected: kind === "u", a, b };
}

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

/** Marks a loaded record deleted; a new record is dropped with every pending edge to it. */
export function deleteNode(e: Edits, loaded: Map<string, Rec>, id: string): Edits {
  const p = e.pending.get(id);
  if (p?.kind === "new") return revert(e, id);
  const from = p?.record ?? loaded.get(id);
  if (!from) throw new Error(`Record ${id} not found`);
  const pending = new Map(e.pending);
  pending.set(id, { kind: "deleted", record: from });
  return { ...e, pending, base: withBase(e.base, loaded, id, p?.kind) };
}

/**
 * Drops the pending entry, base and server mark of id. Reverting a new record also strips every
 * edge to it from the other pending records (it never reaches the server, so they would dangle);
 * otherwise other records that reference id are untouched.
 */
export function revert(e: Edits, id: string): Edits {
  if (!e.pending.has(id) && !e.base.has(id) && !e.serverMarks.has(id)) return e;
  const pending = new Map(e.pending);
  const wasNew = pending.get(id)?.kind === "new";
  pending.delete(id);
  if (wasNew) {
    for (const [t, q] of pending) {
      const r = withEntry(q.record, id, undefined, false);
      if (r !== q.record) pending.set(t, { ...q, record: r });
    }
  }
  const base = new Map(e.base);
  base.delete(id);
  const serverMarks = new Map(e.serverMarks);
  serverMarks.delete(id);
  return { pending, base, serverMarks };
}

/** Sets (or, with null, clears) the server marks of pending records; other IDs are ignored. Returns e when nothing changes. */
export function markOnServer(e: Edits, marks: Iterable<[string, ServerMark | null]>): Edits {
  let serverMarks: Map<string, ServerMark> | null = null;
  for (const [id, mark] of marks) {
    const now = (serverMarks ?? e.serverMarks).get(id);
    if (!e.pending.has(id) || now === (mark ?? undefined)) continue;
    serverMarks ??= new Map(e.serverMarks);
    if (mark === null) serverMarks.delete(id);
    else serverMarks.set(id, mark);
  }
  return serverMarks === null ? e : { ...e, serverMarks };
}

/**
 * Loaded records with pending applied (deleted ones included, for display), then new records.
 * The server mirrors undirected edges, so a loaded undirected record's existing entry for a
 * pending undirected (not deleted) record is matched to that record's entry back: same weight, or
 * removed (on a copy; it is not added to pending); its mirror of a pending record switched to
 * directed is dropped. Pending records already agree with each other.
 */
export function currentRecords(e: Edits, loaded: Map<string, Rec>): Rec[] {
  const out: Rec[] = [];
  for (const [id, r] of loaded) out.push(e.pending.get(id)?.record ?? mirrorsFromPending(e, withoutSwitchedMirrors(e, loaded, r), false));
  for (const [id, p] of e.pending) if (!loaded.has(id)) out.push(p.record);
  return out;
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

/** The ID edgesOf gives the edge that `from` lists to `to`. */
export function edgeIdFor(records: Rec[], from: string, to: string): string {
  const id = edgesOf(records).find(
    (x) => (x.source === from && x.target === to) || (!x.directed && x.source === to && x.target === from),
  )?.id;
  return id ?? `d\u0000${from}\u0000${to}`;
}

/** Rewires an edge to `to`; returns the edits and the rewired edge's new ID. Throws when the edge is gone. */
export function rewire(e: Edits, loaded: Map<string, Rec>, edgeId: string, to: string): { edits: Edits; edgeId: string } {
  const owner = listingRecord(loaded, e, edgeId);
  if (!edgesOf(currentRecords(e, loaded)).some((x) => x.id === edgeId)) {
    const [, a, b] = edgeId.split("\u0000");
    throw new Error(`Edge ${a} → ${b} not found`);
  }
  const edits = retargetEdge(e, loaded, edgeId, to);
  return { edits, edgeId: edgeIdFor(currentRecords(edits, loaded), owner, to) };
}
