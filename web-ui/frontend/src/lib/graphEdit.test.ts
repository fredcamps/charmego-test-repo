import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "vitest";
import { RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import {
  addEdge,
  addNode,
  currentRecords,
  deleteNode,
  edgeIdFor,
  editView,
  listingRecord,
  markOnServer,
  noEdits,
  pendingCount,
  removeEdge,
  retargetEdge,
  rewire,
  revert,
  setDirected,
  setEdgeWeight,
  setMetadata,
  type Edits,
  weightProblems,
} from "./graphEdit";
import { buildBatch } from "./graphSave";

const node = (id: string, directed: boolean, edges: [string, number][] = [], metadata: Record<string, string> = {}): Rec =>
  create(RecordSchema, { id, directed, metadata, edges: edges.map(([to, weight]) => ({ to, weight })) });

const loadedOf = (...rs: Rec[]) => new Map(rs.map((r) => [r.id, r]));

const edgesTo = (r: Rec | undefined) => r?.edges.map((e) => [e.to, e.weight]);

const u = (a: string, b: string) => `u\u0000${a}\u0000${b}`;
const d = (a: string, b: string) => `d\u0000${a}\u0000${b}`;

describe("addNode", () => {
  test("adds a new record with no edges", () => {
    const e = addNode(noEdits, loadedOf(), "n", true, { name: "N" });
    const p = e.pending.get("n");
    expect(p?.kind).toBe("new");
    expect(p?.record).toMatchObject({ id: "n", directed: true, metadata: { name: "N" }, edges: [] });
    expect(e.base.has("n")).toBe(false);
    expect(noEdits.pending.size).toBe(0);
  });

  test.each([
    ["empty key", "", "Key is empty"],
    ["loaded key", "a", "Key a is already used"],
    ["pending key", "n", "Key n is already used"],
  ])("%s throws", (_name, id, message) => {
    const e = addNode(noEdits, loadedOf(node("a", false)), "n", false, {});
    expect(() => addNode(e, loadedOf(node("a", false)), id, false, {})).toThrow(new Error(message));
  });
});

describe("setMetadata", () => {
  test("on a loaded record makes it changed and records its base once", () => {
    const a = node("a", false, [], { name: "A" });
    const loaded = loadedOf(a);
    const e1 = setMetadata(noEdits, loaded, "a", { name: "A1" });
    expect(e1.pending.get("a")).toMatchObject({ kind: "changed", record: { metadata: { name: "A1" } } });
    expect(e1.base.get("a")?.metadata).toEqual({ name: "A" });
    const e2 = setMetadata(e1, loaded, "a", { name: "A2" });
    expect(e2.pending.get("a")?.record.metadata).toEqual({ name: "A2" });
    expect(e2.base.get("a")?.metadata).toEqual({ name: "A" });
    expect(a.metadata).toEqual({ name: "A" });
  });

  test("on a new record keeps it new", () => {
    const e = setMetadata(addNode(noEdits, loadedOf(), "n", false, {}), loadedOf(), "n", { x: "1" });
    expect(e.pending.get("n")).toMatchObject({ kind: "new", record: { metadata: { x: "1" } } });
    expect(e.base.has("n")).toBe(false);
  });
});

describe("addEdge", () => {
  test("to a target already listed updates its weight", () => {
    const loaded = loadedOf(node("a", true, [["b", 1]]), node("b", true));
    const e = addEdge(noEdits, loaded, "a", "b", 4);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 4]]);
  });

  test("changes the source's edges only", () => {
    const a = node("a", true);
    const b = node("b", true);
    const e = addEdge(noEdits, loadedOf(a, b), "a", "b", 2);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 2]]);
    expect(e.pending.has("b")).toBe(false);
    expect(a.edges).toEqual([]);
  });

  test("on two undirected nodes goes on from and the view shows one edge", () => {
    const loaded = loadedOf(node("a", false), node("b", false));
    const e = addEdge(noEdits, loaded, "b", "a", 3);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 3]]);
    expect(e.pending.has("a")).toBe(false);
    const v = editView(e, loaded);
    expect(v.edges).toEqual([{ id: u("a", "b"), source: "b", target: "a", weight: 3, directed: false }]);
  });
});

