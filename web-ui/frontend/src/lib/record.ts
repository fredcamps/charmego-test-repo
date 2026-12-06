import type { MessageInitShape } from "@bufbuild/protobuf";
import { Engine, FieldType, type Record as Rec, type RecordSchema, type Schema } from "../gen/charmego/v1/charmego_pb";
import { parseVector } from "./vector";

export type RecordDraft = {
  id: string;
  vector: string;
  metadata: { key: string; value: string }[];
  directed: boolean;
  edges: { to: string; weight: string }[];
};

/** The form draft that edits an existing record. */
export function draftOf(r: Rec): RecordDraft {
  return {
    id: r.id,
    vector: r.vector.join(", "),
    metadata: Object.entries(r.metadata).map(([key, value]) => ({ key, value })),
    directed: r.directed,
    edges: r.edges.map((e) => ({ to: e.to, weight: String(e.weight) })),
  };
}

/** An empty choice on an optional enum or bool field means "not set": leave the key out. */
export function withoutUnsetChoices(d: RecordDraft, s: Schema | undefined): RecordDraft {
  const fields = s?.fields ?? {};
  const unset = (m: { key: string; value: string }) => {
    const f = fields[m.key.trim()];
    return m.value === "" && f !== undefined && !f.required && (f.type === FieldType.ENUM || f.type === FieldType.BOOL);
  };
  return { ...d, metadata: d.metadata.filter((m) => !unset(m)) };
}

const MAX_UINT64 = 18446744073709551615n;

export function isVectorEngine(engine: Engine): boolean {
  return engine === Engine.HNSW || engine === Engine.DISKANN;
}

/** Turns the record form into a Record for Insert/Upsert/Update; record is undefined when there are errors. */
export function buildRecord(
  d: RecordDraft,
  engine: Engine,
  dimension: number,
): { record?: MessageInitShape<typeof RecordSchema>; errors: string[] } {
  const errors: string[] = [];
  const vectorStore = isVectorEngine(engine);
  let id = d.id.trim();
  if (vectorStore) {
    if (!/^\d+$/.test(id) || BigInt(id) > MAX_UINT64) errors.push("ID must be a base-10 unsigned integer");
    else id = BigInt(id).toString();
  } else if (id === "") {
    errors.push("ID must not be empty");
  }

  let vector: number[] = [];
  if (vectorStore) {
    const p = parseVector(d.vector, dimension);
    if (p.error) errors.push(p.error);
    else vector = p.vector ?? [];
    if (d.edges.length > 0) errors.push("Vector stores have no edges");
  } else if (d.vector.trim() !== "") {
    errors.push("Graph stores have no vector");
  }

  const metadata: { [key: string]: string } = {};
  const seen = new Set<string>();
  for (const m of d.metadata) {
    const key = m.key.trim();
    if (key === "") errors.push("Metadata key must not be empty");
    else if (seen.has(key)) errors.push(`Duplicate metadata key: ${key}`);
    else {
      seen.add(key);
      metadata[key] = m.value;
    }
  }

  const edges: { to: string; weight: number }[] = [];
  if (!vectorStore) {
    for (const e of d.edges) {
      const w = e.weight.trim();
      const weight = w === "" ? NaN : Number(w);
      if (!Number.isFinite(weight)) errors.push(`Edge weight is not a number: "${e.weight}"`);
      const to = e.to.trim();
      if (to === "") errors.push("Edge target must not be empty");
      edges.push({ to, weight });
    }
  }

  if (errors.length > 0) return { errors };
  return { record: { id, vector, metadata, directed: vectorStore ? false : d.directed, edges }, errors };
}

const encoder = new TextEncoder();

function compareBytes(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** The order the server lists records in: numeric for vector engines, byte-wise for graph. */
export function compareIds(engine: Engine): (a: string, b: string) => number {
  if (!isVectorEngine(engine)) return compareBytes;
  return (a, b) => {
    try {
      const x = BigInt(a);
      const y = BigInt(b);
      return x < y ? -1 : x > y ? 1 : 0;
    } catch {
      return compareBytes(a, b);
    }
  };
}

/** Adds an empty metadata row for every required field the draft lacks (field-name order); existing rows and values stay. */
export function draftWithSchema(d: RecordDraft, s: Schema | undefined): RecordDraft {
  if (!s) return d;
  const have = new Set(d.metadata.map((m) => m.key.trim()));
  const added = Object.keys(s.fields)
    .sort()
    .filter((name) => s.fields[name].required && !have.has(name))
    .map((key) => ({ key, value: "" }));
  return added.length === 0 ? d : { ...d, metadata: [...d.metadata, ...added] };
}

/** The schema rules the client mirrors: required keys, enum values, unknown keys. The server judges types. */
export function schemaProblems(d: RecordDraft, s: Schema | undefined): string[] {
  if (!s) return [];
  const problems: string[] = [];
  const values = new Map<string, string>();
  for (const m of d.metadata) {
    const key = m.key.trim();
    if (key !== "" && !values.has(key)) values.set(key, m.value);
  }
  for (const name of Object.keys(s.fields).sort()) {
    const f = s.fields[name];
    const v = values.get(name);
    if (f.required && (v === undefined || v === "")) problems.push(`${name} is required`);
    else if (f.type === FieldType.ENUM && v !== undefined && v !== "" && !f.values.includes(v))
      problems.push(`${name} must be one of: ${f.values.join(", ")}`);
  }
  if (!s.allowUnknown) {
    for (const key of values.keys()) if (!(key in s.fields)) problems.push(`${key} is not in the schema`);
  }
  return problems;
}
