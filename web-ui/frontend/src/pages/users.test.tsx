import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { UsersPage } from "./UsersPage";

let fake: FakeBackend;
beforeEach(() => {
  FakeEventSource.instances = [];
});
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const reader = { username: "bob", superuser: false, expiresAt: 1796475433 };

const users = () => ({
  users: [
    { username: "admin", superuser: true, grants: [] },
    { username: "bob", superuser: false, grants: [{ database: "shop", privilege: "PRIVILEGE_READ" }] },
  ],
});

async function renderUsers(session = admin, extra: Record<string, (b: unknown) => unknown> = {}) {
  fake = installFakeBackend({
    session: () => session,
    "ControlService/ListUsers": users,
    "DefinitionService/ListDatabases": () => ({ names: ["shop", "blog"] }),
    "ControlService/Grant": () => ({}),
    "ControlService/Revoke": () => ({}),
    "ControlService/CreateUser": () => ({}),
    "ControlService/DropUser": () => ({}),
    "ControlService/ChangePassword": () => ({}),
    ...extra,
  });
  render(
    <MemoryRouter initialEntries={["/users"]}>
      <SessionProvider>
        <LiveProvider>
          <UsersPage />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  return userEvent.setup();
}
const sent = (route: string) => fake.calls.filter((c) => c.route === route);

test("a non-superuser sees the message and nothing is requested", async () => {
  await renderUsers(reader);
  expect(await screen.findByText("Only superusers can manage users")).toBeInTheDocument();
  expect(sent("ControlService/ListUsers")).toHaveLength(0);
});

test("lists users with their grants", async () => {
  await renderUsers();
  const row = (await screen.findByText("bob")).closest("tr")!;
  expect(within(row).getByText("shop: READ")).toBeInTheDocument();
});

test("grant sends the database and privilege", async () => {
  const user = await renderUsers();
  const row = (await screen.findByText("bob")).closest("tr")!;
  await user.selectOptions(within(row).getByLabelText("Database"), "*");
  await user.selectOptions(within(row).getByLabelText("Privilege"), "ADMIN");
  await user.click(within(row).getByRole("button", { name: "Grant" }));
  await waitFor(() => expect(sent("ControlService/Grant")).toHaveLength(1));
  expect(sent("ControlService/Grant")[0].body).toEqual({ username: "bob", grant: { database: "*", privilege: "PRIVILEGE_ADMIN" } });
  await waitFor(() => expect(sent("ControlService/ListUsers").length).toBeGreaterThan(1));
});

test("revoke sends the username and database", async () => {
  const user = await renderUsers();
  const row = (await screen.findByText("bob")).closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Revoke shop" }));
  await waitFor(() => expect(sent("ControlService/Revoke")).toHaveLength(1));
  expect(sent("ControlService/Revoke")[0].body).toEqual({ username: "bob", database: "shop" });
});

test("a create error is shown", async () => {
  const user = await renderUsers(admin, {
    "ControlService/CreateUser": () => apiError(409, "ALREADY_EXISTS", "user exists"),
  });
  await screen.findByText("bob");
  await user.type(screen.getByLabelText("Username"), "carol");
  await user.type(screen.getByLabelText("Password"), "long-enough-pw");
  await user.click(screen.getByRole("button", { name: "Create user" }));
  expect(await screen.findByText("ALREADY_EXISTS: user exists")).toBeInTheDocument();
  expect(sent("ControlService/CreateUser")[0].body).toEqual({ username: "carol", password: "long-enough-pw" });
});

test("create sends the superuser flag", async () => {
  const user = await renderUsers();
  await screen.findByText("bob");
  await user.type(screen.getByLabelText("Username"), "carol");
  await user.type(screen.getByLabelText("Password"), "long-enough-pw");
  await user.click(screen.getByLabelText("Superuser"));
  await user.click(screen.getByRole("button", { name: "Create user" }));
  await waitFor(() => expect(sent("ControlService/CreateUser")).toHaveLength(1));
  expect(sent("ControlService/CreateUser")[0].body).toEqual({ username: "carol", password: "long-enough-pw", superuser: true });
});

test("drop is disabled for oneself, and confirmed for others", async () => {
  const user = await renderUsers();
  const me = (await screen.findByText("admin")).closest("tr")!;
  expect(within(me).getByRole("button", { name: "Drop" })).toBeDisabled();
  const row = screen.getByText("bob").closest("tr")!;
  await user.click(within(row).getByRole("button", { name: "Drop" }));
  expect(sent("ControlService/DropUser")).toHaveLength(0);
  await user.click(within(row).getByRole("button", { name: "Confirm drop" }));
  await waitFor(() => expect(sent("ControlService/DropUser")).toHaveLength(1));
  expect(sent("ControlService/DropUser")[0].body).toEqual({ username: "bob" });
});

test("change password sends the new password", async () => {
  const user = await renderUsers();
  const row = (await screen.findByText("bob")).closest("tr")!;
  await user.type(within(row).getByLabelText("New password"), "another-long-pw");
  await user.click(within(row).getByRole("button", { name: "Change password" }));
  await waitFor(() => expect(sent("ControlService/ChangePassword")).toHaveLength(1));
  expect(sent("ControlService/ChangePassword")[0].body).toEqual({ username: "bob", newPassword: "another-long-pw" });
});

test("ACCESS_CHANGED reloads the lists", async () => {
  await renderUsers();
  await screen.findByText("bob");
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  const before = sent("ControlService/ListUsers").length;
  act(() => FakeEventSource.instances[FakeEventSource.instances.length - 1].emit("catalog", { kind: "CATALOG_KIND_ACCESS_CHANGED", database: "", store: "", timeUnixMs: "0" }));
  await waitFor(() => expect(sent("ControlService/ListUsers").length).toBeGreaterThan(before));
});

test("a successful reload clears an earlier load error", async () => {
  let fail = true;
  await renderUsers(admin, {
    "ControlService/ListUsers": () => (fail ? apiError(500, "INTERNAL", "boom") : users()),
  });
  await screen.findByText(/boom/);
  fail = false;
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  act(() => FakeEventSource.instances[FakeEventSource.instances.length - 1].emit("ready", {}));
  await screen.findByText("bob");
  expect(screen.queryByText(/boom/)).toBeNull();
});
