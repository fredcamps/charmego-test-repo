import { act, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChangeKind, ServingStatus } from "../gen/charmego/v1/charmego_pb";
import { SessionProvider, useSession } from "../session/session";
import { apiError, FakeEventSource, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { LiveProvider, useHealth, useLiveEvents, useLiveScope, type LiveEvent, type LiveScope } from "./live";

let fake: FakeBackend;
let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  frames = [];
});
afterEach(() => {
  vi.useRealTimers();
  fake?.restore();
});

const admin = { username: "admin", superuser: true, expiresAt: 1796475433 };
const alice = { username: "alice", superuser: false, expiresAt: 1796475433 };

function stubFrames() {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
}

/** Runs the pending animation frames. */
function flushFrames() {
  act(() => {
    const pending = frames;
    frames = [];
    pending.forEach((cb) => cb(0));
  });
}

function latest(): FakeEventSource {
  return FakeEventSource.instances[FakeEventSource.instances.length - 1];
}

function Probe({ scope, onBatch }: { scope: LiveScope; onBatch: (b: LiveEvent[]) => void }) {
  useLiveScope(scope);
  useLiveEvents(onBatch);
  const health = useHealth();
  const { session } = useSession();
  return (
    <>
      <p data-testid="health">{health ? ServingStatus[health.status] : "none"}</p>
      <p data-testid="who">{session ? session.username : "logged out"}</p>
    </>
  );
}

async function renderLive(scope: LiveScope, onBatch: (b: LiveEvent[]) => void = () => {}, session: unknown = admin) {
  fake = installFakeBackend({ session: () => (typeof session === "function" ? session() : session) });
  stubFrames();
  const ui = (s: LiveScope) => (
    <SessionProvider>
      <LiveProvider>
        <Probe scope={s} onBatch={onBatch} />
      </LiveProvider>
    </SessionProvider>
  );
  const r = render(ui(scope));
  await screen.findByTestId("who");
  await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
  return { rerender: (s: LiveScope) => r.rerender(ui(s)) };
}

test("one EventSource per tab; scope change replaces it", async () => {
  const { rerender } = await renderLive({ database: "shop", stores: ["products", "orders"], stats: true });
  expect(FakeEventSource.urls).toEqual(["/api/v1/events?database=shop&store=orders&store=products&stats=1"]);

  // Same scope in a new object: no new stream.
  rerender({ database: "shop", stores: ["orders", "products"], stats: true });
  await act(async () => {});
  expect(FakeEventSource.instances).toHaveLength(1);

  rerender({ database: "crm" });
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  expect(FakeEventSource.instances[0].closed).toBe(true);
  expect(FakeEventSource.instances[1].closed).toBe(false);
  expect(FakeEventSource.urls[1]).toBe("/api/v1/events?database=crm");
});

test("the EventSource constructor is injectable", async () => {
  fake = installFakeBackend({ session: () => admin });
  stubFrames();
  const ctor = vi.fn((url: string) => new FakeEventSource(url) as unknown as EventSource);
  render(
    <SessionProvider>
      <LiveProvider eventSource={ctor}>
        <Probe scope={{}} onBatch={() => {}} />
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(ctor).toHaveBeenCalledTimes(1));
  expect(ctor).toHaveBeenCalledWith("/api/v1/events");
});

test("stats only for superusers", async () => {
  await renderLive({ stats: true }, () => {}, alice);
  expect(FakeEventSource.urls).toEqual(["/api/v1/events"]);
});

test("events delivered in one batch per frame", async () => {
  const onBatch = vi.fn();
  await renderLive({ database: "shop" }, onBatch);
  const es = latest();
  for (let i = 0; i < 500; i++) {
    es.emit("change", { store: "products", kind: "CHANGE_KIND_INSERT", id: `p${i}` });
  }
  expect(onBatch).not.toHaveBeenCalled();
  expect(frames).toHaveLength(1);
  flushFrames();
  expect(onBatch).toHaveBeenCalledTimes(1);
  const batch = onBatch.mock.calls[0][0] as LiveEvent[];
  expect(batch).toHaveLength(500);
  const first = batch[0];
  expect(first.type).toBe("change");
  if (first.type === "change") {
    expect(first.change.id).toBe("p0");
    expect(first.change.kind).toBe(ChangeKind.INSERT);
  }
});

