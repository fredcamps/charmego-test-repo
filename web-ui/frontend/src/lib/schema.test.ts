import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { FieldType, SchemaSchema } from "../gen/charmego/v1/charmego_pb";
import { buildSchema, describeSchema, draftFromSchema, emptyDraft, schemaEditable, type SchemaDraft } from "./schema";

const draft = (p: Partial<SchemaDraft>): SchemaDraft => ({ ...emptyDraft, ...p });
const field = (name: string, type = FieldType.STRING, required = false, values = "") => ({ name, type, required, values });

test("an empty draft builds no schema", () => {
  expect(buildSchema(emptyDraft)).toEqual({ schema: undefined, errors: [] });
});

test("empty field name", () => {
  expect(buildSchema(draft({ fields: [field("  ")] })).errors).toEqual(["Field name must not be empty"]);
});

test("duplicate field names", () => {
  const r = buildSchema(draft({ fields: [field("a"), field("a", FieldType.INT)] }));
  expect(r.errors).toEqual(["Duplicate field name: a"]);
  expect(r.schema).toBeUndefined();
});

test("enum needs values and rejects duplicates", () => {
  expect(buildSchema(draft({ fields: [field("s", FieldType.ENUM, false, " , ")] })).errors).toEqual(["Enum field s needs values"]);
  expect(buildSchema(draft({ fields: [field("s", FieldType.ENUM, false, "a, b, a")] })).errors).toEqual([
    "Enum field s has duplicate values",
  ]);
});

test("non-numeric weights", () => {
  expect(buildSchema(draft({ minWeight: "x", maxWeight: "1e" })).errors).toEqual([
    "Minimum weight must be a number",
    "Maximum weight must be a number",
  ]);
});

test("min above max", () => {
  expect(buildSchema(draft({ minWeight: "5", maxWeight: "2" })).errors).toEqual(["Minimum weight must not exceed maximum weight"]);
});

test("a full draft builds the schema", () => {
  const r = buildSchema(
    draft({
      fields: [field(" price ", FieldType.FLOAT, true), field("status", FieldType.ENUM, false, "open, closed")],
      allowUnknown: true,
      minWeight: "0",
      maxWeight: "10",
      directed: "directed",
    }),
  );
  expect(r.errors).toEqual([]);
  expect(r.schema).toEqual({
    fields: {
      price: { type: FieldType.FLOAT, required: true, values: [] },
      status: { type: FieldType.ENUM, required: false, values: ["open", "closed"] },
    },
    allowUnknown: true,
    edges: { minWeight: 0, maxWeight: 10, directed: true },
  });
});

test("undirected maps to false, any leaves directed unset", () => {
  expect(buildSchema(draft({ directed: "undirected" })).schema?.edges).toEqual({ minWeight: undefined, maxWeight: undefined, directed: false });
  expect(buildSchema(draft({ allowUnknown: true })).schema?.edges).toBeUndefined();
});

test("describeSchema", () => {
  expect(describeSchema(undefined)).toEqual([]);
  const s = create(SchemaSchema, {
    fields: {
      status: { type: FieldType.ENUM, values: ["open", "closed"] },
      price: { type: FieldType.FLOAT, required: true },
    },
    allowUnknown: true,
    edges: { minWeight: 0, maxWeight: 10, directed: true },
  });
  expect(describeSchema(s)).toEqual([
    "price: float, required",
    "status: enum (open, closed)",
    "edges: weight 0–10, directed",
    "unknown keys allowed",
  ]);
});

test("draftFromSchema round-trips through buildSchema", () => {
  const s = create(SchemaSchema, {
    fields: {
      status: { type: FieldType.ENUM, values: ["open now", "closed"] },
      name: { type: FieldType.STRING, required: true },
    },
    edges: { minWeight: 0, maxWeight: 10, directed: true },
  });
  const d = draftFromSchema(s);
  expect(d.fields.map((f) => f.name)).toEqual(["name", "status"]);
  expect(d.minWeight).toBe("0");
  expect(d.maxWeight).toBe("10");
  expect(d.directed).toBe("directed");
  const r = buildSchema(d);
  expect(r.errors).toEqual([]);
  expect(r.schema).toEqual({
    fields: {
      name: { type: FieldType.STRING, required: true, values: [] },
      status: { type: FieldType.ENUM, required: false, values: ["open now", "closed"] },
    },
    allowUnknown: false,
    edges: { minWeight: 0, maxWeight: 10, directed: true },
  });
});

test("schemaEditable is false when the editor would not rebuild the schema exactly", () => {
  const mk = (values: string[]) => create(SchemaSchema, { fields: { s: { type: FieldType.ENUM, values } } });
  expect(schemaEditable(mk(["a,b"]))).toBe(false);
  expect(schemaEditable(mk([""]))).toBe(false);
  expect(schemaEditable(mk([" open"]))).toBe(false);
  expect(schemaEditable(mk(["open "]))).toBe(false);
  expect(schemaEditable(create(SchemaSchema, { fields: { " name": { type: FieldType.STRING } } }))).toBe(false);
  expect(schemaEditable(create(SchemaSchema, { fields: { "name ": { type: FieldType.STRING, required: true } } }))).toBe(false);
  // An edge rule with nothing set is dropped by the editor.
  expect(schemaEditable(create(SchemaSchema, { fields: { name: { type: FieldType.STRING } }, edges: {} }))).toBe(false);
});

test("schemaEditable is true for schemas the editor keeps exactly", () => {
  expect(schemaEditable(undefined)).toBe(true);
  const s = create(SchemaSchema, {
    fields: {
      status: { type: FieldType.ENUM, values: ["open now", "closed"] },
      name: { type: FieldType.STRING, required: true },
      "first name": { type: FieldType.STRING },
    },
    allowUnknown: true,
    edges: { minWeight: -1.5, maxWeight: 10, directed: false },
  });
  expect(schemaEditable(s)).toBe(true);
  expect(schemaEditable(create(SchemaSchema, { fields: { n: { type: FieldType.INT } }, edges: { directed: true } }))).toBe(true);
  expect(schemaEditable(create(SchemaSchema, { allowUnknown: true }))).toBe(true);
});

test("draftFromSchema of undefined is the empty draft", () => {
  expect(draftFromSchema(undefined)).toEqual(emptyDraft);
});
