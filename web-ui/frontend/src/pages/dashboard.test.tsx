import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { LiveProvider } from "../live/live";
import { SessionProvider } from "../session/session";
import { FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { DashboardPage } from "./DashboardPage";

let fake: FakeBackend;
beforeEach(() => {
  FakeEventSource.instances = [];
});
afterEach(() => fake?.restore());

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const reader = { username: "bob", superuser: false, expiresAt: 1796475433 };

const method = (name: string, calls: number, last: number, p99 = 3) => ({
  method: name,
  calls: String(calls),
  errors: "0",
  callsLastMinute: String(last),
  meanMsLastMinute: 1,
  p99MsLastMinute: p99,
});
const statsEvent = (calls: number, extra: Record<string, unknown> = {}) => ({
  uptimeSeconds: "60",
  openConnections: 3,
  maxConnections: 100,
  rpcsInFlight: 1,
  methods: [method("/charmego.v1.QueryService/Get", calls, 120)],
  runtime: { goroutines: 9, heapInUseBytes: String(5 * 1024 * 1024), sysBytes: "0", gcCount: 0 },
  databases: [{ name: "shop", stores: 2, records: "1234" }],
  watchStreams: 4,
  ...extra,
});
const change = (i: number) => ({ store: "s", kind: "CHANGE_KIND_INSERT", record: { id: `r${i}`, vector: [], metadata: {}, directed: false, edges: [] }, id: `r${i}`, batchId: "0", timeUnixMs: "0" });

async function renderDashboard(session = admin, strict = false) {
  fake = installFakeBackend({
    session: () => session,
    "DefinitionService/ListDatabases": () => ({ names: ["shop", "blog"] }),
  });
  const app = (
    <MemoryRouter initialEntries={["/"]}>
      <SessionProvider>
        <LiveProvider>
          <DashboardPage />
        </LiveProvider>
      </SessionProvider>
    </MemoryRouter>
  );
  render(strict ? <StrictMode>{app}</StrictMode> : app);
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  return userEvent.setup();
}
const es = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

test("a non-superuser sees the health only and never opens stats=1", async () => {
  await renderDashboard(reader);
  expect(FakeEventSource.urls.every((u) => !u.includes("stats=1"))).toBe(true);
  act(() => es().emit("health", { status: "SERVING_STATUS_SERVING", version: "v1.2.3", uptimeSeconds: "3700" }));
  expect(await screen.findByText("Status: serving")).toBeInTheDocument();
  expect(screen.getByText("v1.2.3")).toBeInTheDocument();
  expect(screen.getByText("1h 1m 40s")).toBeInTheDocument();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.queryByText("Databases")).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});

test("a superuser connects with stats=1 and sees sparklines after two stats events plus the tables", async () => {
  await renderDashboard();
  expect(FakeEventSource.urls[0]).toContain("stats=1");
  act(() => es().emit("stats", statsEvent(100)));
  await screen.findByText("1234");
  expect(screen.getByRole("img", { name: "Calls/s" }).querySelector("polyline")).toBeNull();
  act(() => es().emit("stats", statsEvent(160)));
  for (const label of ["Calls/s", "Error rate", "p99 latency", "Heap", "Goroutines"]) {
    await waitFor(() => expect(screen.getByRole("img", { name: label }).querySelector("polyline")).not.toBeNull());
  }
  expect(screen.getByText("Connections: 3 / 100")).toBeInTheDocument();
  expect(screen.getByText("Watch streams: 4")).toBeInTheDocument();
  expect(within(screen.getByRole("table", { name: "Databases" })).getByText("shop")).toBeInTheDocument();
  expect(screen.getByText("QueryService/Get")).toBeInTheDocument();
});

test("only the top 10 methods by calls in the last minute are listed", async () => {
  await renderDashboard();
  const methods = Array.from({ length: 12 }, (_, i) => method(`/charmego.v1.S/M${i}`, 10, i + 1));
  act(() => es().emit("stats", statsEvent(1, { methods })));
  const table = await screen.findByRole("table", { name: "Top methods" });
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows).toHaveLength(10);
  expect(rows[0].firstElementChild!.textContent).toBe("S/M11");
  expect(within(table).queryByText("S/M0")).not.toBeInTheDocument();
});

test("an infinite p99 renders as > 5000 ms and keeps the polyline finite", async () => {
  await renderDashboard();
  const inf = (calls: number) => statsEvent(calls, { methods: [method("/charmego.v1.S/M", calls, 5, "Infinity" as unknown as number)] });
  act(() => es().emit("stats", inf(1)));
  await screen.findByText("1234");
  act(() => es().emit("stats", inf(2)));
  await waitFor(() => expect(screen.getByRole("img", { name: "p99 latency" }).querySelector("polyline")).not.toBeNull());
  const svg = screen.getByRole("img", { name: "p99 latency" });
  expect(svg.querySelector("polyline")!.getAttribute("points")).not.toMatch(/NaN|Infinity/);
  expect(screen.getAllByText("> 5000 ms").length).toBeGreaterThan(0);
});

test("a 1000-event burst keeps the feed at 100 rows, newest first", async () => {
  const user = await renderDashboard();
  await user.selectOptions(await screen.findByLabelText("Change feed database"), "shop");
  await waitFor(() => expect(es().url).toContain("database=shop"));
  expect(es().url).toContain("stats=1");
  const stream = es();
  act(() => {
    for (let i = 0; i < 1000; i++) stream.emit("change", change(i));
  });
  const feed = await screen.findByRole("table", { name: "Change feed" });
  await waitFor(() => expect(within(feed).getAllByRole("row")).toHaveLength(101));
  const rows = within(feed).getAllByRole("row").slice(1);
  expect(rows[0].textContent).toContain("r999");
  expect(rows[99].textContent).toContain("r900");
});

test("after a stream error there is no reconnect with stats=1", async () => {
  await renderDashboard();
  const before = FakeEventSource.instances.length;
  act(() => es().emit("error", { code: "PERMISSION_DENIED", message: "nope" }));
  await new Promise((r) => setTimeout(r, 50));
  expect(FakeEventSource.instances).toHaveLength(before);
  expect(await screen.findByText("PERMISSION_DENIED: nope")).toBeInTheDocument();
});

test("the error rate uses the previous stats event even under StrictMode", async () => {
  await renderDashboard(admin, true);
  const withErrors = (calls: number, errors: number) =>
    statsEvent(calls, { methods: [{ ...method("/charmego.v1.S/M", calls, 5), errors: String(errors) }] });
  act(() => es().emit("stats", withErrors(100, 10)));
  await screen.findByText("1234");
  act(() => es().emit("stats", withErrors(140, 20)));
  await waitFor(() => expect(screen.getByRole("img", { name: "Error rate" }).parentElement!.textContent).toContain("25.0%"));
});
