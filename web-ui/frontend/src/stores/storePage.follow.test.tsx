import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

let fake: FakeBackend;
afterEach(() => fake?.restore());

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

async function renderStore(path: string) {
  fake = installFakeBackend({
    session: () => ({ username: "admin", superuser: true, expiresAt: 1796475433 }),
    "DefinitionService/DescribeStore": () => ({
      store: { name: "products", engine: "ENGINE_HNSW", vectorDimension: 2, vectorMetric: "METRIC_L2" },
      recordCount: "3",
    }),
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider>
        <LiveProvider>
          <Where />
          <Routes>
            <Route path="/db/:database/:store/:tab?" element={<StorePage />} />
          </Routes>
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByRole("navigation", { name: "Store tabs" });
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
}

test("StorePage follows a rename", async () => {
  await renderStore("/db/shop/products/records");
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/db/store2/products/records"));
});

test("StorePage follows a rename with the default tab", async () => {
  await renderStore("/db/shop/products");
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/db/store2/products/details"));
});

test("StorePage shows the deleted notice", async () => {
  await renderStore("/db/shop/products/records");
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_DROPPED", database: "shop" });
  expect(await screen.findByText("This database was deleted")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to databases" })).toHaveAttribute("href", "/databases");
  expect(screen.queryByRole("navigation", { name: "Store tabs" })).toBeNull();
});
