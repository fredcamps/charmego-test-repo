import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

type Def = { group: string; data: Record<string, unknown> };
const cyState = vi.hoisted(() => ({
  instances: [] as {
    nodes: Map<string, Record<string, unknown>>;
    edges: Map<string, Record<string, unknown>>;
    classes: Map<string, Set<string>>;
    layouts: string[][];
    tap?: (ev: { target: { id: () => string } }) => void;
    destroyed: boolean;
  }[],
}));

vi.mock("cytoscape", () => {
  const make = () => {
    const st = {
      nodes: new Map<string, Record<string, unknown>>(),
      edges: new Map<string, Record<string, unknown>>(),
      classes: new Map<string, Set<string>>(),
      layouts: [] as string[][],
      tap: undefined as ((ev: { target: { id: () => string } }) => void) | undefined,
      destroyed: false,
    };
    const pos = new Map<string, { x: number; y: number }>();
    const el = (id: string) => ({
      id: () => id,
      empty: () => !st.nodes.has(id) && !st.edges.has(id),
      data: (d: Record<string, unknown>) => {
        const m = st.nodes.has(id) ? st.nodes : st.edges;
        m.set(id, d);
      },
      remove: () => {
        st.nodes.delete(id);
        st.edges.delete(id);
      },
      addClass: (c: string) => {
        if (!st.classes.has(id)) st.classes.set(id, new Set());
        st.classes.get(id)!.add(c);
      },
      removeClass: (c: string) => st.classes.get(id)?.delete(c),
      position: (p?: { x: number; y: number }) => {
        if (p) pos.set(id, p);
        return pos.get(id) ?? { x: 0, y: 0 };
      },
      boundingBox: () => {
        const { x, y } = pos.get(id) ?? { x: 0, y: 0 };
        return { x1: x - 15, x2: x + 15, y1: y - 15, y2: y + 15, w: 30, h: 30 };
      },
    });
    const coll = (ids: string[]) =>
      Object.assign(
        ids.map(el),
        {
          removeClass: (cs: string) => ids.forEach((i) => cs.split(" ").forEach((c) => st.classes.get(i)?.delete(c))),
        },
      );
    const cy = {
      batch: (fn: () => void) => fn(),
      nodes: () => coll([...st.nodes.keys()]),
      edges: () => coll([...st.edges.keys()]),
      elements: () => coll([...st.nodes.keys(), ...st.edges.keys()]),
      getElementById: el,
      add: (d: Def) => (d.group === "nodes" ? st.nodes : st.edges).set(d.data.id as string, d.data),
      layout: () => ({ run: () => st.layouts.push([...st.nodes.keys()]) }),
      fit: () => undefined,
      edgehandles: () => ({}),
      // Only the node tap handler is driven here: on("tap", "node", fn).
      on: (e: string, s: unknown, fn?: typeof st.tap) => {
        if (e === "tap" && s === "node") st.tap = fn;
      },
      destroy: () => {
        st.destroyed = true;
      },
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

async function renderGraph(routes: Parameters<typeof installFakeBackend>[0]) {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/DescribeStore": () => ({ store: { name: "g", engine: "ENGINE_GRAPH" }, recordCount: "3" }),
    ...routes,
  });
  // The Graph tab blocks leaving with unsaved changes, which needs a data router.
  const router = createMemoryRouter([{ path: "/db/:database/:store/:tab?", element: <StorePage /> }], {
    initialEntries: ["/db/shop/g/graph"],
  });
  render(
    <SessionProvider>
      <LiveProvider>
        <RouterProvider router={router} />
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  return userEvent.setup();
}

const cy = () => cyState.instances[cyState.instances.length - 1];

test("loads 500 first, shows N of M, adds nodes and placeholders to cytoscape", async () => {
  await renderGraph({
    "QueryService/List": () => ({ records: [rec("a", ["b", "z"]), rec("b")], nextPageToken: "t2" }),
    "QueryService/Count": () => ({ count: "3" }),
  });
  expect(await screen.findByText("2 of 3 nodes")).toBeInTheDocument();
  expect(calls("QueryService/List")[0].body).toMatchObject({ pageSize: 500 });
  await waitFor(() => expect([...cy().nodes.keys()].sort()).toEqual(["a", "b", "z"]));
  expect(cy().classes.get("z")?.has("placeholder")).toBe(true);
  expect(cy().classes.get("a")?.has("placeholder") ?? false).toBe(false);
  expect(cy().edges.size).toBe(2);
  expect(cy().layouts[0].sort()).toEqual(["a", "b", "z"]);
});

test("Load more requests the next 1000 and places the added nodes without a layout", async () => {
  const user = await renderGraph({
    "QueryService/List": (b) =>
      (b as { pageToken?: string }).pageToken ? { records: [rec("c")], nextPageToken: "" } : { records: [rec("a"), rec("b")], nextPageToken: "t2" },
    "QueryService/Count": () => ({ count: "3" }),
  });
  await screen.findByText("2 of 3 nodes");
  await user.click(screen.getByRole("button", { name: "Load more" }));
  await screen.findByText("3 of 3 nodes");
  expect(calls("QueryService/List")[1].body).toMatchObject({ pageSize: 1000, pageToken: "t2" });
  expect(screen.getByRole("button", { name: "Load more" })).toBeDisabled();
  await waitFor(() => expect(cy().nodes.has("c")).toBe(true));
  expect(cy().layouts).toHaveLength(1);
});

test("a live insert linked to a loaded node is added and flashed; an unrelated one is ignored", async () => {
  await renderGraph({
    "QueryService/List": () => ({ records: [rec("a")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "1" }),
  });
  await screen.findByText("1 of 1 nodes");
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("n", ["a"]))));
  await waitFor(() => expect(cy().nodes.has("n")).toBe(true));
  await waitFor(() => expect(cy().classes.get("n")?.has("flash")).toBe(true));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("x", ["y"]))));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_DELETE", undefined, "a")));
  // a is still referenced by n, so it stays as a placeholder
  await waitFor(() => expect(cy().classes.get("a")?.has("placeholder")).toBe(true));
  expect(cy().nodes.has("x")).toBe(false);
});

