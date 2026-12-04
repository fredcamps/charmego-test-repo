# Web UI, Part 2: `charmego-webui` Backend — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Go web backend that serves the React app, a JSON API for every CharmeGo RPC, encrypted cookie sessions, and live SSE events fanned out from CharmeGo `Watch`, `Stats` and `Health`.

**Architecture:** `web-ui/backend` runs `web-ui/backend/webui`, an `http.Handler` holding one `*grpc.ClientConn` to CharmeGo. Sessions are stateless AES-256-GCM cookies carrying the user's own CharmeGo token. `/api/v1/rpc/<Service>/<Method>` resolves the method from the generated descriptors and invokes it with `protojson` bodies. `/api/v1/events` streams SSE; a hub shares one upstream `Watch` per (session token, database), one catalog feed per session, one `Stats` poll per superuser session, and one `Health` poll per instance.

**Tech Stack:** Go 1.26 standard library (`net/http`, `crypto/aes`, `crypto/cipher`), grpc-go, `google.golang.org/protobuf` (`protojson`, `protoregistry`). No new dependency.

**Spec:** [docs/superpowers/specs/2026-12-04-web-ui-design.md](../specs/2026-12-04-web-ui-design.md) (revision 2), section "2. `charmego-webui`".

**Parts:** part 2 of 3. Requires [part 1](2026-12-04-web-ui-1-server.md) (`List`, `MonitorService`). Part 3 ([React app](2026-12-04-web-ui-3-app.md)) consumes this API.

## Global Constraints

