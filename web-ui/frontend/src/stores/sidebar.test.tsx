import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { Layout } from "../pages/Layout";
import { SessionProvider } from "../session/session";
import { installFakeBackend, type FakeBackend } from "../test/fakeBackend";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

async function renderSidebar(session = admin) {
  fake = installFakeBackend({
    session: () => session,
    "DefinitionService/ListDatabases": () => ({ names: ["default", "shop"] }),
    "DefinitionService/ListStores": (body) => ({
      stores: (body as { database: string }).database === "shop" ? [{ name: "products", engine: "ENGINE_GRAPH" }] : [],
    }),
  });
  render(
    <MemoryRouter>
      <SessionProvider>
        <LiveProvider>
          <Layout />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await screen.findByRole("link", { name: "products" });
  return within(document.querySelector("nav.sidebar") as HTMLElement);
}

test("sidebar order", async () => {
  const nav = await renderSidebar();
  const names = nav.getAllByRole("link").map((a) => a.textContent);
  expect(names.slice(0, 3)).toEqual(["Dashboard", "Users", "Databases"]);
});

test("databases link to their page", async () => {
  const nav = await renderSidebar();
  expect(nav.getByRole("link", { name: "default" })).toHaveAttribute("href", "/databases/default");
  expect(nav.getByRole("link", { name: "shop" })).toHaveAttribute("href", "/databases/shop");
});

test("stores link under their database", async () => {
  const nav = await renderSidebar();
  const link = nav.getByRole("link", { name: "products" });
  expect(link).toHaveAttribute("href", "/db/shop/products");
  const item = link.closest("ul.store-tree")?.closest("li") as HTMLElement;
  expect(within(item).getByRole("link", { name: "shop" })).toBeInTheDocument();
});

test("non-superusers have no Users link", async () => {
  const nav = await renderSidebar(alice);
  expect(nav.queryByRole("link", { name: "Users" })).toBeNull();
});
