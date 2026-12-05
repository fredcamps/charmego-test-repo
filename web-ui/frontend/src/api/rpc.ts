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

const handlers = new Set<() => void>();

/** Registers the handler called on any HTTP 401. Returns a function that unregisters it. */
export function onUnauthorized(fn: () => void): () => void {
  handlers.add(fn);
  return () => {
    handlers.delete(fn);
  };
}

/** "CODE: message" for an ApiError, a fixed text for a network failure, else the error's message. */
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  if (err instanceof TypeError) return "Cannot reach the web backend";
  if (err instanceof Error) return err.message;
  return String(err);
}

async function call(path: string, body: unknown, signal?: AbortSignal, notify = true): Promise<unknown> {
  const res = await fetch(path, {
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
    return res.status === 204 ? undefined : await res.json();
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
  if (res.status === 401 && notify) handlers.forEach((fn) => fn());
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
  return fromJson(method.output, json as never) as MessageShape<M["output"]>;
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
  const res = await fetch("/api/v1/session", {
    credentials: "same-origin",
    headers: { "X-CharmeGo-UI": "1" },
  });
  if (res.status === 401) return null;
  return (await handle(res, false)) as SessionInfo;
}
