import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { edgesOf, graphTraits } from "./graph";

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
