import { vi } from "vitest";

/** An error response a route handler can return. Build it with apiError(). */
export type ApiErrorSpec = { __apiError: true; status: number; code: string; message: string };

export function apiError(status: number, code: string, message: string): ApiErrorSpec {
  return { __apiError: true, status, code, message };
}

/** A handler gets the parsed JSON body (undefined when there is none) and returns the JSON response, or a Promise of it (the response waits for it). Returning undefined answers 204. It may throw (for example a TypeError) to simulate a network failure. */
export type Route = (body: unknown) => unknown | ApiErrorSpec | Promise<unknown>;

export type FakeCall = { route: string; url: string; method: string; headers: Record<string, string>; credentials: RequestCredentials | undefined; body: unknown; rawBody: string | undefined };

export type FakeBackend = { calls: FakeCall[]; restore: () => void };

const SESSION_ROUTES: Record<string, string> = {
  "/api/v1/login": "session/login",
  "/api/v1/logout": "session/logout",
  "/api/v1/session": "session",
};

/** Maps a request URL to a route key: "/api/v1/rpc/A/B" -> "A/B", "/api/v1/login" -> "session/login". */
export function routeKey(url: string): string | undefined {
  const path = new URL(url, "http://localhost").pathname;
  const rpc = /^\/api\/v1\/rpc\/([^/]+\/[^/]+)$/.exec(path);
  if (rpc) return rpc[1];
  return SESSION_ROUTES[path];
}

/** Stubs global fetch and EventSource. Routes are keyed "Service/Method" or "session/login" | "session/logout" | "session". */
export function installFakeBackend(routes: Record<string, Route>): FakeBackend {
  const calls: FakeCall[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const key = routeKey(url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    calls.push({
      route: key ?? url,
      url,
      method: init?.method ?? "GET",
      headers,
      credentials: init?.credentials,
      body: rawBody ? JSON.parse(rawBody) : undefined,
      rawBody,
    });
    const handler = key === undefined ? undefined : routes[key];
    if (!handler) {
      return jsonResponse(404, { code: "NOT_FOUND", message: `no fake route for ${key ?? url}` });
    }
    const result = await handler(calls[calls.length - 1].body);
    if (result === undefined) return new Response(null, { status: 204 });
    if (typeof result === "object" && result !== null && (result as ApiErrorSpec).__apiError) {
      const e = result as ApiErrorSpec;
      return jsonResponse(e.status, { code: e.code, message: e.message });
    }
    return jsonResponse(200, result);
  });
  vi.stubGlobal("fetch", fetchStub);
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  return {
    calls,
    restore() {
      vi.unstubAllGlobals();
      FakeEventSource.instances = [];
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type Listener = (ev: MessageEvent) => void;

/** Records every instance; tests drive it with emit(name, data). */
export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static get urls(): string[] {
    return FakeEventSource.instances.map((i) => i.url);
  }
  url: string;
  closed = false;
  onerror: ((ev: Event) => void) | null = null;
  onopen: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string | URL) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, fn: Listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(fn);
  }
  removeEventListener(name: string, fn: Listener) {
    this.listeners.get(name)?.delete(fn);
  }
  close() {
    this.closed = true;
  }
  /** Delivers a named server event; data is JSON-encoded unless it is already a string. No-op once closed. */
  emit(name: string, data: unknown = {}) {
    if (this.closed) return;
    const ev = new MessageEvent(name, { data: typeof data === "string" ? data : JSON.stringify(data) });
    this.listeners.get(name)?.forEach((fn) => fn(ev));
  }
  /** Simulates a connection error (the transport-level "error" with no data). */
  fail() {
    if (this.closed) return;
    const ev = new Event("error");
    this.onerror?.(ev);
    this.listeners.get("error")?.forEach((fn) => fn(ev as MessageEvent));
  }
}
