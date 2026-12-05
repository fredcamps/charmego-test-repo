import { create, fromJson, toJson } from "@bufbuild/protobuf";
import type { DescMethodUnary, MessageInitShape, MessageShape } from "@bufbuild/protobuf";

export type SessionInfo = { username: string; superuser: boolean; expiresAt: number };

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** The fetch call itself failed: the web backend could not be reached. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super("Cannot reach the web backend", { cause });
    this.name = "NetworkError";
  }
}

const handlers = new Set<() => void>();

/** Registers the handler called on any HTTP 401. Returns a function that unregisters it. */
export function onUnauthorized(fn: () => void): () => void {
  handlers.add(fn);
  return () => {
    handlers.delete(fn);
  };
}

/** Runs the unauthorized handlers, as a 401 does. For session ends seen outside fetch (an SSE error). */
export function notifyUnauthorized(): void {
  handlers.forEach((fn) => fn());
}

/** fetch, with a failure of the call itself (not an abort) turned into a NetworkError. */
async function send(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new NetworkError(err);
  }
}

/** "CODE: message" for an ApiError, "Cannot reach the web backend" for a NetworkError, else the error's message. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

async function call(path: string, body: unknown, signal?: AbortSignal, notify = true): Promise<unknown> {
  const res = await send(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CharmeGo-UI": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  return handle(res, notify);
}

async function handle(res: Response, notify: boolean): Promise<unknown> {
  if (res.ok) {
    // An empty body (204, or 200 with nothing) is an empty message.
    const text = await res.text();
    return text === "" ? {} : JSON.parse(text);
  }
  let code = "UNKNOWN";
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const j = (await res.json()) as { code?: string; message?: string };
    if (j.code) code = j.code;
    if (j.message) message = j.message;
  } catch {
    // not JSON: keep the defaults
  }
  if (res.status === 401 && notify) notifyUnauthorized();
  throw new ApiError(res.status, code, message);
}

/** Calls a unary RPC through the backend: POST /api/v1/rpc/<service>/<method>. */
export async function rpc<M extends DescMethodUnary>(
  method: M,
  request: MessageInitShape<M["input"]>,
  opts?: { signal?: AbortSignal },
): Promise<MessageShape<M["output"]>> {
  const body = toJson(method.input, create(method.input, request));
  const json = await call(`/api/v1/rpc/${method.parent.name}/${method.name}`, body, opts?.signal);
  // A newer backend may send fields this build does not know.
  return fromJson(method.output, json as never, { ignoreUnknownFields: true }) as MessageShape<M["output"]>;
}

export async function login(username: string, password: string): Promise<SessionInfo> {
  // A 401 here is a wrong password, not an expired session.
  return (await call("/api/v1/login", { username, password }, undefined, false)) as SessionInfo;
}

export async function logout(): Promise<void> {
  await call("/api/v1/logout", undefined, undefined, false);
}

/** The current session, or null when there is none (401). */
export async function currentSession(): Promise<SessionInfo | null> {
  const res = await send("/api/v1/session", {
    credentials: "same-origin",
    headers: { "X-CharmeGo-UI": "1" },
  });
  if (res.status === 401) return null;
  return (await handle(res, false)) as SessionInfo;
}
