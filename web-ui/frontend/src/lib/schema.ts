import { create, equals, type MessageInitShape } from "@bufbuild/protobuf";
import { FieldType, type Schema, SchemaSchema } from "../gen/charmego/v1/charmego_pb";

export type FieldDraft = { name: string; type: FieldType; required: boolean; values: string };

export type SchemaDraft = {
  fields: FieldDraft[];
  allowUnknown: boolean;
  minWeight: string;
  maxWeight: string;
  directed: "any" | "directed" | "undirected";
};

export const emptyDraft: SchemaDraft = { fields: [], allowUnknown: false, minWeight: "", maxWeight: "", directed: "any" };

function enumValues(text: string): string[] {
  return text
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

function parseWeight(label: string, text: string, errors: string[]): number | undefined {
  const t = text.trim();
  if (t === "") return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) {
    errors.push(`${label} must be a number`);
    return undefined;
  }
  return n;
}

/** Turns the editor's draft into a Schema for CreateStore. The schema is undefined when the draft is empty. */
export function buildSchema(d: SchemaDraft): { schema?: MessageInitShape<typeof SchemaSchema>; errors: string[] } {
  const errors: string[] = [];
  const fields: Record<string, { type: FieldType; required: boolean; values: string[] }> = {};
  const seen = new Set<string>();
  for (const f of d.fields) {
    const name = f.name.trim();
    if (name === "") {
      errors.push("Field name must not be empty");
      continue;
    }
    if (seen.has(name)) {
      errors.push(`Duplicate field name: ${name}`);
      continue;
    }
    seen.add(name);
    let values: string[] = [];
    if (f.type === FieldType.ENUM) {
      values = enumValues(f.values);
      if (values.length === 0) errors.push(`Enum field ${name} needs values`);
      else if (new Set(values).size !== values.length) errors.push(`Enum field ${name} has duplicate values`);
    }
    fields[name] = { type: f.type, required: f.required, values };
  }

  const min = parseWeight("Minimum weight", d.minWeight, errors);
  const max = parseWeight("Maximum weight", d.maxWeight, errors);
  if (min !== undefined && max !== undefined && min > max) errors.push("Minimum weight must not exceed maximum weight");
  const directed = d.directed === "any" ? undefined : d.directed === "directed";
  const hasEdges = min !== undefined || max !== undefined || directed !== undefined;

  if (d.fields.length === 0 && !d.allowUnknown && !hasEdges && errors.length === 0) return { errors };
  if (errors.length > 0) return { errors };
  const schema: MessageInitShape<typeof SchemaSchema> = { fields, allowUnknown: d.allowUnknown };
  if (hasEdges) schema.edges = { minWeight: min, maxWeight: max, directed };
  return { schema, errors };
}

/** One readable line per schema rule. */
export function describeSchema(s: Schema | undefined): string[] {
  if (!s) return [];
  const lines: string[] = [];
  for (const name of Object.keys(s.fields).sort()) {
    const f = s.fields[name];
    let line = `${name}: ${FieldType[f.type]?.toLowerCase() ?? "unknown"}`;
    if (f.type === FieldType.ENUM) line += ` (${f.values.join(", ")})`;
    if (f.required) line += ", required";
    lines.push(line);
  }
  if (s.edges) {
    const parts: string[] = [];
    const { minWeight: lo, maxWeight: hi, directed } = s.edges;
    if (lo !== undefined && hi !== undefined) parts.push(`weight ${lo}–${hi}`);
    else if (lo !== undefined) parts.push(`weight ≥ ${lo}`);
    else if (hi !== undefined) parts.push(`weight ≤ ${hi}`);
    if (directed !== undefined) parts.push(directed ? "directed" : "undirected");
    if (parts.length > 0) lines.push(`edges: ${parts.join(", ")}`);
  }
  if (s.allowUnknown) lines.push("unknown keys allowed");
  return lines;
}

/**
 * True when the editor keeps s exactly: buildSchema(draftFromSchema(s)) builds
 * s again. Names or enum values with surrounding spaces, commas or empty
 * values, and rules the editor drops (such as an empty edge rule), fail this.
 * No schema is editable.
 */
export function schemaEditable(s: Schema | undefined): boolean {
  if (!s) return true;
  const r = buildSchema(draftFromSchema(s));
  if (r.errors.length > 0 || r.schema === undefined) return false;
  return equals(SchemaSchema, create(SchemaSchema, r.schema), s);
}

/** The inverse of buildSchema: the editor's draft for an existing schema (empty draft when there is none). */
export function draftFromSchema(s: Schema | undefined): SchemaDraft {
  if (!s) return { ...emptyDraft, fields: [] };
  const directed = s.edges?.directed;
  return {
    fields: Object.keys(s.fields)
      .sort()
      .map((name) => {
        const f = s.fields[name];
        return { name, type: f.type, required: f.required, values: f.type === FieldType.ENUM ? f.values.join(", ") : "" };
      }),
    allowUnknown: s.allowUnknown,
    minWeight: s.edges?.minWeight !== undefined ? String(s.edges.minWeight) : "",
    maxWeight: s.edges?.maxWeight !== undefined ? String(s.edges.maxWeight) : "",
    directed: directed === undefined ? "any" : directed ? "directed" : "undirected",
  };
}