test("text search highlights matches and loads missing ones", async () => {
  const user = await renderGraph({
    "QueryService/List": () => ({ records: [rec("a")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "2" }),
    "QueryService/Search": () => ({ hits: [{ record: rec("m", [], { name: "milk" }), distance: 0 }] }),
  });
  await screen.findByText("1 of 2 nodes");
  await user.type(screen.getByLabelText("Search text"), "milk");
  await user.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("2 of 2 nodes");
  expect(calls("QueryService/Search")[0].body).toMatchObject({ text: "milk" });
  await waitFor(() => expect(cy().classes.get("m")?.has("hl")).toBe(true));
});

test("selecting a node opens the panel and Expand gets unloaded neighbors", async () => {
  const user = await renderGraph({
    "QueryService/List": () => ({ records: [rec("a", ["b"])], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "2" }),
    "QueryService/Get": () => ({ record: rec("b") }),
  });
  await screen.findByText("1 of 2 nodes");
  await waitFor(() => expect(cy().tap).toBeDefined());
  act(() => cy().tap!({ target: { id: () => "a" } }));
  await user.click(await screen.findByRole("button", { name: "Expand" }));
  await screen.findByText("2 of 2 nodes");
  expect(calls("QueryService/Get")[0].body).toMatchObject({ id: "b" });
});

test("the live toggle stops applying changes", async () => {
  const user = await renderGraph({
    "QueryService/List": () => ({ records: [rec("a")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "1" }),
  });
  await screen.findByText("1 of 1 nodes");
  await user.click(screen.getByLabelText("Live"));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("n", ["a"]))));
  await new Promise((r) => setTimeout(r, 50));
  expect(cy().nodes.has("n")).toBe(false);
});

test("Re-layout runs at once up to 1000 nodes", async () => {
  const user = await renderGraph({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "2" }),
  });
  await screen.findByText("2 of 2 nodes");
  await waitFor(() => expect(cy().layouts).toHaveLength(1));
  await user.click(screen.getByRole("button", { name: "Re-layout" }));
  expect(screen.queryByText(/This may take a while/)).not.toBeInTheDocument();
  await waitFor(() => expect(cy().layouts).toHaveLength(2));
  expect(cy().layouts[1].sort()).toEqual(["a", "b"]);
  await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
});

test("above 1000 nodes: grid notice on load, and Re-layout asks first", async () => {
  const many = Array.from({ length: 1001 }, (_, i) => rec(`n${i}`));
  const user = await renderGraph({
    "QueryService/List": () => ({ records: many, nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "1001" }),
  });
  await screen.findByText("1001 of 1001 nodes");
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Large graph: arranged in a grid. Use Re-layout for a force layout (may take a while).",
  );
  await user.click(screen.getByRole("button", { name: "Re-layout" }));
  expect(screen.getByText("Re-layout 1001 nodes? This may take a while.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.queryByText("Re-layout 1001 nodes? This may take a while.")).not.toBeInTheDocument();
  expect(cy().layouts).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Re-layout" }));
  await user.click(screen.getByRole("button", { name: "Confirm re-layout" }));
  await waitFor(() => expect(cy().layouts).toHaveLength(2));
  await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
});
