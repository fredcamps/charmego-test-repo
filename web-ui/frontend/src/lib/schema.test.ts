import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { FieldType, SchemaSchema } from "../gen/charmego/v1/charmego_pb";
import { buildSchema, describeSchema, draftFromSchema, emptyDraft, hasUneditableEnumValue, type SchemaDraft } from "./schema";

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

test("hasUneditableEnumValue detects values the editor cannot keep exactly", () => {
  const mk = (values: string[]) => create(SchemaSchema, { fields: { s: { type: FieldType.ENUM, values } } });
  expect(hasUneditableEnumValue(mk(["a,b"]))).toBe(true);
  expect(hasUneditableEnumValue(mk(["open now"]))).toBe(false);
  expect(hasUneditableEnumValue(mk([""]))).toBe(true);
  expect(hasUneditableEnumValue(mk([" open"]))).toBe(true);
  expect(hasUneditableEnumValue(mk(["open "]))).toBe(true);
  expect(hasUneditableEnumValue(undefined)).toBe(false);
});

test("draftFromSchema of undefined is the empty draft", () => {
  expect(draftFromSchema(undefined)).toEqual(emptyDraft);
});
