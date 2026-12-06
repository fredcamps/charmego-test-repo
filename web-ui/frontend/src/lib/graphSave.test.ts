import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, test } from "vitest";
import { RecordSchema, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { apiError, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { addEdge, addNode, deleteNode, noEdits, setDirected, setMetadata } from "./graphEdit";
import { BATCH_LIMIT, buildBatch, conflicts, SaveError, saveEdits } from "./graphSave";

const node = (id: string, directed: boolean, edges: [string, number][] = [], metadata: Record<string, string> = {}): Rec =>
  create(RecordSchema, { id, directed, metadata, edges: edges.map(([to, weight]) => ({ to, weight })) });
const loadedOf = (...rs: Rec[]) => new Map(rs.map((r) => [r.id, r]));
const ref = { database: "db", store: "g" };
const kinds = (ops: { op?: { case?: string } }[]) => ops.map((o) => o.op?.case);

let fb: FakeBackend | undefined;
afterEach(() => {
  fb?.restore();
  fb = undefined;
});

describe("buildBatch", () => {
  test("orders inserts before edges", () => {
    const a = node("a", true, [], { k: "1" });
    const loaded = loadedOf(a);
    let e = addNode(noEdits, loaded, "n", true, {});
    e = addEdge(e, loaded, "n", "a", 2);
    e = addEdge(e, loaded, "a", "n", 3);
    const { operations, owners } = buildBatch(e);
    expect(kinds(operations)).toEqual(["check", "check", "insert", "update", "update"]);
    expect(owners).toEqual(["a", "n", "n", "n", "a"]);
    const [ca, cn, ins, upN, upA] = operations.map((o) => o.op?.value) as any[];
    expect(ca).toMatchObject({ id: "a", exists: true, matchMetadata: true, metadata: { k: "1" } });
    expect(cn).toMatchObject({ id: "n", exists: false });
    expect(ins.edges).toHaveLength(0);
    expect(upN.edges.map((x: any) => x.to)).toEqual(["a"]);
    expect(upA.edges.map((x: any) => x.to)).toEqual(["n"]);
  });

  test("a new node without edges gets only check and insert", () => {
    const { operations } = buildBatch(addNode(noEdits, loadedOf(), "n", true, {}));
    expect(kinds(operations)).toEqual(["check", "insert"]);
  });

  test("a direction switch writes an update with the new directed flag and a metadata check", () => {
    const loaded = loadedOf(node("a", false, [["b", 2]], { k: "1" }), node("b", false, [["a", 2]]));
    const { operations, owners } = buildBatch(setDirected(noEdits, loaded, "a", true));
    expect(kinds(operations)).toEqual(["check", "update"]);
    expect(owners).toEqual(["a", "a"]);
    const [check, up] = operations.map((o) => o.op?.value) as any[];
    expect(check).toMatchObject({ id: "a", exists: true, matchMetadata: true, metadata: { k: "1" } });
    expect(up).toMatchObject({ id: "a", directed: true, metadata: { k: "1" } });
    expect(up.edges.map((x: any) => [x.to, x.weight])).toEqual([["b", 2]]);
  });

  test("deleted node adds only a delete", () => {
    const loaded = loadedOf(node("a", true, [["b", 1]]), node("b", true));
    const { operations, owners } = buildBatch(deleteNode(noEdits, loaded, "b"));
    expect(kinds(operations)).toEqual(["check", "delete"]);
    expect(operations[1].op?.value).toBe("b");
    expect(owners).toEqual(["b", "b"]);
  });
});

describe("conflicts", () => {
  test("detects metadata, directed, edge changes and missing records; ignores edge order", () => {
    const loaded = loadedOf(node("a", true, [["x", 1], ["y", 2]]), node("b", true), node("c", true), node("d", true), node("e", true));
    let e = noEdits;
    for (const id of ["a", "b", "c", "d", "e"]) e = setMetadata(e, loaded, id, { z: "1" });
    const cur = new Map<string, Rec | null>([
      ["a", node("a", true, [["y", 2], ["x", 1]])],
      ["b", node("b", true, [], { m: "1" })],
      ["c", node("c", false)],
      ["d", node("d", true, [["q", 1]])],
      ["e", null],
    ]);
    expect(conflicts(e, cur)).toEqual(["b", "c", "d", "e"]);
  });
});

describe("saveEdits", () => {
  test("refuses above 1000 operations", async () => {
    let e = noEdits;
    for (let i = 0; i < 600; i++) e = addNode(e, loadedOf(), `n${i}`, true, {});
    expect(buildBatch(e).operations.length).toBe(1200);
    fb = installFakeBackend({});
    await expect(saveEdits(ref, e)).rejects.toThrow(
      "Too many changes for one save (1200 operations, limit 1000). Save in smaller steps.",
    );
    expect(BATCH_LIMIT).toBe(1000);
    expect(fb.calls).toHaveLength(0);
  });

  test("pre-check conflict writes nothing", async () => {
    const loaded = loadedOf(node("a", true));
    const e = addEdge(noEdits, loaded, "a", "b", 1);
    fb = installFakeBackend({
      "QueryService/Get": () => ({ record: { id: "a", directed: true, edges: [{ to: "c", weight: 1 }] } }),
      "DataService/Batch": () => ({}),
    });
    const err = await saveEdits(ref, e).catch((x) => x);
    expect(err).toBeInstanceOf(SaveError);
    expect(err.message).toBe("a changed since you loaded it; reload it or discard your change.");
    expect(fb.calls.some((c) => c.route === "DataService/Batch")).toBe(false);
  });

  test("sends one batch and returns saved and deleted IDs", async () => {
    const loaded = loadedOf(node("a", true), node("b", true));
    let e = addNode(noEdits, loaded, "n", true, {});
    e = setMetadata(e, loaded, "a", { k: "v" });
    e = deleteNode(e, loaded, "b");
    fb = installFakeBackend({
      "QueryService/Get": (body) => ({ record: { id: (body as { id: string }).id, directed: true } }),
      "DataService/Batch": () => ({}),
    });
    const r = await saveEdits(ref, e);
    expect(r).toEqual({ saved: ["n", "a"], deleted: ["b"] });
    expect(fb.calls.filter((c) => c.route === "DataService/Batch")).toHaveLength(1);
  });

  test("maps a batch error to its record", async () => {
    const loaded = loadedOf(node("a", true));
    let e = addNode(noEdits, loaded, "n", true, {});
    e = addEdge(e, loaded, "n", "a", 1);
    e = addEdge(e, loaded, "a", "n", 1);
    fb = installFakeBackend({
      "QueryService/Get": () => ({ record: { id: "a", directed: true } }),
      "DataService/Batch": () => apiError(400, "INVALID_ARGUMENT", "operation 3: field price is required"),
    });
    const err = await saveEdits(ref, e).catch((x) => x);
    expect(err).toBeInstanceOf(SaveError);
    expect(err.message.startsWith("n: INVALID_ARGUMENT:")).toBe(true);
  });

  test("a batch error without an operation index is CODE: message", async () => {
    fb = installFakeBackend({ "DataService/Batch": () => apiError(500, "INTERNAL", "boom") });
    const err = await saveEdits(ref, addNode(noEdits, loadedOf(), "n", true, {})).catch((x) => x);
    expect(err.message).toBe("INTERNAL: boom");
  });

  test("ABORTED shows the server message with advice", async () => {
    const loaded = loadedOf(node("a", true));
    const e = addEdge(noEdits, loaded, "a", "b", 1);
    fb = installFakeBackend({
      "QueryService/Get": () => ({ record: { id: "a", directed: true } }),
      "DataService/Batch": () => apiError(409, "ABORTED", 'metadata of record "a" changed'),
    });
    const err = await saveEdits(ref, e).catch((x) => x);
    expect(err.message).toBe('ABORTED: metadata of record "a" changed; reload it or discard your change.');
  });
});
