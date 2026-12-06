import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { CatalogKind } from "../gen/charmego/v1/charmego_pb";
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


test("lists databases and store links", async () => {
  await renderList();
  const link = await screen.findByRole("link", { name: "products" });
  expect(link).toHaveAttribute("href", "/db/shop/products");
});

test("the sidebar heading links to /databases", async () => {
  await renderList();
  expect(screen.getByRole("link", { name: "Databases" })).toHaveAttribute("href", "/databases");
});

test("the sidebar has no create or drop controls", async () => {
  await renderList();
  await screen.findByRole("link", { name: "products" });
  expect(screen.queryByLabelText("New database name")).toBeNull();
  expect(screen.queryByRole("button", { name: /Drop/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /New store/ })).toBeNull();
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

test("a failed ListStores is shown while the databases still render", async () => {
  await renderList({ "DefinitionService/ListStores": () => apiError(403, "PERMISSION_DENIED", "no access to shop") });
  expect(await screen.findByRole("alert")).toHaveTextContent("PERMISSION_DENIED: no access to shop");
  expect(screen.getByText("shop")).toBeInTheDocument();
});
