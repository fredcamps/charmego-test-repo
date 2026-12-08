import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

vi.mock("cytoscape", () => {
  const coll = () => Object.assign([], { removeClass: () => {} });
  const make = () => ({
    batch: (fn: () => void) => fn(),
    nodes: coll,
    edges: coll,
    elements: coll,
    getElementById: () => ({
      empty: () => true,
      data: () => {},
      remove: () => {},
      addClass: () => {},
      removeClass: () => {},
      id: () => "",
      position: () => ({ x: 0, y: 0 }),
      boundingBox: () => ({ x1: 0, x2: 30, y1: 0, y2: 30, w: 30, h: 30 }),
    }),
    add: () => {},
    layout: () => ({ run: () => {} }),
    fit: () => {},
    on: () => {},
    edgehandles: () => ({}),
    destroy: () => {},
  });
  return { default: Object.assign(make, { use: () => {} }) };
});

let fake: FakeBackend;
beforeEach(() => {
  FakeEventSource.instances = [];
});
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const rec = (id: string, metadata: Record<string, string> = {}, to: string[] = []) => ({
  id,
  vector: [],
  metadata,
  directed: false,
  edges: to.map((t) => ({ to: t, weight: 1 })),
});
const change = (kind: string, record: unknown, id = "") => ({ store: "s", kind, record, id, batchId: "1", timeUnixMs: "0" });
const calls = (route: string) => fake.calls.filter((c) => c.route === route);

async function renderTab(tab: string, store: Record<string, unknown>, routes: Parameters<typeof installFakeBackend>[0]) {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/DescribeStore": () => ({ store: { name: "s", ...store }, recordCount: "3" }),
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={[`/db/shop/s/${tab}`]}>
      <SessionProvider>
        <LiveProvider>
          <Routes>
            <Route path="/db/:database/:store/:tab?" element={<StorePage />} />
          </Routes>
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  return userEvent.setup();
}

const vectorStore = { engine: "ENGINE_HNSW", vectorDimension: 3 };
const olap = { engine: "ENGINE_GRAPH_OLAP", schema: { fields: { kind: { type: "FIELD_TYPE_STRING" } } } };

test("an invalid vector shows the error and sends nothing", async () => {
  const user = await renderTab("search", vectorStore, {});
  await user.type(await screen.findByLabelText("Vector"), "1, 2");
  await user.click(screen.getByRole("button", { name: "Search" }));
  expect(await screen.findByText("expected 3 values, got 2")).toBeInTheDocument();
  expect(calls("QueryService/Search")).toHaveLength(0);
});

test("a valid vector sends parsed numbers and k, and lists hits with distance", async () => {
  const user = await renderTab("search", vectorStore, {
    "QueryService/Search": () => ({ hits: [{ record: { ...rec("7", { name: "mug" }), vector: [1, 2, 3] }, distance: 0.25 }] }),
  });
  await user.type(await screen.findByLabelText("Vector"), "[[1, 2, 3]");
  await user.click(screen.getByRole("button", { name: "Search" }));
  const row = (await screen.findByText("mug", { exact: false })).closest("tr")!;
  expect(within(row).getByText("0.25")).toBeInTheDocument();
  expect(calls("QueryService/Search")[0].body).toMatchObject({ vector: [1, 2, 3], k: 10 });
});

test("hits refresh on update and show deleted on delete, ignoring unrelated changes", async () => {
  const user = await renderTab("search", { engine: "ENGINE_GRAPH" }, {
    "QueryService/Search": () => ({ hits: [{ record: rec("a", { name: "milk" }), distance: 0 }] }),
  });
  await user.type(await screen.findByLabelText("Text"), "milk");
  await user.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("name=milk");
  expect(calls("QueryService/Search")[0].body).toMatchObject({ text: "milk", k: 10 });
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_UPDATE", rec("a", { name: "oat milk" }))));
  await screen.findByText("name=oat milk");
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("zzz"))));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_DELETE", undefined, "other")));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_DELETE", undefined, "a")));
  await screen.findByText("deleted");
  expect(calls("QueryService/Search")).toHaveLength(1);
});

test("ShortestPath NOT_FOUND is shown", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/ShortestPath": () => apiError(404, "NOT_FOUND", "no path"),
  });
  const panel = (await screen.findByRole("region", { name: "Shortest path" }));
  await user.type(within(panel).getByLabelText("Source"), "a");
  await user.type(within(panel).getByLabelText("Target"), "b");
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  expect(await within(panel).findByText("NOT_FOUND: no path")).toBeInTheDocument();
  expect(calls("QueryService/ShortestPath")[0].body).toMatchObject({ source: "a", target: "b" });
});

test("ShortestPath shows nodes and cost and loads the path records", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/ShortestPath": () => ({ nodes: ["a", "b"], cost: 3 }),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
  });
  const panel = await screen.findByRole("region", { name: "Shortest path" });
  await user.type(within(panel).getByLabelText("Source"), "a");
  await user.type(within(panel).getByLabelText("Target"), "b");
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  expect(await within(panel).findByText("a → b")).toBeInTheDocument();
  expect(within(panel).getByText("Cost: 3")).toBeInTheDocument();
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(2));
});

