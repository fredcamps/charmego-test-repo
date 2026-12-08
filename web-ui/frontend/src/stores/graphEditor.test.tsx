import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider, useParams } from "react-router-dom";
import { routes as appRoutes } from "../App";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend, type Route as FakeRoute } from "../test/fakeBackend";
import { create } from "@bufbuild/protobuf";
import { StoreInfoSchema, Engine } from "../gen/charmego/v1/charmego_pb";
import { GraphTab } from "./GraphTab";
import type { GraphViewProps } from "./GraphView";
import { StorePage } from "./StorePage";

// GraphView is replaced by a stub that exposes its props, so tests drive the canvas callbacks.
const view = vi.hoisted(() => ({ props: null as GraphViewProps | null }));
vi.mock("./GraphView", () => ({
  GraphView: (p: GraphViewProps) => {
    view.props = p;
    return <div data-testid="canvas" />;
  },
}));

let fake: FakeBackend;
beforeEach(() => {
  view.props = null;
});
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };
const rec = (id: string, to: string[] = [], metadata: Record<string, string> = {}) => ({
  id,
  vector: [],
  metadata,
  directed: true,
  edges: to.map((t) => ({ to: t, weight: 1 })),
});
const calls = (route: string) => fake.calls.filter((c) => c.route === route);
const props = () => view.props!;
const change = (kind: string, record: unknown, id = "") => ({ store: "g", kind, record, id, batchId: "1", timeUnixMs: "0" });
const emit = (name: string, data?: unknown) => act(() => FakeEventSource.instances[0].emit(name, data));
let router: ReturnType<typeof createMemoryRouter>;

async function renderEditor(
  routes: Record<string, FakeRoute>,
  opts: { schema?: unknown; session?: unknown } = {},
) {
  fake = installFakeBackend({
    session: () => opts.session ?? admin,
    "DefinitionService/DescribeStore": () => ({
      store: { name: "g", engine: "ENGINE_GRAPH", schema: opts.schema },
      recordCount: "2",
    }),
    "QueryService/List": () => ({ records: [rec("a"), rec("b")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "2" }),
    ...routes,
  });
  router = createMemoryRouter([{ path: "/db/:database/:store/:tab?", element: <StorePage /> }], {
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
  await screen.findByText(/^\d+ of \d+ nodes$/);
  return userEvent.setup();
}

const inspector = () => screen.getByRole("complementary", { name: "Inspector" });

async function addNodeAt(user: ReturnType<typeof userEvent.setup>, key: string) {
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  await user.type(screen.getByLabelText("New node key"), key);
  await user.click(screen.getByRole("button", { name: "Add" }));
}

test("adding a node and saving sends one batch", async () => {
  const user = await renderEditor({
    "DataService/Batch": () => ({}),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id, [], { name: "x" }) }),
  });
  await addNodeAt(user, "n1");
  expect(props().pending?.get("n1")).toEqual({ x: 10, y: 20 });
  expect(props().nodes.map((n) => n.id)).toContain("n1");
  expect(within(inspector()).getByRole("heading", { name: "Node n1" })).toBeInTheDocument();
  await user.click(within(inspector()).getByRole("button", { name: "Add metadata" }));
  await user.type(within(inspector()).getByLabelText("Metadata key 1"), "name");
  await user.type(within(inspector()).getByLabelText("Metadata value 1"), "x");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByText("1 unsaved change")).not.toBeInTheDocument());
  const batches = calls("DataService/Batch");
  expect(batches).toHaveLength(1);
  const ops = (batches[0].body as { operations: Record<string, { id: string; exists?: boolean; metadata?: unknown }>[] }).operations;
  expect(ops).toHaveLength(2);
  expect(ops[0].check).toMatchObject({ id: "n1" });
  expect(ops[0].check.exists ?? false).toBe(false);
  expect(ops[1].insert).toMatchObject({ id: "n1", metadata: { name: "x" } });
  await waitFor(() => expect(calls("QueryService/Get").map((c) => (c.body as { id: string }).id)).toContain("n1"));
});

