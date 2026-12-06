import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { CatalogKind, Engine, Metric } from "../gen/charmego/v1/charmego_pb";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { DatabaseList } from "./DatabaseList";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

type Routes = Parameters<typeof installFakeBackend>[0];

async function renderList(routes: Routes = {}, session = admin, dbs: () => string[] = () => ["shop"]) {
  fake = installFakeBackend({
    session: () => session,
    "DefinitionService/ListDatabases": () => ({ names: dbs() }),
    "DefinitionService/ListStores": () => ({ stores: [{ name: "products", engine: "ENGINE_GRAPH" }] }),
    ...routes,
  });
  render(
    <MemoryRouter>
      <SessionProvider>
        <LiveProvider>
          <DatabaseList />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByText("shop");
  return userEvent.setup();
}

const calls = (route: string) => fake.calls.filter((c) => c.route === route);

test("lists databases and store links", async () => {
  await renderList();
  const link = await screen.findByRole("link", { name: "products" });
  expect(link).toHaveAttribute("href", "/db/shop/products");
});

test("a superuser creates a database", async () => {
  const user = await renderList({ "DefinitionService/CreateDatabase": () => undefined });
  await user.type(screen.getByLabelText("New database name"), "crm");
  await user.click(screen.getByRole("button", { name: "Create database" }));
  await waitFor(() => expect(calls("DefinitionService/CreateDatabase")).toHaveLength(1));
  expect(calls("DefinitionService/CreateDatabase")[0].body).toEqual({ name: "crm" });
});

test("a non-superuser cannot create or drop databases", async () => {
  await renderList({}, alice);
  expect(screen.queryByLabelText("New database name")).toBeNull();
  expect(screen.queryByRole("button", { name: /Drop database/ })).toBeNull();
});

test("a DATABASE_CREATED catalog event refreshes the list", async () => {
  let names = ["shop"];
  await renderList({}, admin, () => names);
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  names = ["shop", "crm"];
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_CREATED", database: "crm" });
  expect(await screen.findByText("crm")).toBeInTheDocument();
  expect(CatalogKind.DATABASE_CREATED).toBe(3);
});

test("a DATABASE_RENAMED catalog event refreshes the list", async () => {
  let names = ["shop"];
  await renderList({}, admin, () => names);
  await screen.findByText("shop");
  names = ["store2"];
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  expect(await screen.findByText("store2")).toBeInTheDocument();
});

test("ACCESS_CHANGED reloads too", async () => {
  let names = ["shop", "crm"];
  await renderList({}, alice, () => names);
  await screen.findByText("crm");
  names = ["shop"];
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_ACCESS_CHANGED", database: "crm" });
  await waitFor(() => expect(screen.queryByText("crm")).toBeNull());
});

test("dropping a database needs its name typed", async () => {
  const user = await renderList({ "DefinitionService/DropDatabase": () => undefined });
  await user.click(screen.getByRole("button", { name: "Drop database shop" }));
  const confirm = screen.getByRole("button", { name: "Confirm drop" });
  expect(confirm).toBeDisabled();
  await user.type(screen.getByLabelText("Type the database name to confirm"), "shop");
  await user.click(confirm);
  await waitFor(() => expect(calls("DefinitionService/DropDatabase")).toHaveLength(1));
  expect(calls("DefinitionService/DropDatabase")[0].body).toEqual({ name: "shop" });
});

test("dropping a store asks for confirmation", async () => {
  const user = await renderList({ "DefinitionService/DropStore": () => undefined });
  await user.click(await screen.findByRole("button", { name: "Drop store products" }));
  expect(calls("DefinitionService/DropStore")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Confirm drop" }));
  await waitFor(() => expect(calls("DefinitionService/DropStore")).toHaveLength(1));
  expect(calls("DefinitionService/DropStore")[0].body).toEqual({ store: { database: "shop", store: "products" } });
});

async function openForm() {
  const user = await renderList({ "DefinitionService/CreateStore": () => ({ store: {} }) });
  await user.click(await screen.findByRole("button", { name: "New store in shop" }));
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
  expect(Engine.DISKANN).toBe(4);
  expect(Metric.COSINE).toBe(2);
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
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/ListDatabases": () => ({ names: ["shop"] }),
    "DefinitionService/ListStores": () => ({ stores: [] }),
    "DefinitionService/CreateStore": () => apiError(409, "ALREADY_EXISTS", "store exists"),
  });
  render(
    <MemoryRouter>
      <SessionProvider>
        <LiveProvider>
          <DatabaseList />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New store in shop" }));
  await user.type(screen.getByLabelText("Store name"), "products");
  await user.click(screen.getByRole("button", { name: "Create store" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("ALREADY_EXISTS: store exists")).toBeInTheDocument();
});

test("a failed ListStores is shown while the databases still render", async () => {
  await renderList({ "DefinitionService/ListStores": () => apiError(403, "PERMISSION_DENIED", "no access to shop") });
  expect(await screen.findByRole("alert")).toHaveTextContent("PERMISSION_DENIED: no access to shop");
  expect(screen.getByText("shop")).toBeInTheDocument();
});
