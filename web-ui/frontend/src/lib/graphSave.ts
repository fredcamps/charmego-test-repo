import { clone } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { DataService, OperationSchema, QueryService, RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { ApiError, rpc } from "../api/rpc";
import type { Edits } from "./graphEdit";

export type StoreRef = { database: string; store: string };

/** The server's limit for one Batch. */
export const BATCH_LIMIT = 1000;

const GET_CONCURRENCY = 8;

/** A save that was refused or failed; the message is ready to show. */
export class SaveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SaveError";
  }
}

type Init = MessageInitShape<typeof OperationSchema>;

/**
 * The batch for the pending edits and, per operation, the ID of the record it belongs to.
 * Order: checks (loaded records first, then new ones), inserts of new records without edges,
 * updates giving new records their edges, updates of changed records, deletes.
 */
export function buildBatch(e: Edits): { operations: Init[]; owners: string[] } {
  const operations: Init[] = [];
  const owners: string[] = [];
  const push = (owner: string, op: Init) => {
    owners.push(owner);
    operations.push(op);
  };
  const entries = [...e.pending];
  for (const [id, p] of entries) {
    if (p.kind === "new") continue;
    const base = e.base.get(id);
    push(id, {
      op: { case: "check", value: { id, exists: true, matchMetadata: true, metadata: { ...base?.metadata } } },
    });
  }
  const added = entries.filter(([, p]) => p.kind === "new");
  for (const [id] of added) push(id, { op: { case: "check", value: { id, exists: false } } });
  for (const [id, p] of added) {
    const bare = clone(RecordSchema, p.record);
    bare.edges = [];
    push(id, { op: { case: "insert", value: bare } });
  }
  for (const [id, p] of added) if (p.record.edges.length > 0) push(id, { op: { case: "update", value: p.record } });
  for (const [id, p] of entries) if (p.kind === "changed") push(id, { op: { case: "update", value: p.record } });
  for (const [id, p] of entries) if (p.kind === "deleted") push(id, { op: { case: "delete", value: id } });
  return { operations, owners };
}

function sameEdges(a: Rec, b: Rec): boolean {
  if (a.edges.length !== b.edges.length) return false;
  const key = (r: Rec) => r.edges.map((x) => `${x.to}\u0000${x.weight}`).sort();
  const ka = key(a);
  const kb = key(b);
  return ka.every((k, i) => k === kb[i]);
}

function sameMetadata(a: Rec, b: Rec): boolean {
  const ka = Object.keys(a.metadata);
  return ka.length === Object.keys(b.metadata).length && ka.every((k) => k in b.metadata && a.metadata[k] === b.metadata[k]);
}

/** IDs of changed or deleted records whose current server record differs from base, or is missing. */
export function conflicts(e: Edits, current: Map<string, Rec | null>): string[] {
  const out: string[] = [];
  for (const [id, p] of e.pending) {
    if (p.kind === "new") continue;
    const base = e.base.get(id);
    const now = current.get(id);
    if (!now || !base || now.directed !== base.directed || !sameMetadata(now, base) || !sameEdges(now, base)) out.push(id);
  }
  return out;
}

/** The current server record of id, or null when it does not exist. */
async function fetchRecord(ref: StoreRef, id: string, signal?: AbortSignal): Promise<Rec | null> {
  try {
    return (await rpc(QueryService.method.get, { store: ref, id }, { signal })).record ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.code === "NOT_FOUND") return null;
    throw err;
  }
}

/** Fetches the server records of ids (null: not found), at most GET_CONCURRENCY at a time. */
export async function fetchRecords(ref: StoreRef, ids: string[], signal?: AbortSignal): Promise<Map<string, Rec | null>> {
  const out = new Map<string, Rec | null>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      out.set(id, await fetchRecord(ref, id, signal));
    }
  };
  await Promise.all(Array.from({ length: Math.min(GET_CONCURRENCY, ids.length) }, worker));
  return out;
}

/**
 * Saves all pending edits in one atomic Batch, after checking that no changed or deleted record
 * changed on the server since it was loaded. Throws SaveError with a message ready to show.
 */
export async function saveEdits(
  ref: StoreRef,
  e: Edits,
  signal?: AbortSignal,
): Promise<{ saved: string[]; deleted: string[] }> {
  const { operations, owners } = buildBatch(e);
  if (operations.length > BATCH_LIMIT) {
    throw new SaveError(
      `Too many changes for one save (${operations.length} operations, limit ${BATCH_LIMIT}). Save in smaller steps.`,
    );
  }
  const touched = [...e.pending].filter(([, p]) => p.kind !== "new").map(([id]) => id);
  const bad = conflicts(e, await fetchRecords(ref, touched, signal));
  if (bad.length > 0) throw new SaveError(`${bad[0]} changed since you loaded it; reload it or discard your change.`);
  try {
    await rpc(DataService.method.batch, { store: ref, operations }, { signal });
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.code === "ABORTED") throw new SaveError(`ABORTED: ${err.message}; reload it or discard your change.`);
    const index = /operation (\d+)/.exec(err.message)?.[1];
    const owner = index === undefined ? undefined : owners[Number(index)];
    throw new SaveError(owner === undefined ? `${err.code}: ${err.message}` : `${owner}: ${err.code}: ${err.message}`);
  }
  const idsWhere = (deleted: boolean) =>
    [...e.pending].filter(([, p]) => (p.kind === "deleted") === deleted).map(([id]) => id);
  return { saved: idsWhere(false), deleted: idsWhere(true) };
}