test("no mode buttons", async () => {
  await renderEditor({});
  for (const name of ["Select", "Connect", "Add node"]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
  expect(props()).not.toHaveProperty("mode");
});

test("clicking blank canvas opens the key prompt", async () => {
  const user = await renderEditor({});
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  await user.type(screen.getByLabelText("New node key"), "n1{Enter}");
  expect(props().status?.get("n1")).toBe("new");
  expect(props().nodes.find((n) => n.id === "n1")).toMatchObject({ directed: true });
  expect(props().pending?.get("n1")).toEqual({ x: 10, y: 20 });
  expect(within(inspector()).getByRole("heading", { name: "Node n1" })).toBeInTheDocument();
  expect(within(inspector()).getByLabelText("Direction")).toHaveValue("directed");
});

test("a new canvas node is undirected when the schema says so", async () => {
  const user = await renderEditor({}, { schema: { fields: {}, allowUnknown: true, edges: { directed: false } } });
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  await user.type(screen.getByLabelText("New node key"), "n1{Enter}");
  expect(props().nodes.find((n) => n.id === "n1")).toMatchObject({ directed: false });
});

test("dragging from a node to another makes an edge", async () => {
  await renderEditor({}, { schema: { fields: {}, allowUnknown: true, edges: { minWeight: 2 } } });
  act(() => props().onConnect!("a", "b"));
  await waitFor(() => expect(within(inspector()).getByLabelText("Weight")).toHaveValue("2"));
  expect(within(inspector()).getByRole("heading", { name: "Edge a → b" })).toBeInTheDocument();
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "b", weight: 2 })]);
});

test("connect to itself does nothing", async () => {
  await renderEditor({});
  act(() => props().onConnect!("a", "a"));
  await settle();
  expect(props().edges).toEqual([]);
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Inspector" })).not.toBeInTheDocument();
});

test("clicking outside cancels", async () => {
  await renderEditor({});
  act(() => props().onSelect("a"));
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  expect(screen.getByLabelText("New node key")).toBeInTheDocument();
  const cancel = props().cancel;
  fireEvent.pointerDown(screen.getByRole("heading", { level: 1 }));
  expect(screen.queryByLabelText("New node key")).not.toBeInTheDocument();
  expect(screen.queryByRole("complementary", { name: "Inspector" })).not.toBeInTheDocument();
  // the canvas is told to drop an edge drag in progress
  expect(props().cancel).not.toBe(cancel);
});

test("clicking the inspector, the toolbar, the key prompt or the canvas is not outside", async () => {
  await renderEditor({});
  act(() => props().onSelect("a"));
  fireEvent.pointerDown(within(inspector()).getByRole("heading", { name: "Node a" }));
  expect(within(inspector()).getByRole("heading", { name: "Node a" })).toBeInTheDocument();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Re-layout" }));
  fireEvent.pointerDown(screen.getByRole("button", { name: "Search" }));
  fireEvent.pointerDown(screen.getByTestId("canvas"));
  expect(within(inspector()).getByRole("heading", { name: "Node a" })).toBeInTheDocument();
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  fireEvent.pointerDown(screen.getByLabelText("New node key"));
  expect(screen.getByLabelText("New node key")).toBeInTheDocument();
});

test("Esc cancels the key prompt", async () => {
  const user = await renderEditor({});
  act(() => props().onTapBackground!({ x: 10, y: 20 }));
  await user.type(screen.getByLabelText("New node key"), "n1");
  await user.keyboard("{Escape}");
  expect(screen.queryByLabelText("New node key")).not.toBeInTheDocument();
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
});

test("rewire by typing an unknown target checks it exists", async () => {
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": () => apiError(404, "NOT_FOUND", "no such record"),
  });
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const target = within(inspector()).getByLabelText("Target");
  await user.clear(target);
  await user.type(target, "zz");
  await user.click(within(inspector()).getByRole("button", { name: "Rewire" }));
  expect(await within(inspector()).findByText("No record zz")).toBeInTheDocument();
  expect(calls("QueryService/Get").map((c) => c.body)).toEqual([expect.objectContaining({ id: "zz" })]);
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(props().edges.map((e) => e.target)).toEqual(["b"]);
});

test("rewire to a node on the canvas needs no Get; pick target rewires by clicking", async () => {
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b"), rec("c"), rec("d")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "4" }),
  });
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const target = within(inspector()).getByLabelText("Target");
  await user.clear(target);
  await user.type(target, "c");
  await user.click(within(inspector()).getByRole("button", { name: "Rewire" }));
  await screen.findByText("1 unsaved change");
  expect(props().edges.map((e) => e.target)).toEqual(["c"]);
  expect(within(inspector()).getByLabelText("Target")).toHaveValue("c");
  await user.click(within(inspector()).getByRole("button", { name: "Pick target" }));
  act(() => props().onSelect("d"));
  await waitFor(() => expect(props().edges.map((e) => e.target)).toEqual(["d"]));
  expect(calls("QueryService/Get")).toHaveLength(0);
});

