// @vitest-environment node
import { expect, test } from "vitest";

// End-to-end check against a running CharmeGo + web backend. Skipped unless
// WEBUI_E2E_URL and WEBUI_E2E_PASSWORD are set (see README.md).
const base = process.env.WEBUI_E2E_URL;
const password = process.env.WEBUI_E2E_PASSWORD;
const user = process.env.WEBUI_E2E_USER ?? "admin";

let cookie = "";
async function api(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "X-CharmeGo-UI": "1", ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const set = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  if (set.length) cookie = set.join("; ");
  return res;
}
async function rpc(method: string, body: unknown): Promise<any> {
  const res = await api(`/api/v1/rpc/${method}`, body);
  const json = await res.json();
  if (!res.ok) throw new Error(`${method}: ${json.code}: ${json.message}`);
  return json;
}

/** Reads SSE frames until stop() returns true or the signal aborts. */
async function readEvents(res: Response, onEvent: (name: string, data: string) => void) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let name = "message";
        let data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        onEvent(name, data);
      }
    }
  } catch {
    // aborted
  }
}

test.skipIf(!base || !password)("backend end to end", async () => {
  const login = await api("/api/v1/login", { username: user, password });
  expect(login.status).toBe(200);

  const db = `smoke_${Date.now()}`;
  const store = { database: db, store: "g" };
  await rpc("DefinitionService/CreateDatabase", { name: db });
  try {
    await rpc("DefinitionService/CreateStore", { store, engine: "ENGINE_GRAPH_OLAP" });
    await rpc("DataService/Insert", { store, record: { id: "a" } });
    await rpc("DataService/Insert", { store, record: { id: "b", edges: [{ to: "a", weight: 1 }] } });

    const list = await rpc("QueryService/List", { store, pageSize: 10 });
    expect(list.records.map((r: { id: string }) => r.id).sort()).toEqual(["a", "b"]);

    const path = await rpc("QueryService/ShortestPath", { store, source: "b", target: "a" });
    expect([...path.nodes].sort()).toEqual(["a", "b"]);

    const ctl = new AbortController();
    const res = await api(`/api/v1/events?database=${db}`, undefined, ctl.signal);
    expect(res.status).toBe(200);
    const seen: string[] = [];
    let sawReady!: () => void;
    let sawChange!: () => void;
    const ready = new Promise<void>((r) => (sawReady = r));
    const change = new Promise<void>((r) => (sawChange = r));
    void readEvents(res, (name) => {
      seen.push(name);
      if (name === "ready") sawReady();
      if (name === "change") sawChange();
    });
    const timeout = (ms: number, what: string) =>
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout waiting for ${what}; saw ${seen}`)), ms));
    await Promise.race([ready, timeout(10000, "ready")]);
    await rpc("DataService/Insert", { store, record: { id: "c" } });
    await Promise.race([change, timeout(10000, "change")]);
    ctl.abort();
  } finally {
    await rpc("DefinitionService/DropDatabase", { name: db });
  }
}, 40000);
