import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { DatabasePage } from "./DatabasePage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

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
