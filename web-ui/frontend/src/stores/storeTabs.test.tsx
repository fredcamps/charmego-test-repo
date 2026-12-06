import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { StorePage } from "./StorePage";

// The preview mounts Cytoscape, which needs a canvas; these tests are about the tabs.
vi.mock("./GraphPreview", () => ({ GraphPreview: () => null }));

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };

async function renderStore(path: string, engine: string) {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/DescribeStore": () => ({ store: { name: "products", engine, vectorDimension: 2 }, recordCount: "0" }),
    "QueryService/List": () => ({ records: [], nextPageToken: "" }),
  });
  render(
    <MemoryRouter initialEntries={[path]}>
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
  return screen.findByRole("navigation", { name: "Store tabs" });
}

test('tabs are links separated by " | "', async () => {
  const nav = await renderStore("/db/shop/products/records", "ENGINE_GRAPH");
  expect(nav.textContent).toBe("Details | Records | Search | Graph");
  const current = within(nav).getByText("Records");
  expect(current.closest("a")).toBeNull();
  expect(current).toHaveAttribute("aria-current", "page");
  const links = within(nav).getAllByRole("link");
  expect(links.map((a) => a.getAttribute("href"))).toEqual([
    "/db/shop/products/details",
    "/db/shop/products/search",
    "/db/shop/products/graph",
  ]);
});

test("graph-olap adds Analytics; vector stores have no Graph", async () => {
  let nav = await renderStore("/db/shop/products/details", "ENGINE_GRAPH_OLAP");
  expect(nav.textContent).toMatch(/\| Graph \| Analytics$/);
  fake.restore();
  document.body.innerHTML = "";
  nav = await renderStore("/db/shop/products/details", "ENGINE_HNSW");
  expect(nav.textContent).toBe("Details | Records | Search");
});

test("no tab means details", async () => {
  const nav = await renderStore("/db/shop/products", "ENGINE_GRAPH");
  expect(within(nav).getByText("Details")).toHaveAttribute("aria-current", "page");
  expect(await screen.findByRole("heading", { name: /Details|Schema/i })).toBeInTheDocument();
});