test("undirected edge edits change the listing record only", () => {
  const loaded = loadedOf(node("a", false, [["b", 1]]), node("b", false));
  const e = setEdgeWeight(noEdits, loaded, u("a", "b"), 5);
  expect([...e.pending.keys()]).toEqual(["a"]);
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 5]]);
  const v = editView(e, loaded);
  expect(v.edges).toHaveLength(1);
  expect(v.edges[0]).toMatchObject({ id: u("a", "b"), weight: 5 });
});

test("setEdgeWeight works when the other end lists the undirected edge", () => {
  const loaded = loadedOf(node("a", false), node("b", false, [["a", 1]]));
  expect(listingRecord(loaded, noEdits, u("a", "b"))).toBe("b");
  const e = setEdgeWeight(noEdits, loaded, u("a", "b"), 4);
  expect([...e.pending.keys()]).toEqual(["b"]);
  expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 4]]);
});

describe("listingRecord", () => {
  const loaded = loadedOf(node("a", false, [["b", 1]]), node("b", false, [["a", 1]]), node("c", true, [["a", 1]]));
  test.each([
    ["directed edge: its source", d("c", "a"), "c"],
    ["mirrored undirected pair: the source edgesOf names", u("a", "b"), "a"],
  ])("%s", (_name, id, want) => {
    expect(listingRecord(loaded, noEdits, id)).toBe(want);
  });
});

test("retargetEdge replaces to and keeps the weight", () => {
  const loaded = loadedOf(node("a", true, [["b", 7]]), node("b", true), node("c", true));
  const e = retargetEdge(noEdits, loaded, d("a", "b"), "c");
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([["c", 7]]);
  expect(editView(e, loaded).edges.map((x) => x.id)).toEqual([d("a", "c")]);
});

test("removeEdge drops it", () => {
  const loaded = loadedOf(node("a", true, [["b", 1], ["c", 2]]), node("b", true), node("c", true));
  const e = removeEdge(noEdits, loaded, d("a", "b"));
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([["c", 2]]);
  expect(editView(e, loaded).edges.map((x) => x.id)).toEqual([d("a", "c")]);
});

describe("mirrored undirected pair (both loaded, both list each other)", () => {
  const loaded = loadedOf(node("a", false, [["b", 1]]), node("b", false, [["a", 1]]), node("c", false));

  test("removeEdge: the view has no edge and pending holds only a", () => {
    const e = removeEdge(noEdits, loaded, u("a", "b"));
    expect([...e.pending.keys()]).toEqual(["a"]);
    expect([...e.base.keys()]).toEqual(["a"]);
    expect(editView(e, loaded).edges).toEqual([]);
    expect(edgesTo(loaded.get("b"))).toEqual([["a", 1]]);
  });

  test("setEdgeWeight: the view shows the new weight and pending holds only the listing record", () => {
    const e = setEdgeWeight(noEdits, loaded, u("a", "b"), 6);
    expect([...e.pending.keys()]).toEqual([listingRecord(loaded, noEdits, u("a", "b"))]);
    const v = editView(e, loaded);
    expect(v.edges).toHaveLength(1);
    expect(v.edges[0]).toMatchObject({ id: u("a", "b"), weight: 6 });
    expect(v.status.get(u("a", "b"))).toBe("changed");
  });

  test("setEdgeWeight: the mirror follows when the other end is first in load order", () => {
    const rev = loadedOf(node("b", false, [["a", 1]]), node("a", false, [["b", 1]]));
    const e = setEdgeWeight(noEdits, rev, u("a", "b"), 6);
    expect(e.pending.size).toBe(1);
    const v = editView(e, rev);
    expect(v.edges.map((x) => x.weight)).toEqual([6]);
    expect(v.status.get(u("a", "b"))).toBe("changed");
  });

  test("retargetEdge from b to c: the view has a-c and no a-b, pending holds only a", () => {
    const e = retargetEdge(noEdits, loaded, u("a", "b"), "c");
    expect([...e.pending.keys()]).toEqual(["a"]);
    expect(editView(e, loaded).edges.map((x) => x.id)).toEqual([u("a", "c")]);
  });
});

