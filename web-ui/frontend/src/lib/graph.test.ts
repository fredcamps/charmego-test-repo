import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { ChangeKind, ChangeSchema, RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { applyChanges, buildGraph, edgesOf, graphTraits } from "./graph";

const node = (id: string, directed: boolean, edges: [string, number][] = []): Rec =>
  create(RecordSchema, { id, directed, edges: edges.map(([to, weight]) => ({ to, weight })) });

test("mirrored undirected pair is one undirected edge", () => {
  const e = edgesOf([node("a", false, [["b", 1]]), node("b", false, [["a", 1]])]);
  expect(e).toHaveLength(1);
  expect(e[0]).toMatchObject({ directed: false, weight: 1 });
  expect([e[0].source, e[0].target].sort()).toEqual(["a", "b"]);
});

test("directed nodes give an arrow", () => {
  const e = edgesOf([node("a", true, [["b", 2]]), node("b", true)]);
  expect(e).toEqual([{ id: expect.any(String), source: "a", target: "b", weight: 2, directed: true }]);
});

test("undirected source to directed node is directed", () => {
  const e = edgesOf([node("a", false, [["b", 2]]), node("b", true)]);
  expect(e).toHaveLength(1);
  expect(e[0]).toMatchObject({ source: "a", target: "b", directed: true });
});

test("unloaded target: undirected from an undirected source, directed otherwise", () => {
  expect(edgesOf([node("a", false, [["z", 1]])])[0]).toMatchObject({ source: "a", target: "z", directed: false });
  expect(edgesOf([node("a", true, [["z", 1]])])[0]).toMatchObject({ source: "a", target: "z", directed: true });
});

test("edge ids are unique", () => {
  const e = edgesOf([node("a", true, [["b", 1]]), node("b", true, [["a", 1]])]);
  expect(e).toHaveLength(2);
  expect(new Set(e.map((x) => x.id)).size).toBe(2);
});

test("graphTraits counts and weights", () => {
  const t = graphTraits(
    [node("a", true, [["b", 1]]), node("b", false, [["c", 3]]), node("c", false)],
    3,
  );
  expect(t).toMatchObject({
    nodes: 3,
    directedNodes: 1,
    undirectedNodes: 2,
    directedEdges: 1,
    undirectedEdges: 1,
    minWeight: 1,
    maxWeight: 3,
    meanWeight: 2,
    sampled: false,
    total: 3,
  });
});

test("graphTraits sampled flag and null weights", () => {
  const t = graphTraits([node("a", false)], 25);
  expect(t).toMatchObject({ sampled: true, total: 25, minWeight: null, maxWeight: null, meanWeight: null });
});

const change = (kind: ChangeKind, rec: Rec | undefined, id = rec?.id ?? "") =>
  create(ChangeSchema, { store: "s", kind, record: rec, id });
const mapOf = (...rs: Rec[]) => new Map(rs.map((r) => [r.id, r]));

test("buildGraph labels from name, label or id, and adds placeholders for missing targets", () => {
  const a = create(RecordSchema, { id: "a", metadata: { name: "Alice", label: "x" }, edges: [{ to: "z", weight: 1 }] });
  const b = create(RecordSchema, { id: "b", metadata: { label: "Bee" }, directed: true });
  const c = node("c", false);
  const g = buildGraph([a, b, c]);
  expect(g.nodes).toEqual([
    { id: "a", label: "Alice", directed: false, loaded: true },
    { id: "b", label: "Bee", directed: true, loaded: true },
    { id: "c", label: "c", directed: false, loaded: true },
    { id: "z", label: "z", directed: null, loaded: false },
  ]);
  expect(g.edges).toHaveLength(1);
});

test("applyChanges replaces a loaded node and flashes it", () => {
  const before = mapOf(node("a", false), node("b", false));
  const upd = create(RecordSchema, { id: "a", metadata: { name: "New" } });
  const r = applyChanges(before, [change(ChangeKind.UPDATE, upd)]);
  expect(r.records.get("a")).toBe(upd);
  expect(r.touched).toEqual(["a"]);
  expect(before.get("a")).not.toBe(upd);
});

test("applyChanges adds an insert linked to a loaded node, in either direction", () => {
  const out = applyChanges(mapOf(node("a", false)), [change(ChangeKind.INSERT, node("n", false, [["a", 1]]))]);
  expect([...out.records.keys()]).toEqual(["a", "n"]);
  expect(out.touched).toEqual(["n"]);
  const inc = applyChanges(mapOf(node("a", false, [["n", 1]])), [change(ChangeKind.UPSERT, node("n", false))]);
  expect(inc.records.has("n")).toBe(true);
});

test("applyChanges ignores an insert or update unrelated to the view", () => {
  const before = mapOf(node("a", false));
  const r = applyChanges(before, [
    change(ChangeKind.INSERT, node("x", false, [["y", 1]])),
    change(ChangeKind.UPDATE, node("q", false, [["y", 1]])),
  ]);
  expect([...r.records.keys()]).toEqual(["a"]);
  expect(r.touched).toEqual([]);
});

test("applyChanges adds an update of an unloaded node when it touches a loaded node", () => {
  const r = applyChanges(mapOf(node("a", false)), [change(ChangeKind.UPDATE, node("q", false, [["a", 1]]))]);
  expect([...r.records.keys()]).toEqual(["a", "q"]);
  expect(r.touched).toEqual(["q"]);
});

test("applyChanges delete removes the node and edges pointing at it", () => {
  const before = mapOf(node("a", false, [["b", 1]]), node("b", false));
  const r = applyChanges(before, [change(ChangeKind.DELETE, undefined, "b")]);
  expect([...r.records.keys()]).toEqual(["a"]);
  // the edge to b is now an edge to an unloaded target
  expect(edgesOf([...r.records.values()]).map((e) => e.target)).toEqual(["b"]);
  expect(buildGraph([...r.records.values()]).nodes.find((n) => n.id === "b")?.loaded).toBe(false);
});

test("applyChanges unknown delete is a no-op", () => {
  const before = mapOf(node("a", false));
  const r = applyChanges(before, [change(ChangeKind.DELETE, undefined, "nope")]);
  expect(r.records).toEqual(before);
  expect(r.touched).toEqual([]);
});

test("applyChanges skips new nodes once the cap is reached, but still updates loaded ones", () => {
  const before = mapOf(node("a", false), node("b", false));
  const upd = create(RecordSchema, { id: "a", metadata: { name: "New" } });
  const r = applyChanges(
    before,
    [change(ChangeKind.INSERT, node("n", false, [["a", 1]])), change(ChangeKind.UPDATE, upd)],
    2,
  );
  expect([...r.records.keys()]).toEqual(["a", "b"]);
  expect(r.records.get("a")).toBe(upd);
  expect(r.touched).toEqual(["a"]);
});

test("applyChanges links a later insert to an earlier one in the same batch", () => {
  const r = applyChanges(
    mapOf(node("a", false)),
    [change(ChangeKind.INSERT, node("n", false, [["a", 1]])), change(ChangeKind.INSERT, node("m", false, [["n", 1]]))],
    10,
  );
  expect([...r.records.keys()]).toEqual(["a", "n", "m"]);
  const inc = applyChanges(
    mapOf(node("a", false)),
    [change(ChangeKind.INSERT, node("z", false)), change(ChangeKind.INSERT, node("n", false, [["z", 1]]))],
    10,
  );
  expect([...inc.records.keys()]).toEqual(["a"]);
});