- Location (user's choice): Go code lives in `web-ui/backend/`, inside the root Go module (`github.com/fredcamps/charmego`), so it can import `internal/...` and use `vendor/`. `web-ui/backend/main.go` is `package main`; the library is `web-ui/backend/webui/` (`package webui`). Run with `go run ./web-ui/backend`.

- Flags and environment fallbacks exactly: `-listen`/`CHARMEGO_WEBUI_LISTEN` (`127.0.0.1:8080`), `-charmego`/`CHARMEGO_WEBUI_UPSTREAM` (`127.0.0.1:9090`), `-static-dir`/`CHARMEGO_WEBUI_STATIC` (`web-ui/frontend/dist`; empty disables), `-session-key`/`CHARMEGO_WEBUI_SESSION_KEY` (32 bytes base64; missing → random key + warning), `-tls-cert`, `-tls-key` (optional), `-secure-cookie` (default on when TLS is set).
- Cookie `charmego_session`: AES-256-GCM over JSON `{token, username, superuser, expiresAt}`, base64url; HttpOnly, `SameSite=Strict`, `Path=/`, Secure when configured, expires with the token.
- Every `/api/*` request except `GET /api/v1/events` requires header `X-CharmeGo-UI: 1` (else 403 `{code:"PERMISSION_DENIED", message:"missing X-CharmeGo-UI header"}`). No CORS headers are ever sent.
- RPC allowlist: every unary method of `DefinitionService`, `DataService`, `QueryService`, `ControlService`, plus `MonitorService.Health` and `MonitorService.Stats`. `AuthService/*` and `MonitorService/Watch` → 404.
- Error body `{code, message}` (gRPC code name in `UPPER_SNAKE`, server message). HTTP mapping: INVALID_ARGUMENT 400; UNAUTHENTICATED 401 (and clear cookie); PERMISSION_DENIED 403; NOT_FOUND 404; ALREADY_EXISTS, ABORTED 409; FAILED_PRECONDITION 412; RESOURCE_EXHAUSTED 413; UNAVAILABLE or upstream unreachable 503; anything else 500.
- SSE: `GET /api/v1/events?database=&store=&store=&stats=1`; event names `ready`, `change`, `catalog`, `stats` (every 2 s, superusers with `stats=1`), `health` (every 5 s), `reset`, `error`; comment heartbeat every 15 s. Payloads are `protojson` of `Change`, `CatalogChange`, `StatsResponse`, `HealthResponse`; `error` is `{code, message}`; `reset` is `{reason}`.
- Fan-out keys: (session token, database) for Watch; session token for catalog feed and Stats. Idle upstreams linger 10 s.
- Never log bodies, cookies or tokens. Request log: method, path, status, duration, username.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (omitted below).

## Review Focus

1. **CharmeGo restarted while browsers are open** (all tokens invalid, Watch streams drop): SSE clients get `reset`, reconnect, then `error` `UNAUTHENTICATED`; RPC calls return 401 and clear the cookie. Test in Task 3.
2. **Tampered, truncated, or other-key cookie** (another instance with a different key): treated as no session (401), never a 500 or a panic. Test in Task 1.
3. **A browser tab that stops reading its SSE stream**: must not stall the shared upstream or other tabs; that client is disconnected. Test in Task 3.
4. **Oversized or malformed JSON body, unknown fields, wrong method path** (`/api/v1/rpc/QueryService/Nope`, `GET` on rpc): 413 / 400 / 404 / 405 with a JSON error, nothing sent upstream. Test in Task 2.
5. **Last SSE tab closes and reopens within 10 s**: the upstream Watch is reused (one upstream `Watch` call total); after 10 s idle it is closed. Test in Task 3.

---

## File Structure

- `web-ui/backend/webui/options.go` — `Options`, flag/env parsing.
- `web-ui/backend/webui/session.go` — cookie codec, session middleware, login/logout/session handlers.
- `web-ui/backend/webui/rpc.go` — generic RPC endpoint, status mapping, JSON errors.
- `web-ui/backend/webui/hub.go` — upstream sharing (Watch, catalog feed, Stats, Health).
- `web-ui/backend/webui/events.go` — SSE endpoint.
- `web-ui/backend/webui/webui.go` — `New`, routing, CSRF, security headers, static files, logging.
- `web-ui/backend/webui/harness_test.go` — test harness with a real in-process CharmeGo over bufconn.
- `web-ui/backend/main.go`.
- `docs/WEBUI.md` — the backend's HTTP API and deployment notes.

---

### Task 1: Options, sessions, login and CSRF

**Files:**
- Create: `web-ui/backend/webui/options.go`, `web-ui/backend/webui/session.go`, `web-ui/backend/webui/webui.go` (skeleton routing), `web-ui/backend/webui/harness_test.go`, `web-ui/backend/webui/session_test.go`, `web-ui/backend/webui/options_test.go`

**Interfaces:**
- Produces:

```go
type Options struct {
	Listen, Upstream, StaticDir string
	SessionKey   []byte // 32 bytes
	TLSCert, TLSKey string
	SecureCookie bool
	Log          *slog.Logger
	Now          func() time.Time // tests; default time.Now
}
func ParseOptions(args []string, getenv func(string) string) (Options, []string /*warnings*/, error)
func New(opts Options, conn *grpc.ClientConn) (*Handler, error)  // Handler implements http.Handler
func (h *Handler) Close()                                       // ends hub upstreams and SSE streams

type session struct { Token, Username string; Superuser bool; ExpiresAt time.Time }
func (h *Handler) sealSession(s session) (string, error)
func (h *Handler) openSession(cookie string) (session, bool) // false for tampered, wrong key, malformed or expired
```

  Endpoints: `POST /api/v1/login` `{username, password}` → `Login` upstream; on success probe `ControlService/ListUsers` with the new token (`PERMISSION_DENIED` → not superuser), set cookie, respond `{username, superuser, expiresAt}` (expiresAt Unix seconds). `POST /api/v1/logout` → upstream `Logout` (ignore its error), clear cookie, 204. `GET /api/v1/session` → `{username, superuser, expiresAt}` or 401. Upstream calls carry `authorization: Bearer <token>` metadata.

  Test harness: `newHarness(t) *harness` builds a CharmeGo server (catalog with broker, auth with admin password, `server.New(..., server.WithBroker(b))`) on bufconn, a `grpc.ClientConn` to it, `webui.New`, and an `httptest.Server`; helpers `h.login(user, pass) *http.Client` (cookie jar) and `h.do(client, method, path, body any) (*http.Response, map[string]any)` which sets `X-CharmeGo-UI: 1`.

- [ ] **Step 1: Failing tests**

```go
func TestParseOptions_defaultsEnvAndFlags(t *testing.T) // flag beats env beats default; missing key → random 32 bytes + warning; bad base64 or wrong length → error; tls cert without key → error
func TestSession_roundTrip(t *testing.T)
func TestSession_rejectsTamperedAndForeign(t *testing.T) // flip a byte, truncate, seal with another key, non-base64, expired → openSession false (Review Focus 2)
func TestLogin_setsCookie(t *testing.T)                  // cookie HttpOnly, SameSite=Strict, Path=/, Expires ≈ token expiry; /session returns admin, superuser true
func TestLogin_badPassword(t *testing.T)                 // 401 {code:"UNAUTHENTICATED"}, no cookie
func TestLogin_nonSuperuser(t *testing.T)                // reader user → superuser false
func TestLogout_clearsCookie(t *testing.T)               // afterwards /session → 401 and the old cookie value is rejected upstream too (token logged out)
func TestCSRF_headerRequired(t *testing.T)               // POST /api/v1/login without header → 403; with header → 200
func TestNoCORSHeaders(t *testing.T)                     // request with Origin: http://evil.test → no Access-Control-* in response
```

- [ ] **Step 2: Run, expect FAIL** — `go test ./web-ui/backend/webui -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS** — `go test -race ./web-ui/backend/webui`.
- [ ] **Step 5: Commit** — `feat(webui): add options, cookie sessions and login`

---

### Task 2: Generic RPC endpoint

**Files:**
- Create: `web-ui/backend/webui/rpc.go`, `web-ui/backend/webui/rpc_test.go`
- Modify: `web-ui/backend/webui/webui.go` (route)

**Interfaces:**
- Consumes: session middleware (Task 1).
- Produces: `POST /api/v1/rpc/{service}/{method}` handler; `func httpStatus(c codes.Code) int`; `func writeError(w http.ResponseWriter, c codes.Code, msg string)`.

  Resolution: full name `charmego.v1.<service>`, looked up in `protoregistry.GlobalFiles` (the generated package is imported for its registration); method must exist, be unary, and be on the allowlist. Request: `http.MaxBytesReader` at 8 MiB → 413 `RESOURCE_EXHAUSTED`; `protojson.UnmarshalOptions{DiscardUnknown: false}` → errors 400 `INVALID_ARGUMENT` with the parse message; message types from `protoregistry.GlobalTypes`. Call `conn.Invoke(ctx, "/charmego.v1.<service>/<method>", req, resp)` with the session's bearer token and the request context. Response: `protojson.MarshalOptions{EmitUnpopulated: true}` (so zero counts appear), `Content-Type: application/json`. `Health` may be called without a session; everything else requires one (401 otherwise). Upstream `UNAUTHENTICATED` clears the cookie. Connection errors (`codes.Unavailable` from the transport) → 503 `{code:"UNAVAILABLE", message:"cannot reach CharmeGo"}`.

- [ ] **Step 1: Failing tests**

```go
func TestRPC_roundTrip(t *testing.T)          // CreateDatabase {"name":"shop"} → 200 {}; ListDatabases → names contains "shop"; DescribeStore of a new store → recordCount "0" present (EmitUnpopulated)
func TestRPC_statusMapping(t *testing.T)       // table: bad name 400 INVALID_ARGUMENT; duplicate 409 ALREADY_EXISTS; drop default 412; missing store 404; reader CreateStore 403
func TestRPC_refusals(t *testing.T)            // AuthService/Login 404; MonitorService/Watch 404; QueryService/Nope 404; Unknown/Get 404; GET 405; body "{" 400; unknown field 400; 9 MiB body 413 — upstream call count unchanged (Review Focus 4)
func TestRPC_requiresSession(t *testing.T)     // no cookie → 401; Health without cookie → 200
func TestRPC_upstreamUnauthenticated(t *testing.T) // revoke token upstream (Logout via grpc) → 401 and Set-Cookie clears charmego_session
func TestRPC_upstreamDown(t *testing.T)        // stop CharmeGo → 503 UNAVAILABLE
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./web-ui/backend/webui` → PASS.
- [ ] **Step 5: Commit** — `feat(webui): add generic JSON RPC endpoint`

---

### Task 3: Hub and SSE events

**Files:**
- Create: `web-ui/backend/webui/hub.go`, `web-ui/backend/webui/events.go`, `web-ui/backend/webui/hub_test.go`, `web-ui/backend/webui/events_test.go`

**Interfaces:**
- Consumes: generated `MonitorServiceClient`, `WatchEvent`, `StatsResponse`, `HealthResponse` (part 1).
- Produces:

```go
type hub struct{ /* conn, linger, clock, maps keyed below */ }
type sinkEvent struct { Name string; Data []byte } // one SSE event
type sink chan sinkEvent                             // per SSE client, buffered 256

func newHub(conn *grpc.ClientConn, linger time.Duration, log *slog.Logger) *hub
// subscribeWatch attaches s to the shared upstream for (token, database); the
// upstream is opened on first use. If the upstream is already ready, a
// "ready" event is sent to s immediately. Returns a detach func.
func (h *hub) subscribeWatch(token, database string, s sink) (detach func())
func (h *hub) subscribeCatalog(token string, s sink) (detach func())
func (h *hub) subscribeStats(token string, s sink) (detach func())   // poll every 2 s while attached
func (h *hub) subscribeHealth(s sink) (detach func())               // one poll every 5 s per instance
func (h *hub) upstreamCount() int                                   // open Watch streams + pollers, for tests
func (h *hub) close()
```

  Upstream outcomes: Watch `RESOURCE_EXHAUSTED`, `NOT_FOUND`, `UNAVAILABLE`, or transport loss → send `reset {reason}` to every attached sink and drop the upstream (clients reconnect and resubscribe). `UNAUTHENTICATED`, `PERMISSION_DENIED` → `error {code,message}` to attached sinks. A sink whose buffer is full is removed and its SSE response ended (Review Focus 3). With zero sinks, an upstream is closed after `linger` (10 s in production; tests inject a short value).

  SSE handler: requires a session (401 JSON otherwise); `database` may be empty (catalog feed only); `store` values filter change and store-level catalog events locally; `stats=1` honored only for superusers. Every stream subscribes to the catalog feed and health. Headers: `Content-Type: text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no`. Writes `event: <name>\ndata: <json>\n\n`, flushes after each; `: ping\n\n` every 15 s.

- [ ] **Step 1: Failing tests** (SSE client helper reading events from `httptest` responses):

```go
func TestEvents_readyThenChange(t *testing.T)        // open events?database=shop; ready; insert via RPC → change with store name and record
func TestEvents_storeFilter(t *testing.T)
func TestEvents_catalogAndHealth(t *testing.T)       // create store → catalog STORE_CREATED; health event within 6 s
func TestEvents_statsOnlyForSuperuser(t *testing.T)  // reader with stats=1 → no stats event in 5 s; admin → stats within 3 s
func TestHub_sharesUpstreamPerSession(t *testing.T)  // 3 tabs same cookie + same db → 1 upstream Watch; a second login session → 2
func TestHub_lingerReuse(t *testing.T)               // linger 300ms: close and reopen within 100ms → still 1 upstream Watch opened in total; idle 500ms → upstreamCount 0 (Review Focus 5)
func TestHub_slowSinkDropped(t *testing.T)           // one sink never drained + 1000 inserts → that stream ends; a second tab receives all 1000 (Review Focus 3)
func TestEvents_charmegoRestart(t *testing.T)        // stop CharmeGo server → reset; restart a fresh server on the same bufconn → reconnect gets error UNAUTHENTICATED (Review Focus 1)
func TestEvents_databaseDropped(t *testing.T)        // reset {reason:"database dropped"}
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./web-ui/backend/webui` → PASS.
- [ ] **Step 5: Commit** — `feat(webui): stream live events over SSE with shared upstreams`

---

### Task 4: Static files, security headers, binary and docs

**Files:**
- Modify: `web-ui/backend/webui/webui.go`; Create: `web-ui/backend/webui/webui_test.go`, `web-ui/backend/main.go`, `docs/WEBUI.md`
- Modify: `INTERNAL_PACKAGES.md` (new `webui` section, dependency table), `README.md` (how to run both programs), `TODO_LIST.md` (tick the backend item)

**Interfaces:**
- Consumes: everything above.
- Produces: `web-ui/backend` binary.

  Static: when `StaticDir` is set, serve files from it; a `GET` for a path outside `/api/` with no file extension and no matching file returns `index.html` (client routes). Missing `StaticDir` directory at start → error. Headers on every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`. Request logging middleware per Global Constraints.

  `main`: parse options, print warnings, `grpc.NewClient(upstream, insecure)` (TLS to CharmeGo is a TODO item), `ListenAndServe` or `ListenAndServeTLS`, SIGINT/SIGTERM → `http.Server.Shutdown` with 10 s timeout and `Handler.Close()` (SSE streams end so shutdown completes).

- [ ] **Step 1: Failing tests**

```go
func TestStatic_spaFallback(t *testing.T)   // temp dir with index.html and app.js: "/" and "/db/shop/g" → index.html; "/app.js" → js; "/missing.js" → 404; "/api/v1/nope" → 404 JSON
func TestSecurityHeaders(t *testing.T)      // present on static, API and SSE responses
func TestRequestLog_noSecrets(t *testing.T) // after login and an RPC, log buffer contains username and path but not the password, cookie value or token
func TestClose_endsSSE(t *testing.T)        // open stream, Close() → stream ends within 1 s
```

- [ ] **Step 2: Run, expect FAIL.** **Step 3: Implement.** **Step 4: Run** `go test -race ./...` → PASS.
- [ ] **Step 5: Manual check** — `CHARMEGO_ADMIN_PASSWORD=secret go run ./cmd/server` and `go run ./web-ui/backend -static-dir ""`; `curl -c jar -H 'X-CharmeGo-UI: 1' -d '{"username":"admin","password":"secret"}' localhost:8080/api/v1/login`, then `curl -b jar -N localhost:8080/api/v1/events?database=default` shows `ready` and `health` events; Ctrl-C stops cleanly.
- [ ] **Step 6: Docs** — `docs/WEBUI.md`: running, flags, deployment behind a load balancer (shared session key; CharmeGo on a private network), endpoints with request/response examples, SSE events, status mapping, CSRF header, security notes (TLS to CharmeGo pending).
- [ ] **Step 7: Commit** — `feat(webui): serve the app with security headers; add web-ui/backend`