describe("the other end of an undirected edge, edited later, is written with the mirror", () => {
  const pair = () => loadedOf(node("a", false, [["b", 1]]), node("b", false, [["a", 1]]));

  test("removeEdge then setMetadata on the other end", () => {
    const loaded = pair();
    const e = setMetadata(removeEdge(noEdits, loaded, u("a", "b")), loaded, "b", { k: "v" });
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([]);
    expect(edgesTo(e.base.get("b"))).toEqual([["a", 1]]);
    expect(editView(e, loaded).edges).toEqual([]);
  });

  test("setEdgeWeight then setMetadata on the other end", () => {
    const loaded = pair();
    const e = setMetadata(setEdgeWeight(noEdits, loaded, u("a", "b"), 6), loaded, "b", {});
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 6]]);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 6]]);
  });

  test("addEdge on an unmirrored pair then setMetadata on the target", () => {
    const loaded = loadedOf(node("a", false), node("b", false));
    const e = setMetadata(addEdge(noEdits, loaded, "a", "b", 2), loaded, "b", {});
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 2]]);
    expect(editView(e, loaded).edges).toHaveLength(1);
  });

  test("other end already pending, then the edge is removed: its pending record follows, nothing else is added", () => {
    const loaded = loadedOf(...pair().values(), node("c", false));
    let e = setMetadata(noEdits, loaded, "b", { k: "v" });
    e = removeEdge(e, loaded, u("a", "b"));
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([]);
    expect(e.pending.get("b")?.record.metadata).toEqual({ k: "v" });
    expect([...e.pending.keys()].sort()).toEqual(["a", "b"]);
  });

  test("directed ends are not mirrored", () => {
    const loaded = loadedOf(node("a", false), node("b", true));
    const e = setMetadata(addEdge(noEdits, loaded, "a", "b", 2), loaded, "b", {});
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([]);
  });
});

describe("pending undirected ends agree whatever the base", () => {
  const pair = () => loadedOf(node("a", false, [["b", 1]]), node("b", false, [["a", 1]]));

  test("removeEdge, setMetadata(b), addEdge(a, b, 1): b lists a again", () => {
    const loaded = pair();
    let e = removeEdge(noEdits, loaded, u("a", "b"));
    e = setMetadata(e, loaded, "b", { k: "v" });
    e = addEdge(e, loaded, "a", "b", 1);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 1]]);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 1]]);
  });

  test("setEdgeWeight 6, setMetadata(b), setEdgeWeight 1: b lists a:1", () => {
    const loaded = pair();
    let e = setEdgeWeight(noEdits, loaded, u("a", "b"), 6);
    e = setMetadata(e, loaded, "b", {});
    e = setEdgeWeight(e, loaded, u("a", "b"), 1);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 1]]);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 1]]);
  });

  test("edits on both ends end with a and b agreeing and the view matching", () => {
    const loaded = loadedOf(...pair().values(), node("c", false));
    let e = setMetadata(noEdits, loaded, "a", { n: "1" });
    e = setMetadata(e, loaded, "b", { n: "2" });
    e = setEdgeWeight(e, loaded, u("a", "b"), 4);
    e = removeEdge(e, loaded, u("a", "b"));
    e = addEdge(e, loaded, "b", "a", 7);
    e = addEdge(e, loaded, "a", "c", 3);
    e = setEdgeWeight(e, loaded, u("a", "b"), 9);
    const a = e.pending.get("a")?.record;
    const b = e.pending.get("b")?.record;
    expect(edgesTo(a)).toEqual([["b", 9], ["c", 3]]);
    expect(edgesTo(b)).toEqual([["a", 9]]);
    expect([...e.pending.keys()].sort()).toEqual(["a", "b"]);
    const v = editView(e, loaded);
    expect(v.edges.map((x) => [x.id, x.weight]).sort()).toEqual([
      [u("a", "b"), 9],
      [u("a", "c"), 3],
    ]);
    expect(edgesTo(currentRecords(e, loaded).find((r) => r.id === "c"))).toEqual([]);
  });
});

test("retargetEdge onto an already-listed target merges into one edge with the retargeted weight", () => {
  const loaded = loadedOf(node("a", true, [["b", 1], ["c", 2]]), node("b", true), node("c", true));
  const e = retargetEdge(noEdits, loaded, d("a", "b"), "c");
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([["c", 1]]);
  expect(editView(e, loaded).edges).toEqual([{ id: d("a", "c"), source: "a", target: "c", weight: 1, directed: true }]);
});