test("connecting to a node that is not loaded checks it with Get", async () => {
  await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["z"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
  });
  act(() => props().onConnect!("b", "z"));
  await screen.findByText("1 unsaved change");
  expect(calls("QueryService/Get").map((c) => c.body)).toEqual([expect.objectContaining({ id: "z" })]);
  expect(props().edges.map((e) => `${e.source}>${e.target}`).sort()).toEqual(["a>z", "b>z"]);
});

test("an edit made while a rewire waits for Get survives", async () => {
  let found!: () => void;
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": () => new Promise((resolve) => (found = () => resolve({ record: rec("zz") }))),
  });
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const target = within(inspector()).getByLabelText("Target");
  await user.clear(target);
  await user.type(target, "zz");
  await user.click(within(inspector()).getByRole("button", { name: "Rewire" }));
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(1));
  const weight = within(inspector()).getByLabelText("Weight");
  await user.clear(weight);
  await user.type(weight, "5");
  await waitFor(() => expect(props().edges).toEqual([expect.objectContaining({ target: "b", weight: 5 })]));
  await act(async () => found());
  await waitFor(() => expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "zz", weight: 5 })]));
  expect(within(inspector()).getByLabelText("Weight")).toHaveValue("5");
});

test("a rewire whose edge was removed while Get was pending is dropped", async () => {
  let found!: () => void;
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": () => new Promise((resolve) => (found = () => resolve({ record: rec("zz") }))),
  });
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const target = within(inspector()).getByLabelText("Target");
  await user.clear(target);
  await user.type(target, "zz");
  await user.click(within(inspector()).getByRole("button", { name: "Rewire" }));
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(1));
  act(() => props().onDeleteKey!());
  await act(async () => found());
  expect(await screen.findByText("Edge a → b not found")).toBeInTheDocument();
  expect(props().edges).toEqual([]);
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
});

test("editing controls are disabled while a save runs", async () => {
  let done!: () => void;
  const user = await renderEditor({
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
    "DataService/Batch": () => new Promise((resolve) => (done = () => resolve({}))),
  });
  act(() => props().onSelect("a"));
  await user.click(within(inspector()).getByRole("button", { name: "Delete node" }));
  act(() => props().onSelect("b"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/Editing is paused/);
  for (const name of ["Save", "Discard"]) expect(screen.getByRole("button", { name })).toBeDisabled();
  expect(within(inspector()).getByRole("button", { name: "Delete node" })).toBeDisabled();
  expect(within(inspector()).getByRole("button", { name: "Add metadata" })).toBeDisabled();
  expect(props().onDeleteKey).toBeUndefined();
  await act(async () => done());
  await waitFor(() => expect(screen.queryByText(/Editing is paused/)).not.toBeInTheDocument());
  expect(within(inspector()).getByRole("button", { name: "Add metadata" })).toBeEnabled();
});

test("delete key deletes the selection", async () => {
  await renderEditor({});
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  expect(props().status?.get("a")).toBe("deleted");
});

test("revert drops the change", async () => {
  const user = await renderEditor({});
  act(() => props().onSelect("a"));
  await user.click(within(inspector()).getByRole("button", { name: "Delete node" }));
  await screen.findByText("1 unsaved change");
  await user.click(within(inspector()).getByRole("button", { name: "Revert" }));
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(props().status?.size ?? 0).toBe(0);
});

test("discard asks first", async () => {
  const user = await renderEditor({});
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  const before = fake.calls.length;
  await user.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Confirm discard" }));
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(fake.calls.length).toBe(before);
});

test("schema problems disable Save", async () => {
  const user = await renderEditor({}, { schema: { fields: { name: { type: "FIELD_TYPE_STRING", required: true } }, allowUnknown: true } });
  await addNodeAt(user, "n1");
  // The required key is pre-filled in the inspector.
  expect(within(inspector()).getByLabelText("Metadata key 1")).toHaveValue("name");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  expect(screen.getAllByText(/n1: name is required/).length).toBeGreaterThan(0);
  await user.type(within(inspector()).getByLabelText("Metadata value 1"), "x");
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  expect(screen.queryByText(/name is required/)).not.toBeInTheDocument();
});

test("a conflict keeps pending changes", async () => {
  await renderEditor({
    "QueryService/Get": () => ({ record: rec("a", [], { changed: "yes" }) }),
    "DataService/Batch": () => ({}),
  });
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await userEvent.setup().click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("a changed since you loaded it; reload it or discard your change.")).toBeInTheDocument();
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(calls("DataService/Batch")).toHaveLength(0);
});