test("PageRank scores are rendered in order, with iterations and converged", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/PageRank": () => ({ scores: [{ id: "x", value: 0.6 }, { id: "y", value: 0.4 }], iterations: 12, converged: true }),
  });
  const panel = await screen.findByRole("region", { name: "PageRank" });
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  await within(panel).findByText("Iterations: 12, converged: yes");
  const ids = within(panel).getAllByRole("row").slice(1).map((r) => r.firstElementChild!.textContent);
  expect(ids).toEqual(["x", "y"]);
});

test("a change event after a result shows the stale note, and Re-run recomputes", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/PageRank": () => ({ scores: [{ id: "x", value: 1 }], iterations: 1, converged: true }),
  });
  const panel = await screen.findByRole("region", { name: "PageRank" });
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  await within(panel).findByText("Iterations: 1, converged: yes");
  expect(within(panel).queryByText(/may be stale/)).toBeNull();
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", rec("n"))));
  expect(await within(panel).findByText(/results may be stale/i)).toBeInTheDocument();
  await user.click(within(panel).getByRole("button", { name: "Re-run" }));
  await waitFor(() => expect(within(panel).queryByText(/may be stale/)).toBeNull());
  expect(calls("QueryService/PageRank")).toHaveLength(2);
});

test("CountBy offers schema fields and lists counts, largest first", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/CountBy": () => ({ counts: { food: "2", tool: "5" } }),
  });
  const panel = await screen.findByRole("region", { name: "Count by" });
  expect(within(panel).getByRole("option", { name: "kind" })).toBeInTheDocument();
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  await within(panel).findByText("tool");
  const keys = within(panel).getAllByRole("row").slice(1).map((r) => r.firstElementChild!.textContent);
  expect(keys).toEqual(["tool", "food"]);
  expect(calls("QueryService/CountBy")[0].body).toMatchObject({ field: "kind" });
});

test("ConnectedComponents lists largest first and selecting one loads its records", async () => {
  const user = await renderTab("analytics", olap, {
    "QueryService/ConnectedComponents": () => ({ components: [{ ids: ["a", "b", "c"] }, { ids: ["d"] }] }),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
  });
  const panel = await screen.findByRole("region", { name: "Connected components" });
  await user.click(within(panel).getByRole("button", { name: "Run" }));
  const first = await within(panel).findByRole("button", { name: /Component 1: 3 nodes/ });
  expect(within(panel).getByRole("button", { name: /Component 2: 1 node/ })).toBeInTheDocument();
  await user.click(first);
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(3));
});

async function searchTwoHits(routes: Parameters<typeof installFakeBackend>[0] = {}) {
  const user = await renderTab("search", { engine: "ENGINE_GRAPH" }, {
    "QueryService/Search": () => ({ hits: [{ record: rec("a", { name: "milk" }), distance: 0 }, { record: rec("b", { name: "tea" }), distance: 0 }] }),
    ...routes,
  });
  await user.type(await screen.findByLabelText("Text"), "x");
  await user.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText("name=milk");
  return user;
}

test("search rows have Edit and Delete", async () => {
  await searchTwoHits();
  expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(2);
});

test("Edit opens the record panel and saves immediately", async () => {
  const user = await searchTwoHits({ "DataService/Update": () => ({}) });
  const row = screen.getByText("name=milk").closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Edit" }));
  const panel = await screen.findByRole("region", { name: "Open record" });
  const value = within(panel).getByLabelText("Metadata value 1");
  await user.clear(value);
  await user.type(value, "oat milk");
  await user.click(within(panel).getByRole("button", { name: "Save" }));
  await screen.findByText("name=oat milk");
  expect(calls("DataService/Update")).toHaveLength(1);
  expect(calls("DataService/Update")[0].body).toMatchObject({ record: { id: "a", metadata: { name: "oat milk" } } });
  expect(calls("QueryService/Search")).toHaveLength(1);
});

test("Delete asks, then deletes and marks the row", async () => {
  const user = await searchTwoHits({ "DataService/Delete": () => ({}) });
  const row = screen.getByText("name=milk").closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Delete" }));
  expect(calls("DataService/Delete")).toHaveLength(0);
  await user.click(within(row).getByRole("button", { name: "Confirm delete" }));
  await within(row).findByText("deleted");
  expect(calls("DataService/Delete")[0].body).toMatchObject({ store: { database: "shop", store: "s" }, id: "a" });
  expect(within(row).getByRole("button", { name: "Edit" })).toBeDisabled();
  expect(calls("QueryService/Search")).toHaveLength(1);
});

test("search Edit shows a disabled ID", async () => {
  const user = await searchTwoHits();
  const row = screen.getByText("name=milk").closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Edit" }));
  const panel = await screen.findByRole("region", { name: "Open record" });
  const id = within(panel).getByLabelText("ID");
  expect(id).toBeDisabled();
  expect(id).toHaveValue("a");
});