describe("deleteNode", () => {
  test("marks it deleted; edges into it are deleted and their sources stay unpending", () => {
    const loaded = loadedOf(node("a", true, [["x", 1]]), node("x", true, [["b", 1]]), node("b", true));
    const e = deleteNode(noEdits, loaded, "x");
    expect(e.pending.get("x")?.kind).toBe("deleted");
    expect(e.base.get("x")?.id).toBe("x");
    expect(e.pending.has("a")).toBe(false);
    const v = editView(e, loaded);
    expect(v.status.get("x")).toBe("deleted");
    expect(v.status.get(d("a", "x"))).toBe("deleted");
    expect(v.status.get(d("x", "b"))).toBe("deleted");
    expect(v.status.has("a")).toBe(false);
    expect(v.nodes.find((n) => n.id === "x")?.loaded).toBe(true);
  });

  test("of a new record drops it", () => {
    const e = deleteNode(addNode(noEdits, loadedOf(), "n", false, {}), loadedOf(), "n");
    expect(e.pending.size).toBe(0);
  });

  test("of a new record with an incoming pending edge drops the edge; buildBatch has none to it", () => {
    const loaded = loadedOf(node("a", true));
    let e: Edits = addNode(noEdits, loaded, "n", true, {});
    e = addEdge(e, loaded, "a", "n", 1);
    e = deleteNode(e, loaded, "n");
    expect(e.pending.has("n")).toBe(false);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([]);
    expect(editView(e, loaded).nodes.map((x) => x.id)).toEqual(["a"]);
    for (const o of buildBatch(e).operations) {
      if (o.op?.case === "update" || o.op?.case === "insert") {
        expect((o.op.value.edges ?? []).some((x) => x.to === "n")).toBe(false);
      }
      if (o.op?.case === "check") expect(o.op.value.id).not.toBe("n");
    }
  });
});

test("revert of a new record drops it and the pending edges to it", () => {
  const loaded = loadedOf(node("a", true), node("b", false));
  let e: Edits = addNode(noEdits, loaded, "n", true, {});
  e = addEdge(e, loaded, "a", "n", 1);
  e = addEdge(e, loaded, "b", "n", 2);
  e = revert(e, "n");
  expect(e.pending.has("n")).toBe(false);
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([]);
  expect(edgesTo(e.pending.get("b")?.record)).toEqual([]);
  const v = editView(e, loaded);
  expect(v.nodes.find((x) => x.id === "n")).toBeUndefined();
  expect(v.edges).toEqual([]);
});

test("revert of a new undirected record also clears mirrored entries", () => {
  const loaded = loadedOf(node("a", false));
  let e: Edits = addNode(noEdits, loaded, "n", false, {});
  e = addEdge(e, loaded, "a", "n", 1);
  e = revert(e, "n");
  expect(edgesTo(e.pending.get("a")?.record)).toEqual([]);
  expect(editView(e, loaded).nodes.map((x) => x.id)).toEqual(["a"]);
});

test("revert of a changed record drops its base too", () => {
  const loaded = loadedOf(node("a", true));
  const e = revert(setMetadata(noEdits, loaded, "a", { k: "v" }), "a");
  expect(e.pending.size).toBe(0);
  expect(e.base.size).toBe(0);
});

test("markOnServer sets and clears marks of pending records only; revert clears the mark", () => {
  const loaded = loadedOf(node("a", true), node("b", true));
  let e = setMetadata(noEdits, loaded, "a", { k: "v" });
  e = markOnServer(e, [
    ["a", "changed on server"],
    ["b", "deleted on server"],
  ]);
  expect([...e.serverMarks]).toEqual([["a", "changed on server"]]);
  expect(markOnServer(e, [["a", "changed on server"]])).toBe(e);
  expect(markOnServer(e, [["a", null]]).serverMarks.size).toBe(0);
  expect(noEdits.serverMarks.size).toBe(0);
  const r = revert(e, "a");
  expect(r.serverMarks.size).toBe(0);
  expect(e.serverMarks.size).toBe(1);
});

