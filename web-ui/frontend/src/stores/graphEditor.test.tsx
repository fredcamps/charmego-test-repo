import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend, type Route as FakeRoute } from "../test/fakeBackend";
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
  render(
    <MemoryRouter initialEntries={["/db/shop/g/graph"]}>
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
  await screen.findByText(/^\d+ of \d+ nodes$/);
  return userEvent.setup();
}

const inspector = () => screen.getByRole("complementary", { name: "Inspector" });

async function addNodeAt(user: ReturnType<typeof userEvent.setup>, key: string) {
  await user.click(screen.getByRole("button", { name: "Add node" }));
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

test("connect adds an edge with the schema's min weight", async () => {
  const user = await renderEditor({}, { schema: { fields: {}, allowUnknown: true, edges: { minWeight: 2 } } });
  await user.click(screen.getByRole("button", { name: "Connect" }));
  act(() => props().onSelect("a"));
  act(() => props().onSelect("b"));
  await waitFor(() => expect(within(inspector()).getByLabelText("Weight")).toHaveValue("2"));
  expect(screen.getByText("1 unsaved change")).toBeInTheDocument();
  expect(props().edges).toEqual([expect.objectContaining({ source: "a", target: "b", weight: 2 })]);
});

test("Esc cancels a connect in progress", async () => {
  const user = await renderEditor({});
  await user.click(screen.getByRole("button", { name: "Connect" }));
  act(() => props().onSelect("a"));
  expect(screen.getByText(/pick the target/i)).toBeInTheDocument();
  await user.keyboard("{Escape}");
  expect(screen.queryByText(/pick the target/i)).not.toBeInTheDocument();
  act(() => props().onSelect("b"));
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
  await userEvent.setup().click(screen.getByRole("button", { name: "Connect" }));
  act(() => props().onSelect("b"));
  act(() => props().onSelect("z"));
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
  for (const name of ["Select", "Connect", "Add node", "Save", "Discard"])
    expect(screen.getByRole("button", { name })).toBeDisabled();
  expect(within(inspector()).getByRole("button", { name: "Delete node" })).toBeDisabled();
  expect(within(inspector()).getByRole("button", { name: "Add metadata" })).toBeDisabled();
  expect(props().onDeleteKey).toBeUndefined();
  await act(async () => done());
  await waitFor(() => expect(screen.queryByText(/Editing is paused/)).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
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
  for (const name of ["Select", "Connect", "Add node", "Re-layout", "Save", "Discard"])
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