test("non-superuser still sees the editor; PERMISSION_DENIED shows in the save error", async () => {
  const user = await renderEditor(
    { "DataService/Batch": () => apiError(403, "PERMISSION_DENIED", "no write access") },
    { session: alice },
  );
  for (const name of ["Re-layout", "Save", "Discard"])
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
  await addNodeAt(user, "n1");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("PERMISSION_DENIED: no write access")).toBeInTheDocument();
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
});

test("Save is disabled with no pending changes; a used key is refused inline", async () => {
  const user = await renderEditor({});
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  await addNodeAt(user, "a");
  expect(screen.getByText("Key a is already used")).toBeInTheDocument();
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
});

const ids = (route: string) => calls(route).map((c) => (c.body as { id: string }).id);
const label = (id: string) => props().nodes.find((n) => n.id === id)?.label;
const edgeList = () => props().edges.map((e) => `${e.source}>${e.target}`);
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

const connect = (from: string, to: string) => act(() => props().onConnect!(from, to));

test("with nothing pending, live changes apply at once", async () => {
  await renderEditor({});
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", ["a"], { name: "B2" })));
  await waitFor(() => expect(label("b")).toBe("B2"));
  expect(edgeList()).toEqual(["b>a"]);
  expect(props().flash).toEqual(["b"]);
  expect(screen.queryByText(/on server/)).not.toBeInTheDocument();
  expect(screen.queryByText(/waiting/)).not.toBeInTheDocument();
});

test("live changes wait while edits are pending", async () => {
  await renderEditor({});
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", ["a"], { name: "B2" })));
  expect(await screen.findByText("1 update from the server is waiting")).toBeInTheDocument();
  await settle();
  expect(label("b")).toBe("b");
  expect(edgeList()).toEqual([]);
  expect(props().flash ?? []).not.toContain("b");
  emit("change", change("CHANGE_KIND_DELETE", undefined, "b"));
  expect(await screen.findByText("2 updates from the server are waiting")).toBeInTheDocument();
  expect(props().nodes.map((n) => n.id).sort()).toEqual(["a", "b"]);
});

test('touched records are still marked "changed on server"', async () => {
  const server = serverOf([rec("a"), rec("b")]);
  const user = await renderEditor(server.routes);
  connect("a", "b");
  await screen.findByText("1 unsaved change");
  server.put(rec("a", [], { name: "A2" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("a", [], { name: "A2" })));
  expect(await screen.findByText("a: changed on server")).toBeInTheDocument();
  expect(screen.getByText("1 update from the server is waiting")).toBeInTheDocument();
  expect(label("a")).toBe("a");
  expect(edgeList()).toEqual(["a>b"]);
  expect(props().flash ?? []).not.toContain("a");
  expect(within(inspector()).getByText("changed, changed on server")).toBeInTheDocument();
  // Revert drops the change and the mark; the waiting update is then read from the server.
  await user.click(within(inspector()).getByRole("button", { name: "Revert" }));
  expect(screen.queryByText(/on server/)).not.toBeInTheDocument();
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  await waitFor(() => expect(label("a")).toBe("A2"));
  expect(edgeList()).toEqual([]);
  expect(screen.queryByText(/waiting/)).not.toBeInTheDocument();
});

test('a live delete of a touched record marks it "deleted on server"', async () => {
  await renderEditor({});
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  emit("change", change("CHANGE_KIND_DELETE", undefined, "a"));
  expect(await screen.findByText("a: deleted on server")).toBeInTheDocument();
  expect(props().status?.get("a")).toBe("deleted");
});

test("ready waits too", async () => {
  let listed = [rec("a"), rec("b")];
  await renderEditor({
    "QueryService/List": () => ({ records: listed, nextPageToken: "" }),
    "QueryService/Count": () => ({ count: String(listed.length) }),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
  });
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  listed = [rec("a"), rec("b"), rec("c")];
  emit("ready");
  expect(await screen.findByText("1 update from the server is waiting")).toBeInTheDocument();
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B2" })));
  expect(await screen.findByText("2 updates from the server are waiting")).toBeInTheDocument();
  await settle();
  expect(calls("QueryService/List")).toHaveLength(1);
  expect(calls("QueryService/Get")).toHaveLength(0);
  expect(screen.getByText("2 of 2 nodes")).toBeInTheDocument();
  expect(props().nodes.map((n) => n.id).sort()).toEqual(["a", "b"]);
  expect(props().status?.get("a")).toBe("deleted");
});

// A fake server holding records: List, Count and Get read it; Batch applies deletes and inserts.
function serverOf(initial: ReturnType<typeof rec>[]) {
  const data = new Map(initial.map((r) => [r.id, r]));
  const id = (b: unknown) => (b as { id: string }).id;
  const routes: Record<string, FakeRoute> = {
    "QueryService/List": () => ({ records: [...data.values()], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: String(data.size) }),
    "QueryService/Get": (b) => (data.has(id(b)) ? { record: data.get(id(b)) } : apiError(404, "NOT_FOUND", "no such record")),
    "DataService/Batch": (b) => {
      for (const op of (b as { operations: { delete?: string; insert?: ReturnType<typeof rec> }[] }).operations) {
        if (op.delete) data.delete(op.delete);
        if (op.insert) data.set(op.insert.id, op.insert);
      }
      return {};
    },
  };
  return { routes, put: (r: ReturnType<typeof rec>) => data.set(r.id, r), remove: (k: string) => data.delete(k) };
}

// Deletes a (one unsaved change) on a server holding the given records.
async function frozen(
  initial = [rec("a"), rec("b")],
  routes: Record<string, FakeRoute> = {},
  server = serverOf(initial),
) {
  const user = await renderEditor({ ...server.routes, ...routes });
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  return { user, server, relayout: props().relayout };
}

async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument());
  await settle();
}

