import { fromJson, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { currentSession, notifyUnauthorized } from "../api/rpc";
import {
  CatalogChangeSchema,
  ChangeSchema,
  HealthResponseSchema,
  StatsResponseSchema,
  type CatalogChange,
  type Change,
  type HealthResponse,
  type StatsResponse,
} from "../gen/charmego/v1/charmego_pb";
import { useSession } from "../session/session";

export type LiveScope = { database?: string; stores?: string[]; stats?: boolean };

export type LiveEvent =
  | { type: "ready" }
  | { type: "reset"; reason: string }
  | { type: "change"; change: Change }
  | { type: "catalog"; catalog: CatalogChange }
  | { type: "stats"; stats: StatsResponse }
  | { type: "health"; health: HealthResponse }
  | { type: "error"; code: string; message: string };

export type EventSourceFactory = (url: string) => EventSource;

const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const CONNECTING = 0;
/** Most events held between frames; a hidden tab (no animation frames) would otherwise grow without bound. */
const MAX_QUEUE = 5000;

/** The stream URL for a scope; stats only for superusers. */
function eventsUrl(scope: LiveScope, superuser: boolean): string {
  const q = new URLSearchParams();
  if (scope.database) {
    q.append("database", scope.database);
    for (const s of [...(scope.stores ?? [])].sort()) q.append("store", s);
  }
  if (scope.stats && superuser) q.append("stats", "1");
  const qs = q.toString();
  return qs ? `/api/v1/events?${qs}` : "/api/v1/events";
}

function parse<D extends DescMessage>(schema: D, data: string): MessageShape<D> {
  return fromJson(schema, JSON.parse(data), { ignoreUnknownFields: true });
}

/**
 * The tab's single EventSource. The wanted URL (session + scope) is applied in a
 * microtask, so the scope changes of one React commit open one stream.
 */
class LiveConnection {
  private scope: LiveScope = {};
  private scopeToken = 0;
  private enabled = false;
  private superuser = false;

  /** URL being served (open, waiting to reconnect, or stopped by an error); null when none. */
  private target: string | null = null;
  private es: EventSource | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backoff = FIRST_BACKOFF_MS;
  private generation = 0;
  private syncQueued = false;

  private queue: LiveEvent[] = [];
  private frame: number | null = null;
  private subscribers = new Set<(batch: LiveEvent[]) => void>();

  private health: HealthResponse | null = null;
  private healthListeners = new Set<() => void>();

  constructor(private factory: EventSourceFactory) {}

  setSession(enabled: boolean, superuser: boolean) {
    this.enabled = enabled;
    this.superuser = superuser;
    if (!enabled) {
      this.health = null;
      this.queue = [];
      this.healthListeners.forEach((fn) => fn());
    }
    this.scheduleSync();
  }

  /** Sets the tab's scope; returns a token for clearScope. */
  setScope(scope: LiveScope): number {
    this.scope = scope;
    this.scheduleSync();
    return ++this.scopeToken;
  }

  /** Back to the empty scope, unless another page set its scope since. */
  clearScope(token: number) {
    if (token !== this.scopeToken) return;
    this.scope = {};
    this.scheduleSync();
  }

  subscribe(fn: (batch: LiveEvent[]) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  subscribeHealth = (fn: () => void): (() => void) => {
    this.healthListeners.add(fn);
    return () => {
      this.healthListeners.delete(fn);
    };
  };

  getHealth = (): HealthResponse | null => this.health;

  private scheduleSync() {
    if (this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      this.syncQueued = false;
      this.sync();
    });
  }

  private sync() {
    const url = this.enabled ? eventsUrl(this.scope, this.superuser) : null;
    if (url === this.target) return;
    this.stop();
    // Events of the old stream describe the old scope; only the catalog and health are scope-free.
    this.queue = this.queue.filter((e) => e.type === "catalog" || e.type === "health");
    this.target = url;
    this.backoff = FIRST_BACKOFF_MS;
    if (url !== null) this.connect();
  }

  private stop() {
    this.generation++;
    this.es?.close();
    this.es = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private connect() {
    if (this.target === null) return;
    this.timer = null;
    const es = this.factory(this.target);
    this.es = es;
    const on = (name: string, fn: (data: string) => void) =>
      es.addEventListener(name, (ev) => {
        if (es !== this.es) return;
        try {
          fn((ev as MessageEvent).data);
        } catch (err) {
          console.error(`bad ${name} event`, err);
        }
      });
    on("ready", () => {
      this.backoff = FIRST_BACKOFF_MS;
      this.push({ type: "ready" });
    });
    on("change", (d) => this.push({ type: "change", change: parse(ChangeSchema, d) }));
    on("catalog", (d) => this.push({ type: "catalog", catalog: parse(CatalogChangeSchema, d) }));
    on("stats", (d) => this.push({ type: "stats", stats: parse(StatsResponseSchema, d) }));
    on("health", (d) => this.push({ type: "health", health: parse(HealthResponseSchema, d) }));
    on("reset", (d) => {
      let reason = "";
      try {
        reason = (JSON.parse(d) as { reason?: string }).reason ?? "";
      } catch {
        // still a reset
      }
      this.closeCurrent();
      this.push({ type: "reset", reason });
      this.reconnectLater();
    });
    es.addEventListener("error", (ev) => {
      if (es !== this.es) return;
      const data = (ev as MessageEvent).data;
      if (typeof data === "string") this.onServerError(data);
      else this.onTransportError(es);
    });
  }

  /** The server's `error` event: the stream is over and is not reopened until the scope changes. */
  private onServerError(data: string) {
    let code = "UNKNOWN";
    let message = "";
    try {
      const j = JSON.parse(data) as { code?: string; message?: string };
      code = j.code ?? code;
      message = j.message ?? message;
    } catch {
      message = data;
    }
    this.closeCurrent();
    if (code === "UNAUTHENTICATED") notifyUnauthorized();
    else this.push({ type: "error", code, message });
  }

  /** A connection failure. The browser retries by itself unless it gave up (an HTTP error such as 401). */
  private onTransportError(es: EventSource) {
    if (es.readyState === CONNECTING) return;
    this.closeCurrent();
    const gen = this.generation;
    currentSession().then(
      (s) => {
        if (gen !== this.generation) return;
        if (s) this.reconnectLater();
        else notifyUnauthorized();
      },
      () => {
        if (gen === this.generation) this.reconnectLater();
      },
    );
  }

  private closeCurrent() {
    this.es?.close();
    this.es = null;
  }

  private reconnectLater() {
    if (this.timer !== null || this.target === null) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private push(ev: LiveEvent) {
    if (this.queue.length >= MAX_QUEUE) {
      // Behave like a lagged reset: drop the changes, and every view reloads on ready.
      this.queue = this.queue.filter((e) => e.type !== "change");
      if (!this.queue.some((e) => e.type === "ready")) this.queue.push({ type: "ready" });
      if (ev.type === "change") {
        this.schedule();
        return;
      }
    }
    this.queue.push(ev);
    this.schedule();
  }

  private schedule() {
    if (this.frame === null) this.frame = requestAnimationFrame(() => this.flush());
  }

  private flush() {
    this.frame = null;
    const batch = this.queue;
    this.queue = [];
    if (batch.length === 0) return;
    for (let i = batch.length - 1; i >= 0; i--) {
      const ev = batch[i];
      if (ev.type === "health") {
        this.health = ev.health;
        this.healthListeners.forEach((fn) => fn());
        break;
      }
    }
    for (const fn of [...this.subscribers]) {
      try {
        fn(batch);
      } catch (err) {
        console.error("live subscriber failed", err);
      }
    }
  }
}

const LiveContext = createContext<LiveConnection | null>(null);

function useConnection(): LiveConnection {
  const c = useContext(LiveContext);
  if (!c) throw new Error("live hooks outside LiveProvider");
  return c;
}

/** Owns the tab's EventSource while a session exists. Must be inside SessionProvider. */
export function LiveProvider({ children, eventSource }: { children: ReactNode; eventSource?: EventSourceFactory }) {
  const { session } = useSession();
  const [conn] = useState(() => new LiveConnection(eventSource ?? ((url) => new EventSource(url))));
  const enabled = session !== null;
  const superuser = session?.superuser ?? false;
  useEffect(() => {
    conn.setSession(enabled, superuser);
    return () => conn.setSession(false, false);
  }, [conn, enabled, superuser]);
  return <LiveContext.Provider value={conn}>{children}</LiveContext.Provider>;
}

/** Sets the tab's live scope while the calling page is mounted. */
export function useLiveScope(scope: LiveScope): void {
  const conn = useConnection();
  const { database, stats } = scope;
  const stores = [...(scope.stores ?? [])].sort().join("\u0000");
  useEffect(() => {
    const token = conn.setScope({
      database,
      stores: stores ? stores.split("\u0000") : undefined,
      stats,
    });
    return () => conn.clearScope(token);
  }, [conn, database, stores, stats]);
}

/** Calls fn with the events of each animation frame, in arrival order. */
export function useLiveEvents(fn: (batch: LiveEvent[]) => void): void {
  const conn = useConnection();
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => conn.subscribe((batch) => ref.current(batch)), [conn]);
}

/** The latest health event, or null before the first one. */
export function useHealth(): HealthResponse | null {
  const conn = useConnection();
  return useSyncExternalStore(conn.subscribeHealth, conn.getHealth);
}