test("pendingCount counts records, not edges", () => {
  const loaded = loadedOf(node("a", true), node("b", true), node("c", true));
  let e = addEdge(noEdits, loaded, "a", "b", 1);
  e = addEdge(e, loaded, "a", "c", 1);
  expect(pendingCount(e)).toBe(1);
  e = addNode(e, loaded, "n", true, {});
  expect(pendingCount(e)).toBe(2);
});

test("currentRecords applies pending and keeps deleted ones", () => {
  const loaded = loadedOf(node("a", true), node("b", true));
  let e = setMetadata(noEdits, loaded, "a", { k: "v" });
  e = deleteNode(e, loaded, "b");
  e = addNode(e, loaded, "n", true, {});
  const rs = currentRecords(e, loaded);
  expect(rs.map((r) => r.id)).toEqual(["a", "b", "n"]);
  expect(rs[0].metadata).toEqual({ k: "v" });
});

test("editView marks new, changed and deleted nodes and edges", () => {
  const loaded = loadedOf(
    node("a", true, [["b", 1], ["c", 1]]),
    node("b", true),
    node("c", true),
    node("z", true, [["a", 1]]),
  );
  let e = addNode(noEdits, loaded, "n", true, {});
  e = addEdge(e, loaded, "n", "a", 1);
  e = setEdgeWeight(e, loaded, d("a", "b"), 9);
  e = addEdge(e, loaded, "a", "n", 1);
  e = deleteNode(e, loaded, "z");
  const s = editView(e, loaded).status;
  expect(s.get("n")).toBe("new");
  expect(s.get(d("n", "a"))).toBe("new");
  expect(s.get("a")).toBe("changed");
  expect(s.get(d("a", "b"))).toBe("changed");
  expect(s.get(d("a", "n"))).toBe("new");
  expect(s.has(d("a", "c"))).toBe(false);
  expect(s.get("z")).toBe("deleted");
  expect(s.get(d("z", "a"))).toBe("deleted");
  expect(s.has("b")).toBe(false);
  expect(s.has("c")).toBe(false);
});

test("serverMarks is carried through", () => {
  const marks = new Map([["q", "deleted on server" as const]]);
  const e = setMetadata({ ...noEdits, serverMarks: marks }, loadedOf(node("a", true)), "a", {});
  expect(e.serverMarks).toBe(marks);
});

test("edgeIdFor returns the u id for two undirected nodes and the d id otherwise", () => {
  const records = [node("a", false, [["b", 1]]), node("b", false), node("c", true, [["a", 1]])];
  expect(edgeIdFor(records, "a", "b")).toBe(u("a", "b"));
  expect(edgeIdFor(records, "b", "a")).toBe(u("a", "b"));
  expect(edgeIdFor(records, "c", "a")).toBe(`d\u0000c\u0000a`);
  expect(edgeIdFor(records, "a", "z")).toBe(`d\u0000a\u0000z`);
});

test("rewire retargets the edge and returns its new id; a missing edge throws", () => {
  const loaded = loadedOf(node("a", true, [["b", 2]]), node("b", true), node("c", true));
  const r = rewire(noEdits, loaded, `d\u0000a\u0000b`, "c");
  expect(r.edgeId).toBe(`d\u0000a\u0000c`);
  expect(edgesTo(currentRecords(r.edits, loaded).find((x) => x.id === "a"))).toEqual([["c", 2]]);
  expect(() => rewire(noEdits, loaded, `d\u0000a\u0000z`, "c")).toThrow("Edge a → z not found");
});

