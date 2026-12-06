import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { DatabasesPage } from "./DatabasesPage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

type Routes = Parameters<typeof installFakeBackend>[0];

const aliceAdmin = { users: [{ username: "alice", superuser: false, grants: [{ database: "shop", privilege: "PRIVILEGE_ADMIN" }] }] };

async function renderPage(routes: Routes = {}, session = admin, dbs: () => string[] = () => ["crm", "shop"]) {
  fake = installFakeBackend({
    session: () => session,
    "DefinitionService/ListDatabases": () => ({ names: dbs() }),
    "DefinitionService/ListStores": (body) => {
      const database = (body as { database: string }).database;
      return {
        stores: database === "shop" ? [{ name: "products", engine: "ENGINE_GRAPH" }, { name: "emb", engine: "ENGINE_DISKANN" }] : [],
      };
    },
    "ControlService/ListUsers": () => aliceAdmin,
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={["/databases"]}>
      <SessionProvider>
        <LiveProvider>
          <Routes>
            <Route path="/databases" element={<DatabasesPage />} />
          </Routes>
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByText(dbs()[0]);
  return userEvent.setup();
}

const calls = (route: string) => fake.calls.filter((c) => c.route === route);
const row = (name: string) => screen.getByRole("cell", { name }).closest("tr")!;

test("lists each database with its store count and access summary", async () => {
  await renderPage();
  await waitFor(() => expect(within(row("shop")).getByText("alice (admin)")).toBeInTheDocument());
  expect(within(row("shop")).getByText("2")).toBeInTheDocument();
  expect(within(row("crm")).getByText("0")).toBeInTheDocument();
  expect(within(row("crm")).getByText("—")).toBeInTheDocument();
});

test("links encode database names", async () => {
  await renderPage({}, admin, () => ["Shop_1-a"]);
  expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute("href", "/databases/Shop_1-a");
});

test("a superuser creates a database", async () => {
  const user = await renderPage({ "DefinitionService/CreateDatabase": () => undefined });
  const before = calls("DefinitionService/ListDatabases").length;
  await user.click(screen.getByRole("button", { name: "+ New database" }));
  await user.type(screen.getByLabelText("New database name"), "crm");
  await user.click(screen.getByRole("button", { name: "Create database" }));
  await waitFor(() => expect(calls("DefinitionService/CreateDatabase")).toHaveLength(1));
  expect(calls("DefinitionService/CreateDatabase")[0].body).toEqual({ name: "crm" });
  await waitFor(() => expect(calls("DefinitionService/ListDatabases").length).toBeGreaterThan(before));
});

test("delete needs the typed name", async () => {
  const user = await renderPage({ "DefinitionService/DropDatabase": () => undefined });
  await user.click(within(row("shop")).getByRole("button", { name: "Delete" }));
  const confirm = screen.getByRole("button", { name: "Delete database" });
  expect(confirm).toBeDisabled();
  await user.type(screen.getByLabelText("Type shop to confirm"), "sho");
  expect(confirm).toBeDisabled();
  await user.type(screen.getByLabelText("Type shop to confirm"), "p");
  expect(confirm).toBeEnabled();
  await user.click(confirm);
  await waitFor(() => expect(calls("DefinitionService/DropDatabase")).toHaveLength(1));
  expect(calls("DefinitionService/DropDatabase")[0].body).toEqual({ name: "shop" });
});

test("a non-superuser sees no create, delete or access", async () => {
  await renderPage({}, alice);
  expect(screen.queryByRole("button", { name: "+ New database" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  expect(screen.queryByRole("columnheader", { name: "Access" })).toBeNull();
  expect(calls("ControlService/ListUsers")).toHaveLength(0);
});

test.each(["CATALOG_KIND_DATABASE_CREATED", "CATALOG_KIND_DATABASE_DROPPED", "CATALOG_KIND_DATABASE_RENAMED"])(
  "catalog event %s reloads the list",
  async (kind) => {
    await renderPage();
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const before = calls("DefinitionService/ListDatabases").length;
    FakeEventSource.instances[0].emit("catalog", { kind, database: "crm" });
    await waitFor(() => expect(calls("DefinitionService/ListDatabases").length).toBeGreaterThan(before));
  },
);

test("errors show inline", async () => {
  const user = await renderPage({ "DefinitionService/CreateDatabase": () => apiError(409, "ALREADY_EXISTS", 'database "crm"') });
  await user.click(screen.getByRole("button", { name: "+ New database" }));
  await user.type(screen.getByLabelText("New database name"), "crm");
  await user.click(screen.getByRole("button", { name: "Create database" }));
  expect(await screen.findByRole("alert")).toHaveTextContent('ALREADY_EXISTS: database "crm"');
});

test("a failed ListUsers still renders the table with an empty Access column", async () => {
  await renderPage({ "ControlService/ListUsers": () => apiError(500, "INTERNAL", "users unavailable") });
  expect(await screen.findByRole("alert")).toHaveTextContent("INTERNAL: users unavailable");
  expect(within(row("shop")).getByText("2")).toBeInTheDocument();
  expect(within(row("shop")).getAllByText("—")).toHaveLength(1);
  expect(within(row("crm")).getByText("0")).toBeInTheDocument();
});
