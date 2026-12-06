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

/** Applies change to a copy of record id (which must exist and not be pending deleted). */
function touch(e: Edits, loaded: Map<string, Rec>, id: string, change: (r: Rec) => void): Edits {
  const p = e.pending.get(id);
  const from = p?.record ?? loaded.get(id);
  if (!from || p?.kind === "deleted") throw new Error(`Record ${id} not found`);
  const record = clone(RecordSchema, from);
  change(record);
  const pending = new Map(e.pending);
  pending.set(id, { kind: p?.kind === "new" ? "new" : "changed", record });
  let base = e.base;
  if (p?.kind !== "new" && !base.has(id)) {
    base = new Map(base);
    base.set(id, from);
  }
  return { ...e, pending, base };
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
  return touch(e, loaded, from, (r) => {
    r.edges.push(create(EdgeSchema, { to, weight }));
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

/**
 * Drops the mirror entry of an undirected edge from its other end, when that end lists it.
 * The server mirrors undirected edges, so a loaded pair usually lists each other; without this
 * the removed edge would still show (from the other end) until Save.
 */
function dropMirror(e: Edits, loaded: Map<string, Rec>, edgeId: string, owner: string, other: string): Edits {
  if (!edgeEnds(edgeId).undirected) return e;
  const o = current(e, loaded, other);
  if (!lists(o, owner) || e.pending.get(other)?.kind === "deleted") return e;
  return touch(e, loaded, other, (r) => {
    r.edges = r.edges.filter((x) => x.to !== owner);
  });
}

export function retargetEdge(e: Edits, loaded: Map<string, Rec>, edgeId: string, to: string): Edits {
  const { owner, other } = listing(e, loaded, edgeId);
  const next = touch(e, loaded, owner, (r) => {
    for (const x of r.edges) if (x.to === other) x.to = to;
  });
  return dropMirror(next, loaded, edgeId, owner, other);
}

export function removeEdge(e: Edits, loaded: Map<string, Rec>, edgeId: string): Edits {
  const { owner, other } = listing(e, loaded, edgeId);
  const next = touch(e, loaded, owner, (r) => {
    r.edges = r.edges.filter((x) => x.to !== other);
  });
  return dropMirror(next, loaded, edgeId, owner, other);
}

/** Marks a loaded record deleted; a new record is simply dropped. Edges into it are left as they are. */
export function deleteNode(e: Edits, loaded: Map<string, Rec>, id: string): Edits {
  const p = e.pending.get(id);
  if (p?.kind === "new") return revert(e, id);
  const from = p?.record ?? loaded.get(id);
  if (!from) throw new Error(`Record ${id} not found`);
  const pending = new Map(e.pending);
  pending.set(id, { kind: "deleted", record: from });
  let base = e.base;
  if (!base.has(id)) {
    base = new Map(base);
    base.set(id, from);
  }
  return { ...e, pending, base };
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

/** Loaded records with pending applied (deleted ones included, for display), then new records. */
export function currentRecords(e: Edits, loaded: Map<string, Rec>): Rec[] {
  const out: Rec[] = [];
  for (const [id, r] of loaded) out.push(e.pending.get(id)?.record ?? r);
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
    if (!e.pending.has(x.source)) continue;
    const old = before.get(x.id);
    if (!old) status.set(x.id, "new");
    else if (old.weight !== x.weight) status.set(x.id, "changed");
  }
  return { nodes, edges, status };
}

export function pendingCount(e: Edits): number {
  return e.pending.size;
}