describe("setDirected", () => {
  const rec = (e: Edits, loaded: Map<string, Rec>, id: string) => currentRecords(e, loaded).find((r) => r.id === id);

  test("undirected → directed drops pending mirrors", () => {
    const loaded = loadedOf(node("a", false, [["b", 2]]), node("b", false, [["a", 2]]));
    let e = setMetadata(noEdits, loaded, "a", { k: "1" });
    e = setMetadata(e, loaded, "b", { k: "2" });
    e = setDirected(e, loaded, "a", true);
    expect(e.pending.get("a")?.record.directed).toBe(true);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 2]]);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([]);
    expect(editView(e, loaded).edges).toEqual([expect.objectContaining({ id: d("a", "b"), source: "a", target: "b", directed: true })]);
  });

  test("undirected → directed with a loaded other end", () => {
    const loaded = loadedOf(node("a", false, [["b", 2]]), node("b", false, [["a", 2]]));
    const e = setDirected(noEdits, loaded, "a", true);
    expect([...e.pending.keys()]).toEqual(["a"]);
    expect(edgesTo(rec(e, loaded, "b"))).toEqual([]);
    expect(loaded.get("b")?.edges).toHaveLength(1);
    const edges = editView(e, loaded).edges;
    expect(edges.map((x) => x.id)).toEqual([d("a", "b")]);
    expect(edges.some((x) => x.source === "b")).toBe(false);
    // Touching b later writes it without the dropped mirror.
    const e2 = setMetadata(e, loaded, "b", { k: "1" });
    expect(edgesTo(e2.pending.get("b")?.record)).toEqual([]);
  });

  test("a loaded undirected record's own edge to a directed node is kept", () => {
    const loaded = loadedOf(node("a", true), node("b", false, [["a", 2]]));
    const e = setDirected(setDirected(noEdits, loaded, "a", false), loaded, "a", true);
    expect(edgesTo(rec(e, loaded, "b"))).toEqual([["a", 2]]);
  });

  test("directed → undirected adds mirrors to pending undirected targets", () => {
    const loaded = loadedOf(node("a", true, [["b", 3]]), node("b", false), node("c", false, [["z", 1]]));
    let e = setMetadata(noEdits, loaded, "b", { k: "1" });
    e = setDirected(e, loaded, "a", false);
    expect(e.pending.get("a")?.record.directed).toBe(false);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 3]]);
    expect(edgesTo(e.pending.get("b")?.record)).toEqual([["a", 3]]);
    expect(e.pending.has("c")).toBe(false);
    expect(editView(e, loaded).edges.filter((x) => x.id === u("a", "b"))).toHaveLength(1);
  });

  test("directed → undirected keeps an undirected end's edge to it by listing it back", () => {
    const loaded = loadedOf(node("a", true), node("b", false, [["a", 4]]));
    const e = setDirected(noEdits, loaded, "a", false);
    expect(edgesTo(e.pending.get("a")?.record)).toEqual([["b", 4]]);
    expect(editView(e, loaded).edges).toEqual([expect.objectContaining({ id: u("a", "b"), weight: 4, directed: false })]);
  });

  test("only the switched record becomes pending when the other end is loaded", () => {
    const loaded = loadedOf(node("a", true, [["b", 3]]), node("b", false));
    const e = setDirected(noEdits, loaded, "a", false);
    expect([...e.pending.keys()]).toEqual(["a"]);
    expect(e.base.get("a")).toBe(loaded.get("a"));
    expect(editView(e, loaded).edges).toEqual([expect.objectContaining({ id: u("a", "b"), weight: 3, directed: false })]);
  });

  test("setDirected on a new node keeps it new", () => {
    const loaded = loadedOf(node("b", false));
    let e = addNode(noEdits, loaded, "n", true, {});
    e = addEdge(e, loaded, "n", "b", 2);
    e = setDirected(e, loaded, "n", false);
    expect(e.pending.get("n")).toMatchObject({ kind: "new", record: { directed: false } });
    expect(edgesTo(e.pending.get("n")?.record)).toEqual([["b", 2]]);
    expect(e.base.has("n")).toBe(false);
  });

  test("the same direction changes nothing; a missing record throws", () => {
    const loaded = loadedOf(node("a", true));
    expect(setDirected(noEdits, loaded, "a", true)).toBe(noEdits);
    expect(() => setDirected(noEdits, loaded, "z", true)).toThrow(new Error("Record z not found"));
    expect(() => setDirected(deleteNode(noEdits, loaded, "a"), loaded, "a", false)).toThrow(new Error("Record a not found"));
  });
});

test("weightProblems names each edge outside the schema range", () => {
  const r = node("a", true, [["b", 9], ["c", 3], ["d", 0]]);
  expect(weightProblems(r, { minWeight: 1, maxWeight: 5 })).toEqual([
    'edge to "b": weight 9 is outside the schema range',
    'edge to "d": weight 0 is outside the schema range',
  ]);
  expect(weightProblems(r, undefined)).toEqual([]);
});