test("payloads are parsed; health is published", async () => {
  const onBatch = vi.fn();
  await renderLive({}, onBatch);
  latest().emit("health", { status: "SERVING_STATUS_SERVING", version: "v1", uptimeSeconds: "12", somethingNew: 1 });
  latest().emit("catalog", { kind: "CATALOG_KIND_DATABASE_CREATED", database: "shop" });
  latest().emit("ready", {});
  flushFrames();
  expect(screen.getByTestId("health")).toHaveTextContent("SERVING");
  const batch = onBatch.mock.calls[0][0] as LiveEvent[];
  expect(batch.map((e) => e.type)).toEqual(["health", "catalog", "ready"]);
  if (batch[0].type === "health") expect(batch[0].health.uptimeSeconds).toBe(12n);
  if (batch[1].type === "catalog") expect(batch[1].catalog.database).toBe("shop");
});

// A view that loads on mount and again on every ready (the way pages use the stream).
function LoadingView({ load }: { load: () => void }) {
  const [, setN] = useState(0);
  useLiveScope({ database: "shop" });
  useEffect(() => load(), [load]);
  useLiveEvents((batch) => {
    if (batch.some((e) => e.type === "ready")) {
      load();
      setN((n) => n + 1);
    }
  });
  return null;
}

test("reset reconnects once and ready triggers a single reload", async () => {
  fake = installFakeBackend({ session: () => admin });
  stubFrames();
  const load = vi.fn();
  const onBatch = vi.fn();
  render(
    <SessionProvider>
      <LiveProvider>
        <LoadingView load={load} />
        <Probe scope={{ database: "shop" }} onBatch={onBatch} />
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  expect(load).toHaveBeenCalledTimes(1); // initial load, still in flight
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  // reset during the load, before the first ready
  const first = latest();
  first.emit("reset", { reason: "lagged" });
  first.emit("reset", { reason: "lagged" });
  expect(first.closed).toBe(true);
  flushFrames();
  expect(onBatch.mock.calls[0][0]).toEqual([{ type: "reset", reason: "lagged" }]);
  expect(load).toHaveBeenCalledTimes(1);

  act(() => vi.advanceTimersByTime(999));
  expect(FakeEventSource.instances).toHaveLength(1);
  act(() => vi.advanceTimersByTime(1));
  expect(FakeEventSource.instances).toHaveLength(2);
  expect(latest().url).toBe("/api/v1/events?database=shop");

  latest().emit("ready", {});
  flushFrames();
  expect(load).toHaveBeenCalledTimes(2);

  // Nothing else reconnects or reloads.
  act(() => vi.advanceTimersByTime(60_000));
  flushFrames();
  expect(FakeEventSource.instances).toHaveLength(2);
  expect(load).toHaveBeenCalledTimes(2);
});

test("reset backoff doubles up to 30 s and returns to 1 s after ready", async () => {
  await renderLive({ database: "shop" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const d of delays) {
    const n = FakeEventSource.instances.length;
    latest().emit("reset", { reason: "upstream unavailable" });
    act(() => vi.advanceTimersByTime(d - 1));
    expect(FakeEventSource.instances).toHaveLength(n);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeEventSource.instances).toHaveLength(n + 1);
  }
  latest().emit("ready", {});
  const n = FakeEventSource.instances.length;
  latest().emit("reset", { reason: "lagged" });
  act(() => vi.advanceTimersByTime(1000));
  expect(FakeEventSource.instances).toHaveLength(n + 1);
});

test("error UNAUTHENTICATED goes to login", async () => {
  const onBatch = vi.fn();
  await renderLive({ database: "shop" }, onBatch);
  const es = latest();
  act(() => es.emit("error", { code: "UNAUTHENTICATED", message: "session ended" }));
  expect(await screen.findByTestId("who")).toHaveTextContent("logged out");
  expect(es.closed).toBe(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  act(() => vi.advanceTimersByTime(60_000));
  expect(FakeEventSource.instances).toHaveLength(1);
});

test("other errors reach the view and the stream stays closed until the scope changes", async () => {
  const onBatch = vi.fn();
  const { rerender } = await renderLive({ database: "gone", stats: true }, onBatch);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const es = latest();
  es.emit("error", { code: "NOT_FOUND", message: "database gone not found" });
  expect(es.closed).toBe(true);
  flushFrames();
  expect(onBatch).toHaveBeenCalledWith([{ type: "error", code: "NOT_FOUND", message: "database gone not found" }]);
  expect(screen.getByTestId("who")).toHaveTextContent("admin");

  act(() => vi.advanceTimersByTime(60_000));
  rerender({ database: "gone", stats: true });
  await act(async () => {});
  expect(FakeEventSource.instances).toHaveLength(1);

  rerender({ database: "shop", stats: true });
  await act(async () => {});
  expect(FakeEventSource.instances).toHaveLength(2);
  expect(latest().url).toBe("/api/v1/events?database=shop&stats=1");
});

test("a stream refused for lack of a session goes to login", async () => {
  let alive = true;
  await renderLive({}, () => {}, () => (alive ? admin : apiError(401, "UNAUTHENTICATED", "no session")));
  alive = false;
  act(() => latest().fail());
  expect(await screen.findByTestId("who")).toHaveTextContent("logged out");
});

test("no stream without a session", async () => {
  fake = installFakeBackend({ session: () => apiError(401, "UNAUTHENTICATED", "no session") });
  stubFrames();
  render(
    <SessionProvider>
      <LiveProvider>
        <Probe scope={{ database: "shop" }} onBatch={() => {}} />
      </LiveProvider>
    </SessionProvider>,
  );
  expect(await screen.findByTestId("who")).toHaveTextContent("logged out");
  await act(async () => {});
  expect(FakeEventSource.instances).toHaveLength(0);
});

test("events queued for the old scope never reach the new scope's subscribers", async () => {
  const onBatch = vi.fn();
  const { rerender } = await renderLive({ database: "a", stats: true }, onBatch);
  const old = latest();
  old.emit("change", { store: "items", kind: "CHANGE_KIND_INSERT", id: "from-a" });
  old.emit("stats", {});
  old.emit("ready", {});
  old.emit("catalog", { kind: "CATALOG_KIND_DATABASE_CREATED", database: "x" });
  rerender({ database: "b" });
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  latest().emit("change", { store: "items", kind: "CHANGE_KIND_INSERT", id: "from-b" });
  flushFrames();
  const seen = onBatch.mock.calls.flatMap((c) => c[0] as LiveEvent[]);
  expect(seen.map((e) => e.type)).toEqual(["catalog", "change"]);
  const ch = seen[1];
  if (ch.type === "change") expect(ch.change.id).toBe("from-b");
});

test("events queued before logout are dropped", async () => {
  const onBatch = vi.fn();
  fake = installFakeBackend({ session: () => admin, "session/logout": () => undefined });
  stubFrames();
  function Out() {
    const { logout } = useSession();
    return <button onClick={() => void logout()}>out</button>;
  }
  render(
    <SessionProvider>
      <LiveProvider>
        <Probe scope={{ database: "a" }} onBatch={onBatch} />
        <Out />
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  latest().emit("change", { store: "items", kind: "CHANGE_KIND_INSERT", id: "x" });
  latest().emit("catalog", { kind: "CATALOG_KIND_DATABASE_CREATED", database: "x" });
  screen.getByText("out").click();
  expect(await screen.findByText("logged out")).toBeInTheDocument();
  flushFrames();
  expect(onBatch).not.toHaveBeenCalled();
});

test("a hidden tab cannot grow the queue without limit: changes collapse into one ready", async () => {
  const onBatch = vi.fn();
  await renderLive({ database: "shop" }, onBatch);
  const es = latest();
  es.emit("health", { status: "SERVING_STATUS_SERVING", version: "v1", uptimeSeconds: "1" });
  for (let i = 0; i < 5001; i++) es.emit("change", { store: "items", kind: "CHANGE_KIND_INSERT", id: `p${i}` });
  flushFrames();
  const batch = onBatch.mock.calls[0][0] as LiveEvent[];
  // The backlog collapsed into one ready; only changes that arrived after the collapse follow it.
  expect(batch.map((e) => e.type).slice(0, 2)).toEqual(["health", "ready"]);
  expect(batch.filter((e) => e.type === "ready")).toHaveLength(1);
  expect(batch.length).toBeLessThan(10);
});

test("a throwing subscriber does not stop the others", async () => {
  fake = installFakeBackend({ session: () => admin });
  stubFrames();
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const good = vi.fn();
  function Throws() {
    useLiveEvents(() => {
      throw new Error("boom");
    });
    return null;
  }
  render(
    <SessionProvider>
      <LiveProvider>
        <Throws />
        <Probe scope={{ database: "shop" }} onBatch={good} />
      </LiveProvider>
    </SessionProvider>,
  );
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  latest().emit("ready", {});
  flushFrames();
  expect(good).toHaveBeenCalledTimes(1);
  expect(err).toHaveBeenCalled();
  err.mockRestore();
});
