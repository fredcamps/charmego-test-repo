import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { LiveProvider, useLiveScope } from "./live";
import { useDatabaseFollow } from "./useDatabaseFollow";

let fake: FakeBackend;
afterEach(() => fake?.restore());

function Probe() {
  const where = useLocation();
  useLiveScope({ database: "shop" });
  const { deleted } = useDatabaseFollow("shop", (n) => `/databases/${n}`);
  return (
    <>
      <p data-testid="where">{where.pathname}</p>
      <p data-testid="deleted">{String(deleted)}</p>
    </>
  );
}

async function renderProbe() {
  fake = installFakeBackend({ session: () => ({ username: "admin", superuser: true, expiresAt: 1796475433 }) });
  render(
    <MemoryRouter initialEntries={["/databases/shop"]}>
      <SessionProvider>
        <LiveProvider>
          <Probe />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
}

test("a rename of the database navigates to the new path", async () => {
  await renderProbe();
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "shop", newName: "store2" });
  await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/databases/store2"));
});

test("a rename of another database does nothing", async () => {
  await renderProbe();
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_RENAMED", database: "other", newName: "x" });
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_DROPPED", database: "other" });
  await new Promise((r) => setTimeout(r, 100));
  expect(screen.getByTestId("where")).toHaveTextContent("/databases/shop");
  expect(screen.getByTestId("deleted")).toHaveTextContent("false");
});

test("a drop of the database sets deleted", async () => {
  await renderProbe();
  FakeEventSource.instances[0].emit("catalog", { kind: "CATALOG_KIND_DATABASE_DROPPED", database: "shop" });
  await waitFor(() => expect(screen.getByTestId("deleted")).toHaveTextContent("true"));
});
