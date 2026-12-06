import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { DatabasePage } from "./DatabasePage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

const accessUsers = [
  { username: "alice", superuser: false, grants: [{ database: "shop", privilege: "PRIVILEGE_READ" }] },
  { username: "bob", superuser: false, grants: [] },
  { username: "carol", superuser: false, grants: [{ database: "*", privilege: "PRIVILEGE_WRITE" }] },
  { username: "root", superuser: true, grants: [] },
];

type Routes = Parameters<typeof installFakeBackend>[0];

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname}</p>;
}

async function renderPage(routes: Routes = {}, session = admin) {
  fake = installFakeBackend({
    session: () => session,
    "DefinitionService/ListStores": () => ({
      stores: [
        {
          name: "products",
          engine: "ENGINE_GRAPH",
          schema: { fields: { name: { type: "FIELD_TYPE_STRING", required: true } } },
        },
        { name: "vecs", engine: "ENGINE_HNSW" },
      ],
    }),
    "ControlService/ListUsers": () => ({ users: accessUsers }),
    "ControlService/Grant": () => ({}),
    "ControlService/Revoke": () => ({}),
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={["/databases/shop"]}>
      <SessionProvider>
        <LiveProvider>
          <Where />
          <Routes>
            <Route path="/databases/:name" element={<DatabasePage />} />
            <Route path="/databases" element={<p>list</p>} />
            <Route path="/db/:database/:store/:tab?" element={<p>store</p>} />
          </Routes>
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByText("products");
  return userEvent.setup();
}

const calls = (route: string) => fake.calls.filter((c) => c.route === route);
const row = (name: string) => screen.getByRole("cell", { name }).closest("tr")!;

test("shows the stores with engine and schema summary", async () => {
  await renderPage();
  expect(within(row("products")).getByText("graph")).toBeInTheDocument();
  expect(within(row("products")).getByText("name: string, required")).toBeInTheDocument();
  expect(within(row("vecs")).getByText("hnsw")).toBeInTheDocument();
  expect(within(row("vecs")).getByText("—")).toBeInTheDocument();
  expect(within(row("products")).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/db/shop/products");
  expect(within(row("vecs")).getByRole("link", { name: "Open" })).toHaveAttribute("href", "/db/shop/vecs");
});

test("New store opens the store form", async () => {
  const user = await renderPage({ "DefinitionService/CreateStore": () => ({ store: {} }) });
  const before = calls("DefinitionService/ListStores").length;
  await user.click(screen.getByRole("button", { name: "New store" }));
  await user.type(screen.getByLabelText("Store name"), "emb");
  await user.click(screen.getByRole("button", { name: "Create store" }));
  await waitFor(() => expect(calls("DefinitionService/CreateStore")).toHaveLength(1));
  await waitFor(() => expect(calls("DefinitionService/ListStores").length).toBeGreaterThan(before));
  await waitFor(() => expect(screen.queryByLabelText("Store name")).toBeNull());
});

test("drop store needs the typed name", async () => {
  const user = await renderPage({ "DefinitionService/DropStore": () => undefined });
  await user.click(within(row("products")).getByRole("button", { name: "Drop" }));
  const confirm = screen.getByRole("button", { name: "Drop store" });
  expect(confirm).toBeDisabled();
  await user.type(screen.getByLabelText("Type products to confirm"), "products");
  expect(confirm).toBeEnabled();
  await user.click(confirm);
  await waitFor(() => expect(calls("DefinitionService/DropStore")).toHaveLength(1));
  expect(calls("DefinitionService/DropStore")[0].body).toEqual({ store: { database: "shop", store: "products" } });
});

test("a refused drop shows PERMISSION_DENIED", async () => {
  const user = await renderPage({ "DefinitionService/DropStore": () => apiError(403, "PERMISSION_DENIED", "needs admin on shop") }, alice);
  await user.click(within(row("products")).getByRole("button", { name: "Drop" }));
  await user.type(screen.getByLabelText("Type products to confirm"), "products");
  await user.click(screen.getByRole("button", { name: "Drop store" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("PERMISSION_DENIED: needs admin on shop");
});

test("a refused drop stays through a ready reload", async () => {
  const user = await renderPage({ "DefinitionService/DropStore": () => apiError(403, "PERMISSION_DENIED", "needs admin on shop") }, alice);
  await user.click(within(row("products")).getByRole("button", { name: "Drop" }));
  await user.type(screen.getByLabelText("Type products to confirm"), "products");
  await user.click(screen.getByRole("button", { name: "Drop store" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("PERMISSION_DENIED");
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const before = calls("DefinitionService/ListStores").length;
  FakeEventSource.instances[0].emit("ready", {});
  await waitFor(() => expect(calls("DefinitionService/ListStores").length).toBeGreaterThan(before));
  expect(screen.getByRole("alert")).toHaveTextContent("PERMISSION_DENIED: needs admin on shop");
});

test("a superuser renames the database", async () => {
  const user = await renderPage({ "DefinitionService/RenameDatabase": () => undefined });
  await user.type(screen.getByLabelText("New name"), "store2");
  await user.click(screen.getByRole("button", { name: "Rename" }));
  await waitFor(() => expect(calls("DefinitionService/RenameDatabase")).toHaveLength(1));
  expect(calls("DefinitionService/RenameDatabase")[0].body).toEqual({ name: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/databases/store2"));
});

test("rename errors show inline", async () => {
  const msg = 'the default database "default" cannot be renamed';
  const user = await renderPage({ "DefinitionService/RenameDatabase": () => apiError(412, "FAILED_PRECONDITION", msg) });
  await user.type(screen.getByLabelText("New name"), "store2");
  await user.click(screen.getByRole("button", { name: "Rename" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(`FAILED_PRECONDITION: ${msg}`);
  expect(screen.getByTestId("where")).toHaveTextContent("/databases/shop");
});

test("a non-superuser sees no rename form", async () => {
  await renderPage({}, alice);
  expect(screen.queryByLabelText("New name")).toBeNull();
  expect(screen.queryByRole("heading", { name: "Access" })).toBeNull();
  expect(calls("ControlService/ListUsers")).toHaveLength(0);
  expect(screen.getByRole("button", { name: "New store" })).toBeInTheDocument();
  expect(within(row("products")).getByRole("button", { name: "Drop" })).toBeInTheDocument();
});

// The store form's coverage (it used to be driven from the sidebar).
async function openForm() {
  const user = await renderPage({ "DefinitionService/CreateStore": () => ({ store: {} }) });
  await user.click(screen.getByRole("button", { name: "New store" }));
  return user;
}

test("the store form hides dimension and metric for graph engines", async () => {
  const user = await openForm();
  await user.selectOptions(screen.getByLabelText("Engine"), "graph");
  expect(screen.queryByLabelText("Dimension")).toBeNull();
  expect(screen.queryByLabelText("Metric")).toBeNull();
  expect(screen.getByLabelText("Minimum weight")).toBeInTheDocument();
});

test("the store form sends dimension, metric and schema for diskann", async () => {
  const user = await openForm();
  await user.type(screen.getByLabelText("Store name"), "emb");
  await user.selectOptions(screen.getByLabelText("Engine"), "diskann");
  await user.type(screen.getByLabelText("Dimension"), "128");
  await user.selectOptions(screen.getByLabelText("Metric"), "cosine");
  expect(screen.queryByLabelText("Minimum weight")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Add field" }));
  await user.type(screen.getByLabelText("Field name 1"), "lang");
  await user.click(screen.getByRole("button", { name: "Create store" }));
  await waitFor(() => expect(calls("DefinitionService/CreateStore")).toHaveLength(1));
  expect(calls("DefinitionService/CreateStore")[0].body).toMatchObject({
    store: { database: "shop", store: "emb" },
    engine: "ENGINE_DISKANN",
    vectorDimension: 128,
    vectorMetric: "METRIC_COSINE",
    schema: { fields: { lang: { type: "FIELD_TYPE_STRING" } } },
  });
});

test("schema errors block the request", async () => {
  const user = await openForm();
  await user.type(screen.getByLabelText("Store name"), "x");
  await user.click(screen.getByRole("button", { name: "Add field" }));
  await user.click(screen.getByRole("button", { name: "Create store" }));
  expect(await screen.findByText("Field name must not be empty")).toBeInTheDocument();
  expect(calls("DefinitionService/CreateStore")).toHaveLength(0);
});

test("a server error is shown", async () => {
  const user = await renderPage({ "DefinitionService/CreateStore": () => apiError(409, "ALREADY_EXISTS", "store exists") });
  await user.click(screen.getByRole("button", { name: "New store" }));
  await user.type(screen.getByLabelText("Store name"), "products");
  await user.click(screen.getByRole("button", { name: "Create store" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("ALREADY_EXISTS: store exists")).toBeInTheDocument();
});

const accessRow = async (name: string) => (await screen.findByRole("cell", { name })).closest("tr")!;

test("lists users with their privilege on this database", async () => {
  await renderPage();
  expect(within(await accessRow("alice")).getByRole("combobox")).toHaveValue("read");
  expect(within(await accessRow("bob")).getByRole("combobox")).toHaveValue("none");
  const carol = await accessRow("carol");
  expect(within(carol).queryByRole("combobox")).toBeNull();
  expect(within(carol).getByText("write via all databases")).toBeInTheDocument();
  expect(screen.queryByRole("cell", { name: "root" })).toBeNull();
});

test("choosing a privilege grants it", async () => {
  const user = await renderPage();
  const bob = await accessRow("bob");
  const before = calls("ControlService/ListUsers").length;
  await user.selectOptions(within(bob).getByRole("combobox"), "write");
  await waitFor(() => expect(calls("ControlService/Grant")).toHaveLength(1));
  expect(calls("ControlService/Grant")[0].body).toEqual({ username: "bob", grant: { database: "shop", privilege: "PRIVILEGE_WRITE" } });
  await waitFor(() => expect(calls("ControlService/ListUsers").length).toBeGreaterThan(before));
});

test("choosing none revokes", async () => {
  const user = await renderPage();
  await user.selectOptions(within(await accessRow("alice")).getByRole("combobox"), "none");
  await waitFor(() => expect(calls("ControlService/Revoke")).toHaveLength(1));
  expect(calls("ControlService/Revoke")[0].body).toEqual({ username: "alice", database: "shop" });
});

test("a failed grant shows the server's value after the reload", async () => {
  let users = accessUsers;
  const user = await renderPage({
    "ControlService/Grant": () => {
      // Someone else gave bob read while the grant failed.
      users = users.map((u) => (u.username === "bob" ? { ...u, grants: [{ database: "shop", privilege: "PRIVILEGE_READ" }] } : u));
      return apiError(500, "INTERNAL", "internal error");
    },
    "ControlService/ListUsers": () => ({ users }),
  });
  const bob = await accessRow("bob");
  await user.selectOptions(within(bob).getByRole("combobox"), "write");
  expect(await screen.findByRole("alert")).toHaveTextContent("INTERNAL: internal error");
  await waitFor(() => expect(within(bob).getByRole("combobox")).toHaveValue("read"));
  expect(within(bob).getByRole("combobox")).toBeEnabled();
});

test("the select shows the pending level and is disabled while a grant is in flight", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const user = await renderPage({ "ControlService/Grant": () => held.then(() => ({})) });
  const bob = await accessRow("bob");
  await user.selectOptions(within(bob).getByRole("combobox"), "write");
  await waitFor(() => expect(calls("ControlService/Grant")).toHaveLength(1));
  expect(within(bob).getByRole("combobox")).toBeDisabled();
  expect(within(bob).getByRole("combobox")).toHaveValue("write");
  expect(within(await accessRow("alice")).getByRole("combobox")).toBeEnabled();
  release();
  await waitFor(() => expect(within(bob).getByRole("combobox")).toBeEnabled());
  expect(calls("ControlService/ListUsers")).toHaveLength(2);
});

test("a failed revoke shows its alert and the server's value", async () => {
  const user = await renderPage({ "ControlService/Revoke": () => apiError(500, "INTERNAL", "revoke failed") });
  const alice = await accessRow("alice");
  await user.selectOptions(within(alice).getByRole("combobox"), "none");
  expect(await screen.findByRole("alert")).toHaveTextContent("INTERNAL: revoke failed");
  await waitFor(() => expect(within(alice).getByRole("combobox")).toBeEnabled());
  expect(within(alice).getByRole("combobox")).toHaveValue("read");
});

test("a lost error survives reloads until the next choose", async () => {
  const user = await renderPage({
    "ControlService/Grant": (b) => ((b as { username: string }).username === "bob" ? apiError(500, "INTERNAL", "grant failed") : {}),
  });
  await user.selectOptions(within(await accessRow("bob")).getByRole("combobox"), "write");
  expect(await screen.findByRole("alert")).toHaveTextContent("INTERNAL: grant failed");
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const before = calls("ControlService/ListUsers").length;
  FakeEventSource.instances[0].emit("ready", {});
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_ACCESS_CHANGED", database: "shop" });
  await waitFor(() => expect(calls("ControlService/ListUsers").length).toBeGreaterThan(before));
  expect(screen.getByRole("alert")).toHaveTextContent("INTERNAL: grant failed");
  // A successful change for another user does not clear it either.
  const mid = calls("ControlService/ListUsers").length;
  await user.selectOptions(within(await accessRow("alice")).getByRole("combobox"), "none");
  await waitFor(() => expect(calls("ControlService/Revoke")).toHaveLength(1));
  await waitFor(() => expect(calls("ControlService/ListUsers").length).toBeGreaterThan(mid));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a user with a direct grant and a * grant shows the direct one in the select and the note", async () => {
  await renderPage({
    "ControlService/ListUsers": () => ({
      users: [
        {
          username: "carol2",
          superuser: false,
          grants: [
            { database: "shop", privilege: "PRIVILEGE_READ" },
            { database: "*", privilege: "PRIVILEGE_ADMIN" },
          ],
        },
      ],
    }),
  });
  const r = await accessRow("carol2");
  expect(within(r).getByRole("combobox")).toHaveValue("read");
  expect(within(r).getByText("admin via all databases")).toBeInTheDocument();
});

test("ACCESS_CHANGED reloads the users", async () => {
  await renderPage();
  await accessRow("alice");
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const before = calls("ControlService/ListUsers").length;
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_ACCESS_CHANGED", database: "shop" });
  await waitFor(() => expect(calls("ControlService/ListUsers").length).toBeGreaterThan(before));
});

test("DatabasePage follows a rename", async () => {
  await renderPage();
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/databases/store2"));
});

test("an open store-drop confirm does not survive a rename navigation", async () => {
  const user = await renderPage();
  await user.click(within(row("products")).getByRole("button", { name: "Drop" }));
  expect(screen.getByLabelText("Type products to confirm")).toBeInTheDocument();
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/databases/store2"));
  await screen.findByText("products");
  expect(screen.queryByLabelText("Type products to confirm")).toBeNull();
});

test("DatabasePage shows the deleted notice", async () => {
  await renderPage();
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_DROPPED", database: "shop" });
  expect(await screen.findByText("This database was deleted")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to databases" })).toHaveAttribute("href", "/databases");
  expect(screen.queryByRole("button", { name: "New store" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Access" })).toBeNull();
});