const nodeIds = () => props().nodes.map((n) => n.id).sort();

test("after Save the waiting updates are applied once", async () => {
  const { user, server, relayout } = await frozen();
  server.put(rec("b", [], { name: "B2" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B2" })));
  await screen.findByText("1 update from the server is waiting");
  expect(label("b")).toBe("b");
  await save(user);
  expect(label("b")).toBe("B2");
  expect(calls("DataService/Batch")).toHaveLength(1);
  // The loaded records are read again with Get; the first page is not listed again.
  expect(calls("QueryService/List")).toHaveLength(1);
  expect(ids("QueryService/Get").sort()).toEqual(["a", "b"]);
  expect(screen.queryByText(/waiting/)).not.toBeInTheDocument();
  expect(nodeIds()).toEqual(["b"]);
  // The reload places new nodes; it does not re-run the layout.
  expect(props().relayout).toBe(relayout);
});

test("a live change that arrives while the post-Save re-read runs is kept", async () => {
  let gets = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const server = serverOf([rec("a"), rec("b")]);
  const get = server.routes["QueryService/Get"];
  // The Save pre-check's Get answers at once; the re-read's Gets wait for the gate.
  const { user } = await frozen(
    [],
    {
      "QueryService/Get": (b) => {
        const res = get(b);
        return ++gets === 1 ? res : gate.then(() => res);
      },
    },
    server,
  );
  server.put(rec("b", [], { name: "B2" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B2" })));
  await screen.findByText("1 update from the server is waiting");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(ids("QueryService/Get")).toEqual(["a", "b"]));
  server.put(rec("b", [], { name: "B3" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B3" })));
  await waitFor(() => expect(label("b")).toBe("B3"));
  await act(async () => release());
  await settle();
  expect(label("b")).toBe("B3");
});

test("after Discard the same reload happens", async () => {
  const { user, server, relayout } = await frozen();
  server.put(rec("b", [], { name: "B2" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B2" })));
  await screen.findByText("1 update from the server is waiting");
  await user.click(screen.getByRole("button", { name: "Discard" }));
  await user.click(screen.getByRole("button", { name: "Confirm discard" }));
  await waitFor(() => expect(label("b")).toBe("B2"));
  await settle();
  expect(calls("QueryService/List")).toHaveLength(1);
  expect(ids("QueryService/Get").sort()).toEqual(["a", "b"]);
  expect(screen.queryByText(/waiting/)).not.toBeInTheDocument();
  expect(nodeIds()).toEqual(["a", "b"]);
  expect(props().status?.size ?? 0).toBe(0);
  expect(props().relayout).toBe(relayout);
});

test("after Save, a node added by Expand is still on the canvas", async () => {
  const server = serverOf([rec("a"), rec("b", ["z"]), rec("z")]);
  // z is not on the first page: it comes in by expanding b.
  const user = await renderEditor({
    ...server.routes,
    "QueryService/List": () => ({ records: [rec("a"), rec("b", ["z"])], nextPageToken: "" }),
  });
  expect(props().nodes.find((n) => n.id === "z")?.loaded).toBe(false);
  act(() => props().onSelect("b"));
  await user.click(screen.getByRole("button", { name: "Expand" }));
  await waitFor(() => expect(props().nodes.find((n) => n.id === "z")?.loaded).toBe(true));
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  server.put(rec("b", ["z"], { name: "B2" }));
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", ["z"], { name: "B2" })));
  await screen.findByText("1 update from the server is waiting");
  await save(user);
  expect(label("b")).toBe("B2");
  expect(nodeIds()).toEqual(["b", "z"]);
  expect(props().nodes.find((n) => n.id === "z")?.loaded).toBe(true);
  expect(calls("QueryService/List")).toHaveLength(1);
});

test("a record inserted live while frozen appears after Save", async () => {
  const { user, server } = await frozen();
  server.put(rec("c", ["b"]));
  emit("change", change("CHANGE_KIND_INSERT", rec("c", ["b"])));
  await screen.findByText("1 update from the server is waiting");
  expect(nodeIds()).toEqual(["a", "b"]);
  await save(user);
  expect(nodeIds()).toEqual(["b", "c"]);
  expect(edgeList()).toEqual(["c>b"]);
  expect(ids("QueryService/Get")).not.toContain("c");
});

test("a record deleted on the server while frozen is gone after Save", async () => {
  const { user, server } = await frozen([rec("a"), rec("b"), rec("c")], { "QueryService/Count": () => ({ count: "3" }) });
  server.remove("c");
  emit("change", change("CHANGE_KIND_DELETE", undefined, "c"));
  await screen.findByText("1 update from the server is waiting");
  expect(nodeIds()).toEqual(["a", "b", "c"]);
  await save(user);
  expect(nodeIds()).toEqual(["b"]);
});

test("with a waiting ready, the first-page reload is used", async () => {
  const { user, server, relayout } = await frozen();
  server.put(rec("b", [], { name: "B2" }));
  server.put(rec("c", []));
  emit("ready");
  emit("change", change("CHANGE_KIND_UPDATE", rec("b", [], { name: "B2" })));
  await screen.findByText("2 updates from the server are waiting");
  await save(user);
  expect(calls("QueryService/List")).toHaveLength(2);
  // Only the pre-check reads a record; the reload lists the first page.
  expect(ids("QueryService/Get")).toEqual(["a"]);
  expect(nodeIds()).toEqual(["b", "c"]);
  expect(label("b")).toBe("B2");
  expect(screen.getByText("2 of 2 nodes")).toBeInTheDocument();
  expect(screen.queryByText(/waiting/)).not.toBeInTheDocument();
  expect(props().relayout).toBe(relayout);
});

test("a ready while edits are pending waits; Save's pre-check still catches a record gone on the server", async () => {
  const user = await renderEditor({
    "QueryService/Get": () => apiError(404, "NOT_FOUND", "no such record"),
  });
  connect("a", "b");
  await screen.findByText("1 unsaved change");
  emit("ready");
  await screen.findByText("1 update from the server is waiting");
  expect(edgeList()).toEqual(["a>b"]);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("a changed since you loaded it; reload it or discard your change.")).toBeInTheDocument();
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(screen.getByText("1 update from the server is waiting")).toBeInTheDocument();
  expect(calls("DataService/Batch")).toHaveLength(0);
});

const LEAVE = "You have unsaved graph changes. Leave and lose them?";

test("leaving with unsaved changes asks", async () => {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/ListDatabases": () => ({ names: [] }),
    "DefinitionService/DescribeStore": () => ({ store: { name: "g", engine: "ENGINE_GRAPH" }, recordCount: "2" }),
    "QueryService/List": () => ({ records: [rec("a"), rec("b")], nextPageToken: "" }),
    "QueryService/Count": () => ({ count: "2" }),
  });
  const app = createMemoryRouter(appRoutes, { initialEntries: ["/db/shop/g/graph"] });
  render(<RouterProvider router={app} />);
  await screen.findByText("2 of 2 nodes");
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  const user = userEvent.setup();
  await user.click(screen.getByRole("link", { name: "Records" }));
  expect(await screen.findByText(LEAVE)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Stay" }));
  expect(screen.queryByText(LEAVE)).not.toBeInTheDocument();
  expect(app.state.location.pathname).toBe("/db/shop/g/graph");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  await user.click(screen.getByRole("link", { name: "Records" }));
  await user.click(await screen.findByRole("button", { name: "Leave" }));
  await waitFor(() => expect(app.state.location.pathname).toBe("/db/shop/g/records"));
  expect(await screen.findByText("Records", { selector: "[aria-current=page]" })).toBeInTheDocument();
});

test("leaving without unsaved changes does not ask", async () => {
  const user = await renderEditor({});
  await user.click(screen.getByRole("link", { name: "Records" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/db/shop/g/records"));
  expect(screen.queryByText(LEAVE)).not.toBeInTheDocument();
});

test("beforeunload is prevented only while changes are pending", async () => {
  const user = await renderEditor({});
  const unload = () => {
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  expect(unload()).toBe(false);
  act(() => props().onSelect("a"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  expect(unload()).toBe(true);
  await user.click(screen.getByRole("button", { name: "Discard" }));
  await user.click(screen.getByRole("button", { name: "Confirm discard" }));
  expect(unload()).toBe(false);
});

// GraphTab kept mounted across stores, as a route element that only changes its params.
const infos = new Map<string, ReturnType<typeof storeInfo>>();
function storeInfo(name: string) {
  return create(StoreInfoSchema, { name, engine: Engine.GRAPH });
}
function Host() {
  const { store = "" } = useParams();
  if (!infos.has(store)) infos.set(store, storeInfo(store));
  return <GraphTab database="shop" store={store} info={infos.get(store)!} />;
}

test("a save still running when the store changes leaves the new store alone", async () => {
  let done!: () => void;
  const of = (b: unknown) => (b as { store: { store: string } }).store.store;
  fake = installFakeBackend({
    session: () => admin,
    "QueryService/List": (b) => ({ records: of(b) === "g" ? [rec("a"), rec("b")] : [rec("x")], nextPageToken: "" }),
    "QueryService/Count": (b) => ({ count: of(b) === "g" ? "2" : "1" }),
    "QueryService/Get": (b) => ({ record: rec((b as { id: string }).id) }),
    "DataService/Batch": () => new Promise((resolve) => (done = () => resolve({}))),
  });
  const host = createMemoryRouter([{ path: "/s/:store", element: <Host /> }], { initialEntries: ["/s/g"] });
  render(
    <SessionProvider>
      <LiveProvider>
        <RouterProvider router={host} />
      </LiveProvider>
    </SessionProvider>,
  );
  await screen.findByText("2 of 2 nodes");
  const user = userEvent.setup();
  await addNodeAt(user, "n1");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText(/Editing is paused/);
  await waitFor(() => expect(calls("DataService/Batch")).toHaveLength(1));
  await act(async () => void host.navigate("/s/h"));
  await user.click(await screen.findByRole("button", { name: "Leave" }));
  await screen.findByText("1 of 1 nodes");
  expect(screen.queryByText(/Editing is paused/)).not.toBeInTheDocument();
  await act(async () => done());
  await settle();
  expect(props().nodes.map((n) => n.id)).toEqual(["x"]);
  expect(ids("QueryService/Get")).toEqual([]);
  expect(screen.queryByText(/Editing is paused/)).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("a typed rewire whose Get is still pending is dropped by Discard", async () => {
  let found!: () => void;
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": () => new Promise((resolve) => (found = () => resolve({ record: rec("zz") }))),
  });
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const weight = within(inspector()).getByLabelText("Weight");
  await user.clear(weight);
  await user.type(weight, "5");
  await screen.findByText("1 unsaved change");
  const target = within(inspector()).getByLabelText("Target");
  await user.clear(target);
  await user.type(target, "zz");
  await user.click(within(inspector()).getByRole("button", { name: "Rewire" }));
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(1));
  await user.click(screen.getByRole("button", { name: "Discard" }));
  await user.click(screen.getByRole("button", { name: "Confirm discard" }));
  await act(async () => found());
  await settle();
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "b", weight: 1 })]);
});

test("a connect whose Get is still pending is dropped by Discard", async () => {
  let found!: () => void;
  const user = await renderEditor({
    "QueryService/List": () => ({ records: [rec("a", ["z"]), rec("b")], nextPageToken: "" }),
    "QueryService/Get": () => new Promise((resolve) => (found = () => resolve({ record: rec("z") }))),
  });
  act(() => props().onSelect("b"));
  act(() => props().onDeleteKey!());
  await screen.findByText("1 unsaved change");
  connect("a", "z");
  await waitFor(() => expect(calls("QueryService/Get")).toHaveLength(1));
  await user.click(screen.getByRole("button", { name: "Discard" }));
  await user.click(screen.getByRole("button", { name: "Confirm discard" }));
  await act(async () => found());
  await settle();
  expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  expect(edgeList()).toEqual(["a>z"]);
});

// a and b undirected, mirrored: one undirected edge a–b that a lists.
const urec = (id: string, to: string[] = []) => ({ ...rec(id, to), directed: false });
const undirectedPair = { "QueryService/List": () => ({ records: [urec("a", ["b"]), urec("b", ["a"])], nextPageToken: "" }) };
const uab = "u\u0000a\u0000b";

test("edge inspector changes the source node's direction", async () => {
  const user = await renderEditor(undirectedPair);
  act(() => props().onTapEdge!(uab));
  const direction = within(inspector()).getByLabelText("Direction");
  expect(direction).toHaveValue("undirected");
  expect(within(inspector()).getByText("Changes every edge of a.")).toBeInTheDocument();
  await user.selectOptions(direction, "directed");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "b", directed: true })]);
  expect(props().status?.get("a")).toBe("changed");
  expect(props().status?.has("b")).toBe(false);
  // The inspector follows the edge, whose ID changed with its direction.
  expect(within(inspector()).getByRole("heading", { name: "Edge a → b" })).toBeInTheDocument();
  expect(within(inspector()).getByLabelText("Direction")).toHaveValue("directed");
});

test("direction is disabled when the schema fixes it", async () => {
  await renderEditor(
    { "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }) },
    { schema: { fields: {}, allowUnknown: true, edges: { directed: true } } },
  );
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  expect(within(inspector()).getByLabelText("Direction")).toBeDisabled();
  act(() => props().onSelect("a"));
  expect(within(inspector()).getByLabelText("Direction")).toBeDisabled();
});

test("the node inspector's direction applies to loaded nodes too", async () => {
  const user = await renderEditor(undirectedPair);
  act(() => props().onSelect("b"));
  expect(within(inspector()).getByText("Changes every edge of b.")).toBeInTheDocument();
  await user.selectOptions(within(inspector()).getByLabelText("Direction"), "directed");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(props().status?.get("b")).toBe("changed");
});

test("clicking an edge offers direction, weight and remove", async () => {
  await renderEditor(undirectedPair);
  act(() => props().onTapEdge!(uab));
  expect(within(inspector()).getByRole("combobox", { name: "Direction" })).toBeInTheDocument();
  expect(within(inspector()).getByLabelText("Weight")).toBeInTheDocument();
  expect(within(inspector()).getByRole("button", { name: "Remove edge" })).toBeInTheDocument();
});

test("edge weight edit", async () => {
  const user = await renderEditor(undirectedPair);
  act(() => props().onTapEdge!(uab));
  const weight = within(inspector()).getByLabelText("Weight");
  await user.clear(weight);
  await user.type(weight, "3");
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "b", weight: 3 })]);
  expect(props().status?.get("a")).toBe("changed");
});

test("remove edge", async () => {
  const user = await renderEditor(undirectedPair);
  act(() => props().onTapEdge!(uab));
  await user.click(within(inspector()).getByRole("button", { name: "Remove edge" }));
  expect(props().edges).toEqual([]);
  expect(screen.queryByRole("complementary", { name: "Inspector" })).not.toBeInTheDocument();
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
});

test("weight outside the schema range disables Save", async () => {
  const user = await renderEditor(
    { "QueryService/List": () => ({ records: [rec("a", ["b"]), rec("b")], nextPageToken: "" }) },
    { schema: { fields: {}, allowUnknown: true, edges: { maxWeight: 5 } } },
  );
  act(() => props().onTapEdge!("d\u0000a\u0000b"));
  const weight = within(inspector()).getByLabelText("Weight");
  await user.clear(weight);
  await user.type(weight, "9");
  expect(screen.getAllByText('a: edge to "b": weight 9 is outside the schema range').length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  await user.clear(weight);
  await user.type(weight, "4");
  expect(screen.queryByText(/outside the schema range/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});
