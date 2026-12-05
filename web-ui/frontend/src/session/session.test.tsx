import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type FormEvent } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test } from "vitest";
import { errorText, rpc } from "../api/rpc";
import { DefinitionService } from "../gen/charmego/v1/charmego_pb";
import { AppProviders, AppRoutes, RequireSession } from "../App";
import { Layout } from "../pages/Layout";
import { LoginPage } from "../pages/LoginPage";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";

let fake: FakeBackend;
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

function renderApp(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders>
        <AppRoutes />
      </AppProviders>
    </MemoryRouter>,
  );
}

async function logIn(username: string, password: string) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Username"), username);
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Log in" }));
  return user;
}

test("login then shows layout with username", async () => {
  fake = installFakeBackend({
    session: () => apiError(401, "UNAUTHENTICATED", "no session"),
    "session/login": () => admin,
  });
  renderApp("/");
  await logIn("admin", "secret");
  expect(await screen.findByTestId("username")).toHaveTextContent("admin");
  expect(screen.getByRole("link", { name: "Users" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Logout" })).toBeInTheDocument();
  expect(fake.calls.find((c) => c.route === "session/login")?.body).toEqual({ username: "admin", password: "secret" });
});

test("existing session skips the login page; no Users link for other users", async () => {
  fake = installFakeBackend({ session: () => alice });
  renderApp("/login");
  expect(await screen.findByTestId("username")).toHaveTextContent("alice");
  expect(screen.queryByRole("link", { name: "Users" })).not.toBeInTheDocument();
});

test("bad password shows UNAUTHENTICATED message", async () => {
  fake = installFakeBackend({
    session: () => apiError(401, "UNAUTHENTICATED", "no session"),
    "session/login": () => apiError(401, "UNAUTHENTICATED", "invalid username or password"),
  });
  renderApp("/");
  await logIn("admin", "wrong");
  expect(await screen.findByRole("alert")).toHaveTextContent("UNAUTHENTICATED: invalid username or password");
  expect(screen.queryByText("Session expired, please log in again.")).not.toBeInTheDocument();
  expect(screen.queryByTestId("username")).not.toBeInTheDocument();
});

test("logout returns to login", async () => {
  fake = installFakeBackend({ session: () => admin, "session/logout": () => undefined });
  renderApp("/");
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Logout" }));
  expect(await screen.findByLabelText("Username")).toBeInTheDocument();
  expect(fake.calls.some((c) => c.route === "session/logout")).toBe(true);
  expect(screen.queryByText("Session expired, please log in again.")).not.toBeInTheDocument();
});

// A page with a form whose submit fails with 401 (the session ended meanwhile).
function CreateDatabaseForm() {
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      await rpc(DefinitionService.method.createDatabase, { name });
      setStatus("Saved");
    } catch (err) {
      setStatus(errorText(err));
    }
  }
  return (
    <form onSubmit={submit}>
      <label>
        Name <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <button>Create</button>
      <p>{status}</p>
    </form>
  );
}

test("401 during a form submit returns to login with notice", async () => {
  fake = installFakeBackend({
    session: () => admin,
    "DefinitionService/CreateDatabase": () => apiError(401, "UNAUTHENTICATED", "session expired"),
    "session/login": () => admin,
  });
  render(
    <MemoryRouter initialEntries={["/form"]}>
      <AppProviders>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route element={<RequireSession />}>
            <Route element={<Layout />}>
              <Route path="/form" element={<CreateDatabaseForm />} />
            </Route>
          </Route>
        </Routes>
      </AppProviders>
    </MemoryRouter>,
  );
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Name"), "shop");
  await user.click(screen.getByRole("button", { name: "Create" }));

  expect(await screen.findByText("Session expired, please log in again.")).toBeInTheDocument();
  expect(screen.getByLabelText("Username")).toBeInTheDocument();
  expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  expect(screen.queryByTestId("username")).not.toBeInTheDocument();

  // Logging in again goes back to the page the user was on.
  await logIn("admin", "secret");
  expect(await screen.findByLabelText("Name")).toBeInTheDocument();
  expect(screen.queryByText("Session expired, please log in again.")).not.toBeInTheDocument();
});

test("unreachable backend at start is shown with a retry", async () => {
  let up = false;
  fake = installFakeBackend({
    session: () => {
      if (!up) throw new TypeError("Failed to fetch");
      return admin;
    },
  });
  renderApp("/");
  expect(await screen.findByRole("alert")).toHaveTextContent("Cannot reach the web backend");
  up = true;
  await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByTestId("username")).toHaveTextContent("admin");
});

test("layout shows a live stream error and the health badge", async () => {
  fake = installFakeBackend({ session: () => admin, "DefinitionService/ListDatabases": () => ({ names: [] }) });
  renderApp("/");
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  expect(screen.getByText("Health: unknown")).toBeInTheDocument();
  act(() => {
    FakeEventSource.instances[0].emit("health", { status: "SERVING_STATUS_NOT_SERVING", version: "v1", uptimeSeconds: "1" });
    FakeEventSource.instances[0].emit("error", { code: "PERMISSION_DENIED", message: "no access" });
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("Live updates stopped: PERMISSION_DENIED: no access");
  expect(screen.getByText("Not serving")).toBeInTheDocument();
});
