import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { Engine, FieldType, SchemaSchema } from "../gen/charmego/v1/charmego_pb";
import { buildRecord, compareIds, draftWithSchema, schemaProblems, type RecordDraft } from "./record";

const draft = (p: Partial<RecordDraft> = {}): RecordDraft => ({
  id: "1",
  vector: "1, 2",
  metadata: [],
  directed: false,
  edges: [],
  ...p,
});

test("vector record", () => {
  const r = buildRecord(draft({ metadata: [{ key: "a", value: "b" }] }), Engine.HNSW, 2);
  expect(r.errors).toEqual([]);
  expect(r.record).toEqual({ id: "1", vector: [1, 2], metadata: { a: "b" }, directed: false, edges: [] });
});

test("vector engines need a uint64 id and no edges", () => {
  expect(buildRecord(draft({ id: "abc" }), Engine.DISKANN, 2).errors).toEqual(["ID must be a base-10 unsigned integer"]);
  expect(buildRecord(draft({ id: "-1" }), Engine.HNSW, 2).errors).toHaveLength(1);
  expect(buildRecord(draft({ id: "18446744073709551616" }), Engine.HNSW, 2).errors).toHaveLength(1);
  expect(buildRecord(draft({ id: "18446744073709551615" }), Engine.HNSW, 2).errors).toEqual([]);
  const e = buildRecord(draft({ edges: [{ to: "2", weight: "1" }] }), Engine.HNSW, 2);
  expect(e.errors).toEqual(["Vector stores have no edges"]);
  expect(e.record).toBeUndefined();
});

test("vector errors come from parseVector", () => {
  expect(buildRecord(draft({ vector: "1" }), Engine.HNSW, 2).errors).toEqual(["expected 2 values, got 1"]);
});

test("graph record has no vector and parses edges", () => {
  const ok = buildRecord(
    draft({ id: "a", vector: "", directed: true, edges: [{ to: "b", weight: "2.5" }] }),
    Engine.GRAPH,
    0,
  );
  expect(ok.errors).toEqual([]);
  expect(ok.record).toEqual({ id: "a", vector: [], metadata: {}, directed: true, edges: [{ to: "b", weight: 2.5 }] });
  expect(buildRecord(draft({ id: "a" }), Engine.GRAPH_OLAP, 0).errors).toEqual(["Graph stores have no vector"]);
  expect(buildRecord(draft({ id: "", vector: "" }), Engine.GRAPH, 0).errors).toEqual(["ID must not be empty"]);
});

test("metadata and weight errors", () => {
  const r = buildRecord(
    draft({
      id: "a",
      vector: "",
      metadata: [
        { key: "", value: "x" },
        { key: "k", value: "1" },
        { key: "k", value: "2" },
      ],
      edges: [
        { to: "b", weight: "heavy" },
        { to: "", weight: "1" },
      ],
    }),
    Engine.GRAPH,
    0,
  );
  expect(r.errors).toEqual([
    "Metadata key must not be empty",
    "Duplicate metadata key: k",
    'Edge weight is not a number: "heavy"',
    "Edge target must not be empty",
  ]);
});

test("compareIds", () => {
  expect(compareIds(Engine.DISKANN)("9", "10")).toBeLessThan(0);
  expect(compareIds(Engine.HNSW)("10", "9")).toBeGreaterThan(0);
  expect(compareIds(Engine.HNSW)("5", "5")).toBe(0);
  expect(compareIds(Engine.GRAPH)("9", "10")).toBeGreaterThan(0);
  expect(compareIds(Engine.GRAPH_OLAP)("a", "b")).toBeLessThan(0);
});

test("vector IDs are normalized and graph edge targets are trimmed", () => {
  expect(buildRecord(draft({ id: "007" }), Engine.HNSW, 2).record?.id).toBe("7");
  const g = buildRecord(
    draft({ id: "a", vector: "", edges: [{ to: " b ", weight: "1" }] }),
    Engine.GRAPH,
    0,
  );
  expect(g.record?.edges).toEqual([{ to: "b", weight: 1 }]);
  expect(buildRecord(draft({ id: "a", vector: "", edges: [{ to: "  ", weight: "1" }] }), Engine.GRAPH, 0).errors).toEqual([
    "Edge target must not be empty",
  ]);
});

const schema = (p: Record<string, unknown>) =>
  create(SchemaSchema, p as Parameters<typeof create<typeof SchemaSchema>>[1]);

test("draftWithSchema adds required keys and keeps typed values", () => {
  const s = schema({
    fields: {
      price: { type: FieldType.INT, required: true },
      name: { type: FieldType.STRING, required: true },
      note: { type: FieldType.STRING, required: false },
    },
  });
  const d = draft({ metadata: [{ key: "name", value: "x" }] });
  expect(draftWithSchema(d, s).metadata).toEqual([
    { key: "name", value: "x" },
    { key: "price", value: "" },
  ]);
  expect(draftWithSchema(draft(), s).metadata.map((m) => m.key)).toEqual(["name", "price"]);
  expect(draftWithSchema(d, undefined)).toBe(d);
});

test("schemaProblems: required, enum, unknown key", () => {
  const s = schema({
    fields: {
      name: { type: FieldType.STRING, required: true },
      color: { type: FieldType.ENUM, values: ["red", "blue"] },
    },
  });
  const m = (...kv: [string, string][]) => draft({ metadata: kv.map(([key, value]) => ({ key, value })) });
  expect(schemaProblems(m(["name", "a"], ["color", "red"]), s)).toEqual([]);
  expect(schemaProblems(m(["color", ""]), s)).toEqual(["name is required"]);
  expect(schemaProblems(m(["name", "a"], ["color", "green"]), s)).toEqual(["color must be one of: red, blue"]);
  expect(schemaProblems(m(["name", "a"], ["zzz", "1"]), s)).toEqual(["zzz is not in the schema"]);
  expect(schemaProblems(m(["name", "a"], ["zzz", "1"]), schema({ ...s, allowUnknown: true }))).toEqual([]);
  expect(schemaProblems(m(["zzz", "1"]), undefined)).toEqual([]);
});
