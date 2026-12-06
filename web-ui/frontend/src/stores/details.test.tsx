import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
type Routes_ = Parameters<typeof installFakeBackend>[0];
const calls = (route: string) => fake.calls.filter((c) => c.route === route);

const schemaA = { fields: { color: { type: "FIELD_TYPE_STRING", required: true, values: [] } } };

function describeWith(schema?: unknown, engine = "ENGINE_HNSW") {
  return () => ({
    store: { name: "products", engine, vectorDimension: 2, vectorMetric: "METRIC_L2", ...(schema ? { schema } : {}) },
    recordCount: "3",
  });
}

async function renderDetails(routes: Routes_) {
  fake = installFakeBackend({ session: () => admin, ...routes });
  render(
    <MemoryRouter initialEntries={["/db/shop/products/details"]}>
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

test("Edit schema opens the editor filled with the current schema", async () => {
  const user = await renderDetails({ "DefinitionService/DescribeStore": describeWith(schemaA) });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  expect(screen.getByLabelText("Field name 1")).toHaveValue("color");
  expect(screen.getByLabelText("Field required 1")).toBeChecked();
  expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Field name 1")).toBeNull();
});

test("Save sends AlterStoreSchema and shows the new schema", async () => {
  let current: unknown = undefined;
  const user = await renderDetails({
    "DefinitionService/DescribeStore": () => describeWith(current)(),
    "DefinitionService/AlterStoreSchema": (body) => {
      current = (body as { schema: unknown }).schema;
      return { store: { name: "products" } };
    },
  });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  await user.click(screen.getByRole("button", { name: "Add field" }));
  await user.type(screen.getByLabelText("Field name 1"), "name");
  await user.click(screen.getByLabelText("Field required 1"));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("name: string, required")).toBeInTheDocument();
  expect(calls("DefinitionService/AlterStoreSchema")[0].body).toEqual({
    store: { database: "shop", store: "products" },
    schema: { fields: { name: { type: "FIELD_TYPE_STRING", required: true } } },
  });
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

test("violation error is shown inline", async () => {
  const user = await renderDetails({
    "DefinitionService/DescribeStore": describeWith(schemaA),
    "DefinitionService/AlterStoreSchema": () =>
      apiError(400, "INVALID_ARGUMENT", "stored records do not satisfy the schema: p1 is missing color"),
  });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "INVALID_ARGUMENT: stored records do not satisfy the schema: p1 is missing color",
  );
  expect(screen.getByLabelText("Field name 1")).toBeInTheDocument();
});

test("a schema with a comma in an enum value is not editable here", async () => {
  const user = await renderDetails({
    "DefinitionService/DescribeStore": describeWith({ fields: { s: { type: "FIELD_TYPE_ENUM", values: ["a,b"] } } }),
  });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  expect(screen.getByText("This schema has names or values the editor cannot keep exactly (commas, empty values or surrounding spaces); change it through the API.")).toBeInTheDocument();
  expect(screen.queryByLabelText("Field name 1")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

test("a schema with a field name that has surrounding spaces is not editable here", async () => {
  const user = await renderDetails({
    "DefinitionService/DescribeStore": describeWith({ fields: { " name": { type: "FIELD_TYPE_STRING" } } }),
  });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  expect(screen.getByText("This schema has names or values the editor cannot keep exactly (commas, empty values or surrounding spaces); change it through the API.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

test("removing every rule asks for confirmation and sends no schema", async () => {
  const user = await renderDetails({
    "DefinitionService/DescribeStore": describeWith(schemaA),
    "DefinitionService/AlterStoreSchema": () => ({ store: { name: "products" } }),
  });
  await user.click(await screen.findByRole("button", { name: "Edit schema" }));
  await user.click(screen.getByRole("button", { name: "Remove field 1" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByText("Remove the schema from products?")).toBeInTheDocument();
  expect(calls("DefinitionService/AlterStoreSchema")).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Confirm remove" }));
  await waitFor(() => expect(calls("DefinitionService/AlterStoreSchema")).toHaveLength(1));
  const body = calls("DefinitionService/AlterStoreSchema")[0].body as Record<string, unknown>;
  expect(body).toEqual({ store: { database: "shop", store: "products" } });
  expect("schema" in body).toBe(false);
});

test("STORE_ALTERED for the open store re-reads DescribeStore", async () => {
  await renderDetails({ "DefinitionService/DescribeStore": describeWith(schemaA) });
  await screen.findByText("color: string, required");
  expect(calls("DefinitionService/DescribeStore")).toHaveLength(1);
  act(() =>
    FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_STORE_ALTERED", database: "shop", store: "other" }),
  );
  act(() =>
    FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_STORE_ALTERED", database: "other", store: "products" }),
  );
  await new Promise((r) => setTimeout(r, 50));
  expect(calls("DefinitionService/DescribeStore")).toHaveLength(1);
  act(() =>
    FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_STORE_ALTERED", database: "shop", store: "products" }),
  );
  await waitFor(() => expect(calls("DefinitionService/DescribeStore")).toHaveLength(2));
});
