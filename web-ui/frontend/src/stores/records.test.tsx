import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
type Routes_ = Parameters<typeof installFakeBackend>[0];
const calls = (route: string) => fake.calls.filter((c) => c.route === route);

const vec = (id: number) => ({ id: String(id), vector: [id, 0], metadata: { n: `v${id}` }, directed: false, edges: [] });

function describeStore(engine: string, recordCount: string) {
  return () => ({
    store: { name: "items", engine, vectorDimension: 2, vectorMetric: "METRIC_L2" },
    recordCount,
  });
}

async function renderStore(tab: string, routes: Routes_) {
  fake = installFakeBackend({ session: () => admin, ...routes });
  render(
    <MemoryRouter initialEntries={[`/db/shop/items/${tab}`]}>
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

const change = (kind: string, record: unknown, id = "") => ({
  store: "items",
  kind,
  record,
  id,
  batchId: "1",
  timeUnixMs: "0",
});

function pagedList() {
  return (body: unknown) => {
    const token = (body as { pageToken?: string }).pageToken ?? "";
    if (token === "") return { records: [vec(1), vec(2)], nextPageToken: "t2" };
    return { records: [vec(3), vec(4)], nextPageToken: "" };
  };
}

test("Next uses nextPageToken and Previous restores the earlier page", async () => {
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "4"),
    "QueryService/List": pagedList(),
  });
  await screen.findByRole("button", { name: "1" });
  expect(calls("QueryService/List")[0].body).toMatchObject({ store: { database: "shop", store: "items" }, pageSize: 50 });
  await user.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByRole("button", { name: "3" });
  expect(calls("QueryService/List")[1].body).toMatchObject({ pageToken: "t2" });
  expect(screen.queryByRole("button", { name: "1" })).toBeNull();
  expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Previous" }));
  await screen.findByRole("button", { name: "1" });
  expect(calls("QueryService/List")[2].body).toMatchObject({ store: { store: "items" } });
  expect((calls("QueryService/List")[2].body as { pageToken?: string }).pageToken ?? "").toBe("");
});

test("a live insert appears on the last page", async () => {
  await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "2"),
    "QueryService/List": () => ({ records: [vec(1), vec(2)], nextPageToken: "" }),
  });
  await screen.findByRole("button", { name: "2" });
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", vec(10))));
  expect(await screen.findByRole("button", { name: "10" })).toBeInTheDocument();
});

test("a change for another store is ignored", async () => {
  await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "2"),
    "QueryService/List": () => ({ records: [vec(1)], nextPageToken: "" }),
  });
  await screen.findByRole("button", { name: "1" });
  act(() =>
    FakeEventSource.instances[0].emit("change", { ...change("CHANGE_KIND_INSERT", vec(10)), store: "other" }),
  );
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole("button", { name: "10" })).toBeNull();
});

test("with live off a change is ignored", async () => {
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "2"),
    "QueryService/List": () => ({ records: [vec(1), vec(2)], nextPageToken: "" }),
  });
  await screen.findByRole("button", { name: "2" });
  await user.click(screen.getByLabelText("Live"));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", vec(10))));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole("button", { name: "10" })).toBeNull();
});

test("ready reloads the current page", async () => {
  let n = 0;
  await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "1"),
    "QueryService/List": () => ({ records: [vec(++n)], nextPageToken: "" }),
  });
  await screen.findByRole("button", { name: "1" });
  act(() => FakeEventSource.instances[0].emit("ready", {}));
  await screen.findByRole("button", { name: "2" });
});

test("Get by ID opens a record, which shows deleted on a delete event", async () => {
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "1"),
    "QueryService/List": () => ({ records: [], nextPageToken: "" }),
    "QueryService/Get": () => ({ record: vec(7) }),
  });
  await user.type(await screen.findByLabelText("Record ID to get"), "7");
  await user.click(screen.getByRole("button", { name: "Get" }));
  const open = await screen.findByRole("region", { name: "Open record" });
  expect(calls("QueryService/Get")[0].body).toMatchObject({ id: "7", store: { store: "items" } });
  expect(within(open).getByLabelText("Metadata value 1")).toHaveValue("v7");
  act(() =>
    FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_UPDATE", { ...vec(7), metadata: { n: "new" } })),
  );
  await waitFor(() => expect(within(open).getByLabelText("Metadata value 1")).toHaveValue("new"));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_DELETE", undefined, "7")));
  expect(await within(open).findByText("deleted")).toBeInTheDocument();
});

test("the form inserts a vector record and rejects a bad vector", async () => {
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "0"),
    "QueryService/List": () => ({ records: [], nextPageToken: "" }),
    "DataService/Insert": () => undefined,
    "QueryService/Get": () => ({ record: vec(5) }),
  });
  await user.type(await screen.findByLabelText("ID"), "5");
  await user.type(screen.getByLabelText("Vector"), "1, x");
  await user.click(screen.getByRole("button", { name: "Insert" }));
  expect(await screen.findByText('not a number: "x" at position 2')).toBeInTheDocument();
  expect(calls("DataService/Insert")).toHaveLength(0);
  await user.clear(screen.getByLabelText("Vector"));
  await user.type(screen.getByLabelText("Vector"), "1, 2");
  await user.click(screen.getByRole("button", { name: "Insert" }));
  await waitFor(() => expect(calls("DataService/Insert")).toHaveLength(1));
  expect(calls("DataService/Insert")[0].body).toMatchObject({
    store: { database: "shop", store: "items" },
    record: { id: "5", vector: [1, 2] },
  });
});

