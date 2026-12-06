import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

type Def = { group: string; data: Record<string, unknown> };
const cyState = vi.hoisted(() => ({
  instances: [] as {
    nodes: Map<string, Record<string, unknown>>;
    events: string[];
    tap?: (ev: { target: { id: () => string } }) => void;
  }[],
}));

vi.mock("cytoscape", () => {
  const make = () => {
    const st = {
      nodes: new Map<string, Record<string, unknown>>(),
      edges: new Map<string, Record<string, unknown>>(),
      events: [] as string[],
      tap: undefined as ((ev: { target: { id: () => string } }) => void) | undefined,
    };
    const el = (id: string) => ({
      id: () => id,
      empty: () => !st.nodes.has(id) && !st.edges.has(id),
      data: (d: Record<string, unknown>) => (st.nodes.has(id) ? st.nodes : st.edges).set(id, d),
      remove: () => {
        st.nodes.delete(id);
        st.edges.delete(id);
      },
      addClass: () => undefined,
      removeClass: () => undefined,
      position: () => ({ x: 0, y: 0 }),
      boundingBox: () => ({ x1: 0, x2: 30, y1: 0, y2: 30, w: 30, h: 30 }),
    });
    const coll = (ids: string[]) => Object.assign(ids.map(el), { removeClass: () => undefined });
    const cy = {
      batch: (fn: () => void) => fn(),
      nodes: () => coll([...st.nodes.keys()]),
      edges: () => coll([...st.edges.keys()]),
      elements: () => coll([...st.nodes.keys(), ...st.edges.keys()]),
      getElementById: el,
      add: (d: Def) => (d.group === "nodes" ? st.nodes : st.edges).set(d.data.id as string, d.data),
      layout: () => ({ run: () => undefined }),
      fit: () => undefined,
      on: (_e: string, s: unknown, fn?: typeof st.tap) => {
        st.events.push(typeof s === "string" ? s : "background");
        if (s === "node") st.tap = fn;
      },
      destroy: () => undefined,
    };
    cyState.instances.push(st);
    return cy;
  };
  return { default: Object.assign(make, { use: () => undefined }) };
});

let fake: FakeBackend;
beforeEach(() => {
  cyState.instances = [];
});
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const rec = (id: string, to: string[] = [], metadata: Record<string, string> = {}) => ({
  id,
  vector: [],
  metadata,
  directed: false,
  edges: to.map((t) => ({ to: t, weight: 1 })),
});
const change = (kind: string, record: unknown, id = "") => ({ store: "g", kind, record, id, batchId: "1", timeUnixMs: "0" });
const calls = (route: string) => fake.calls.filter((c) => c.route === route);
const cy = () => cyState.instances[cyState.instances.length - 1];

async function renderDetails(engine: string, routes: Parameters<typeof installFakeBackend>[0] = {}) {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/DescribeStore": () => ({ store: { name: "g", engine }, recordCount: "3" }),
    ...routes,
  });
  render(
    <SessionProvider>
      <LiveProvider>
        <MemoryRouter initialEntries={["/db/shop/g"]}>
          <Routes>
            <Route path="/db/:database/:store/:tab?" element={<StorePage />} />
          </Routes>
        </MemoryRouter>
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
}

const graphRoutes = {
  "QueryService/List": () => ({ records: [rec("a", ["b"], { name: "Ann" }), rec("b")], nextPageToken: "" }),
};

test("the details tab of a graph store shows the preview with at most 200 nodes", async () => {
  await renderDetails("ENGINE_GRAPH", graphRoutes);
  await waitFor(() => expect([...cy().nodes.keys()].sort()).toEqual(["a", "b"]));
  expect(calls("QueryService/List").map((c) => (c.body as { pageSize: number }).pageSize)).toContain(200);
});

test("vector stores show no preview", async () => {
  await renderDetails("ENGINE_HNSW", graphRoutes);
  await screen.findByRole("navigation", { name: "Store tabs" });
  expect(screen.queryByRole("link", { name: "Open in Graph tab" })).not.toBeInTheDocument();
  expect(calls("QueryService/List")).toHaveLength(0);
  expect(cyState.instances).toHaveLength(0);
});

test("clicking a node shows its key, metadata and edges read-only", async () => {
  await renderDetails("ENGINE_GRAPH", graphRoutes);
  await waitFor(() => expect(cy()?.tap).toBeDefined());
  act(() => cy().tap!({ target: { id: () => "a" } }));
  const panel = await screen.findByRole("complementary", { name: "Node details" });
  expect(panel).toHaveTextContent("a");
  expect(panel).toHaveTextContent("name");
  expect(panel).toHaveTextContent("Ann");
  expect(panel).toHaveTextContent("b");
  expect(panel.querySelectorAll("input, textarea, select, button")).toHaveLength(0);
  // Read-only canvas: only the node tap is bound.
  expect(cy().events).toEqual(["node"]);
});

test("Open in Graph tab links to the graph tab", async () => {
  await renderDetails("ENGINE_GRAPH", graphRoutes);
  const link = await screen.findByRole("link", { name: "Open in Graph tab" });
  expect(link).toHaveAttribute("href", "/db/shop/g/graph");
});

test("live changes beyond 200 nodes are not added", async () => {
  const full = Array.from({ length: 200 }, (_, i) => rec(`n${i}`));
  await renderDetails("ENGINE_GRAPH", { "QueryService/List": () => ({ records: full, nextPageToken: "t" }) });
  await waitFor(() => expect(cy().nodes.size).toBe(200));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("extra", ["n0"]))));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_UPDATE", rec("n1", [], { k: "v" }))));
  await new Promise((r) => setTimeout(r, 50));
  expect(cy().nodes.has("extra")).toBe(false);
  expect(cy().nodes.size).toBe(200);
});