test("delete asks for confirmation", async () => {
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "1"),
    "QueryService/List": () => ({ records: [vec(1)], nextPageToken: "" }),
    "QueryService/Get": () => ({ record: vec(1) }),
    "DataService/Delete": () => undefined,
  });
  await user.click(await screen.findByRole("button", { name: "1" }));
  await screen.findByRole("region", { name: "Open record" });
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(calls("DataService/Delete")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Confirm delete" }));
  await waitFor(() => expect(calls("DataService/Delete")).toHaveLength(1));
  expect(calls("DataService/Delete")[0].body).toMatchObject({ id: "1", store: { store: "items" } });
});

test("Details shows the store, the schema and live record count", async () => {
  await renderStore("details", {
    "DefinitionService/DescribeStore": () => ({
      store: {
        name: "items",
        engine: "ENGINE_HNSW",
        vectorDimension: 2,
        vectorMetric: "METRIC_L2",
        schema: { fields: { color: { type: "FIELD_TYPE_STRING", required: true, values: [] } } },
      },
      recordCount: "7",
    }),
  });
  expect(await screen.findByText("color: string, required")).toBeInTheDocument();
  expect(screen.getByTestId("record-count")).toHaveTextContent("7");
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_INSERT", vec(9))));
  await waitFor(() => expect(screen.getByTestId("record-count")).toHaveTextContent("8"));
  act(() => FakeEventSource.instances[0].emit("change", change("CHANGE_KIND_DELETE", undefined, "9")));
  await waitFor(() => expect(screen.getByTestId("record-count")).toHaveTextContent("7"));
});

test("Details shows graph traits based on a sample", async () => {
  const node = (i: number) => ({ id: `n${i}`, vector: [], metadata: {}, directed: false, edges: [] });
  await renderStore("details", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_GRAPH", "25000"),
    "QueryService/List": (body) => {
      const n = Number((body as { pageToken?: string }).pageToken || "0");
      return { records: Array.from({ length: 1000 }, (_, i) => node(n * 1000 + i)), nextPageToken: String(n + 1) };
    },
  });
  expect(await screen.findByText("based on 10000 of 25000 records")).toBeInTheDocument();
  expect(calls("QueryService/List")).toHaveLength(10);
});

test("tabs follow the engine", async () => {
  await renderStore("details", { "DefinitionService/DescribeStore": describeStore("ENGINE_GRAPH_OLAP", "0"), "QueryService/List": () => ({ records: [], nextPageToken: "" }) });
  const nav = await screen.findByRole("navigation", { name: "Store tabs" });
  expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Details", "Records", "Search", "Graph", "Analytics"]);
});

test("a vector store has no graph tabs", async () => {
  await renderStore("details", { "DefinitionService/DescribeStore": describeStore("ENGINE_DISKANN", "0") });
  const nav = await screen.findByRole("navigation", { name: "Store tabs" });
  expect(within(nav).getAllByRole("link").map((a) => a.textContent)).toEqual(["Details", "Records", "Search"]);
});

test("a slow reload of the previous store does not replace the new store's description", async () => {
  let aCalls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/DescribeStore": (body) => {
      const name = (body as { store: { store: string } }).store.store;
      return { store: { name, engine: name === "a" ? "ENGINE_HNSW" : "ENGINE_GRAPH", vectorDimension: 2, vectorMetric: "METRIC_L2" }, recordCount: "0" };
    },
  });
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await inner(input, init);
    const body = typeof init?.body === "string" ? init.body : "";
    if (String(input).endsWith("DefinitionService/DescribeStore") && body.includes('"a"') && ++aCalls === 2) await gate;
    return res;
  });
  render(
    <MemoryRouter initialEntries={["/db/shop/a/details"]}>
      <SessionProvider>
        <LiveProvider>
          <Link to="/db/shop/b/details">to b</Link>
          <Routes>
            <Route path="/db/:database/:store/:tab?" element={<StorePage />} />
          </Routes>
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByRole("link", { name: "Records" });
  expect(screen.queryByRole("link", { name: "Graph" })).toBeNull();
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  act(() => FakeEventSource.instances[0].emit("ready", {}));
  await waitFor(() => expect(aCalls).toBe(2));
  await userEvent.setup().click(screen.getByText("to b"));
  await screen.findByRole("link", { name: "Graph" });
  release();
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getByRole("link", { name: "Graph" })).toBeInTheDocument();
});

test("turning Live back on reloads the page", async () => {
  let n = 0;
  const user = await renderStore("records", {
    "DefinitionService/DescribeStore": describeStore("ENGINE_HNSW", "1"),
    "QueryService/List": () => ({ records: [vec(++n)], nextPageToken: "" }),
  });
  await screen.findByRole("button", { name: "1" });
  await user.click(screen.getByLabelText("Live"));
  expect(calls("QueryService/List")).toHaveLength(1);
  await user.click(screen.getByLabelText("Live"));
  await screen.findByRole("button", { name: "2" });
});
