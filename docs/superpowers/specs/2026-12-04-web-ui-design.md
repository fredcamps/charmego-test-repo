# Web admin UI design

Date: 2026-12-04. Status: **revision 2, approved 2026-12-04.** Replaces
revision 1 (gRPC-Web in the database server, approved earlier the same day),
after the goals grew to include real-time monitoring and the user chose a
separate web backend.

## Intent

An admin opens a browser, logs in, and manages and watches a CharmeGo server
without writing client code: databases, stores and schemas, records, graph
exploration, search and analytics, users and privileges, all updated live as
data changes, next to the server's health and load.

The three goals that shaped the architecture, in the user's words:
**scalability, replication and security.**

## Goals

- **Live:** changes to data (records, graph nodes and edges) and to the
  catalog (stores and databases created or dropped) appear in the open UI
  within about a second, without reloading. Health and load are shown live.
- **Operations:** everything revision 1 covered:
  - log in and out
  - databases: list, create, drop
  - stores: create with engine, vector dimension and metric, and schema;
    drop
  - store details: engine, dimension, metric, schema, record count, graph
    traits
  - records: get, insert, upsert, update, delete
  - interactive graph view
  - search: text and vector
  - graph analytics
  - users and grants
- **CharmeGo gains** a paged `List` RPC, a change feed (`Watch`) and health and stats RPCs, usable
  by any gRPC client, not only the UI. The change feed is the first building
  block of the replication change stream in TODO_LIST.md.
- **Secure by default:**
  - CharmeGo can stay on a private network; only the web backend faces
    browsers.
  - The browser never holds a CharmeGo token.
  - CharmeGo's grants remain the only access control.

## Non-goals

- Durable or resumable change feed: events are delivered while connected; a
  client that disconnects or falls behind reloads (see Watch). Durability and
  resume come with replication.
- Routing reads to replicas: there are no replicas yet. The backend is
  structured so this can be added (one place creates CharmeGo connections).
- TLS between the backend and CharmeGo (tracked in TODO_LIST.md; becomes
  required before production because this hop now crosses a network).
- Batch editor, schema changes on existing stores, mobile layout.
- Historical metrics storage or charts beyond what the UI keeps in memory
  while open (last 10 minutes).

## Anti-goals

- The backend must not act with more power than the logged-in user: no
  shared superuser or service account for user actions or for watching.
- No CharmeGo token or password in browser storage or readable by
  JavaScript.
- The UI's load must not grow CharmeGo's load per open tab: several tabs of
  one user share upstream streams.
- The native gRPC API keeps its current behavior; existing tests keep
  passing.

## Approaches considered

| | A. Separate Go web backend | B. HTTP/JSON + SSE inside CharmeGo | C. gRPC-Web only |
|---|---|---|---|
| Processes | 2 | 1 | 1 + static host |
| Exposed to browsers | backend only | database | database |
| Token location | backend (encrypted cookie) | cookie | browser storage |
| UI load lands on | backend | database | database |
| Replication fit | backend can route reads | per node | browser must route |
| New code | most | medium | least |

**Chosen: A**, because it is the only option where the database never faces
browsers and the token never reaches them (security), UI load scales on its
own instances (scalability), and one backend can later route reads to
replicas (replication). Cost: a second process and an extra network hop.

## Architecture

```
browser ──HTTPS: JSON + SSE──▶ charmego-webui (1..n instances) ──gRPC──▶ charmego
         (one origin: static app,                                   (private network)
          /api/*, /api/v1/events)
```

Three parts:

1. **CharmeGo server additions:** a change feed and monitoring RPCs.
2. **`charmego-webui`:** a new Go program in this repo
   (`web-ui/backend`, `web-ui/backend/webui`).
3. **`web-ui/`:** the React app, served by the backend in production.

### 1. CharmeGo additions

#### Change capture

- **Every record a write changes produces an event**, not only the record
  that was written *(builder-check call)*. In graph stores one write can
  change neighbors:
  - a relation between two undirected nodes is stored on both records
  - deleting a node strips the edges pointing at it from every other
    record

  The event stream is a true account of what is stored, which replication
  will need later.
- **Where it is captured:** the engines report what each committed write
  touched, because a wrapper around `store.Store` cannot see neighbors.
  - **Graph:** `graph.Tx` already records every node it touches in its
    undo log. On commit it reports the touched keys.
  - **Vector stores:** the written IDs.
  - `store` exposes this through a commit callback in `store.Config`
    (`OnCommit func(Commit)`). `Commit` lists the changed records, each
    with its state after the write (a deleted record is reported by ID).
    The callback runs after the write is durable and before the write
    call returns, while the engine's write lock is held.
  - `catalog` sets the callback for every store it opens and forwards each
    commit to an in-process broker.
  - A failed or rolled-back write reports nothing.
- **Order:** commits of one store are reported in commit order, because the
  callback runs under the engine's write lock. There is no ordering
  guarantee across stores.
- **Records in events:** insert, upsert and update events carry the full
  record as stored after the write. A neighbor whose edges changed is
  reported as `UPDATE`. A delete event carries the ID only.
- `Apply` publishes its events together, after the batch commits, with a
  shared batch ID.
- **Catalog changes** are published by `catalog`: store created, store
  dropped, database created, database dropped.
- **Grant changes** are published by `Auth` (grant, revoke, user dropped,
  superuser created) to the affected user's catalog feed, so that user's
  database list follows their access *(builder-check call)*.
- **Broker:** each subscriber has a bounded queue (1024 events). Publishing
  never blocks a writer. When a subscriber's queue is full, the broker drops
  it and the stream ends with a `lagged` signal (below).

#### New RPC: `QueryService.List` (user's choice)

```proto
// READ on the database. Records in ID order, one page at a time.
rpc List(ListRequest) returns (ListResponse);

message ListRequest {
  StoreRef store = 1;  // required
  uint32 page_size = 2; // 1-1000; 0 means 100
  // Empty for the first page; otherwise next_page_token of the previous
  // response.
  string page_token = 3;
}
message ListResponse {
  repeated Record records = 1;
  string next_page_token = 2; // empty on the last page
}
```

- Works for every engine. Order is by ID: string order for graph stores,
  numeric order for vector stores.
- The page token is opaque to clients and encodes the last ID returned.
  The next page starts after that ID, so paging holds no server state and
  stays correct under concurrent writes:
  - a record inserted behind the cursor is not returned
  - a record inserted ahead of the cursor is returned
  - a deleted record is never returned
  - each record appears at most once
- A malformed token is `INVALID_ARGUMENT`.
- `store.Store` gains `List(after string, limit int) ([]Record, error)`.
  - The graph engine scans its node index.
  - `diskann` builds on `ScanMetadata` plus `Get` for the vector.
  - `hnsw` scans its metadata map.
- Each page costs a scan of the store to pick the next IDs. That is fine for
  an admin UI; a sorted index is a later optimization (TODO_LIST.md).

#### New proto service: `MonitorService`

```proto
service MonitorService {
  // No token needed: for load balancers and the web backend.
  rpc Health(HealthRequest) returns (HealthResponse);
  // Superuser.
  rpc Stats(StatsRequest) returns (StatsResponse);
  // READ on the database. Server streaming.
  rpc Watch(WatchRequest) returns (stream WatchEvent);
}
```

- **`Health`**
  - Returns `status`: `SERVING`, or `NOT_SERVING` while shutting down.
  - Also returns the server version and uptime.
- **`Stats`** returns:
  - uptime
  - open native connections and `max_connections`
  - RPCs in flight
  - per RPC method: total calls, errors, and calls in the last 60 seconds
  - latency of the last 60 seconds: mean and p99 per method
  - Go runtime: goroutines, heap in use, total memory from the OS, GC count
  - per database: store count and total records
  - active `Watch` streams
- **`Watch(database, stores[])`** streams `WatchEvent`s for one database.
  An empty `stores` means all stores of that database.
- **`Watch` with an empty `database`** is the catalog feed
  *(builder-check call)*. It needs only a valid session and carries
  `DATABASE_CREATED` and `DATABASE_DROPPED` for databases the caller may
  see (superusers: all; others: those they hold a grant on). It also
  carries `ACCESS_CHANGED` when the caller's own grants change, after
  which the client reloads its database list.
  - The first message is `{ready: {}}`, sent after the subscription is in
    place. A client that loads data after seeing `ready` misses nothing
    committed later.
  - A `WatchEvent` has one of:
    - `change`: store, kind (`INSERT`, `UPSERT`, `UPDATE`, `DELETE`),
      record or ID, batch ID, and server time
    - `catalog`: kind (`STORE_CREATED`, `STORE_DROPPED`,
      `DATABASE_CREATED`, `DATABASE_DROPPED`, `ACCESS_CHANGED`) with the
      store or database name
    - `ready`
  - `RESOURCE_EXHAUSTED` ends the stream when the subscriber fell behind.
    The client must reload its view and watch again.
  - The stream ends with `NOT_FOUND` when the database is dropped.
  - Revoking the user's grant or ending the user's session ends their
    streams: `PERMISSION_DENIED` or `UNAUTHENTICATED`, checked at least every
    5 seconds.
  - A reserved `sequence` field (always 0 for now) leaves room for resumable
    watching when replication adds a durable log.
- The authentication interceptor gains a stream variant so `Watch` is
  authenticated like unary calls. `Health` is exempt like `Login`.

### 2. `charmego-webui` (web backend)

- **Run:** `go run ./web-ui/backend`, configured by flags, each with an
  environment variable fallback:

  | Flag | Environment variable | Default |
  |---|---|---|
  | `-listen` | `CHARMEGO_WEBUI_LISTEN` | `127.0.0.1:8080` |
  | `-charmego` | `CHARMEGO_WEBUI_UPSTREAM` | `127.0.0.1:9090` |
  | `-static-dir` | `CHARMEGO_WEBUI_STATIC` | `web-ui/frontend/dist`; empty disables static serving |
  | `-session-key` | `CHARMEGO_WEBUI_SESSION_KEY` | none |
  | `-tls-cert` / `-tls-key` | | none |
  | `-secure-cookie` | | on when TLS is set |

  - The session key is 32 bytes, base64. All instances behind a load
    balancer must share it. Without one, a random key is generated and a
    warning logged (fine for development).
  - The TLS flags are optional; without them, terminate TLS at a proxy.
- **Sessions are stateless**, so any instance serves any request:
  - `POST /api/v1/login` with `{username, password}` calls CharmeGo `Login`.
    On success it sets cookie `charmego_session`: the CharmeGo token,
    username, expiry and superuser flag, encrypted and authenticated with
    AES-256-GCM. The cookie is HttpOnly, `SameSite=Strict`, Secure when
    configured, and expires with the token.
  - Superuser detection probes `ListUsers` once at login, as in revision 1.
  - `POST /api/v1/logout` calls CharmeGo `Logout` and clears the cookie.
  - `GET /api/v1/session` returns `{username, superuser, expiresAt}` or 401.
- **CSRF protection:**
  - Every `/api/*` request except `GET /api/v1/events` must carry the header
    `X-CharmeGo-UI: 1`.
  - The backend sends no CORS headers, so other sites cannot send that
    header.
  - Together with `SameSite=Strict`, this blocks cross-site requests.
- **Generic RPC endpoint:** `POST /api/v1/rpc/<Service>/<Method>`, for
  example `/api/v1/rpc/DefinitionService/CreateStore`.
  - The body is the request message in protobuf JSON (`protojson`); the
    response is the response message in protobuf JSON.
  - It is one handler for every unary RPC: it resolves the method from the
    generated descriptors and calls CharmeGo with the session's token.
  - Allowed: every unary method of `DefinitionService`, `DataService`,
    `QueryService`, `ControlService`, and `MonitorService.Stats`/`Health`.
  - Refused with 404: `AuthService` (handled by login and logout) and
    `Watch` (handled by events).
  - Errors are JSON `{code, message}`, where `code` is the gRPC code name and
    `message` the server's message. HTTP status mapping:

    | HTTP status | gRPC codes |
    |---|---|
    | 400 | INVALID_ARGUMENT |
    | 401 | UNAUTHENTICATED (also clears the cookie) |
    | 403 | PERMISSION_DENIED |
    | 404 | NOT_FOUND |
    | 409 | ALREADY_EXISTS, ABORTED |
    | 412 | FAILED_PRECONDITION |
    | 413 | RESOURCE_EXHAUSTED |
    | 503 | UNAVAILABLE, or CharmeGo unreachable |
    | 500 | anything else |

- **Live events:** `GET /api/v1/events?database=<db>&store=<s>&store=<s>&stats=1`
  - The browser opens one SSE stream per tab and reconnects with new query
    parameters when its view changes.
  - SSE event types:
    - `change`, `catalog`: a Watch event as JSON
    - `ready`: after the upstream Watch is ready
    - `stats`: a `StatsResponse` as JSON every 2 s; only with `stats=1` and
      only for superusers
    - `health`: every 5 s, for everyone
    - `reset`: upstream lagged, the database was dropped, or the connection
      to CharmeGo was lost; the client reloads its view and reconnects
    - `error`: `{code, message}`, then the stream closes
  - A comment line every 15 s keeps proxies from closing the stream.
- **Fan-out:**
  - Within one instance, all SSE streams of the same **login session** and
    database share one upstream `Watch`, opened with that session's token
    *(builder-check call)*. Sharing per session rather than per user means
    logging out in one browser never cuts off another browser's live view.
  - Every SSE stream also receives the catalog feed. One upstream catalog
    `Watch` is shared per session.
  - All superuser streams of the same session share one `Stats` poll.
  - A shared upstream stays open 10 s after its last subscriber leaves, so
    quick reconnects reuse it.
  - So CharmeGo carries one Watch per active login session per database
    per backend instance, plus one catalog Watch per session, not one per
    tab.
  - *(Design call: per-user rather than one shared service account, per the
    anti-goal. For a few admins this costs little; a read-only service
    account can be revisited if many users watch at once.)*
- **Static files:** serves `-static-dir` with `index.html` as the fallback
  for client routes. In development, Vite serves the app and proxies
  `/api` to the backend, so dev and production share one origin and the
  same cookie behavior.
- **Logging:** each request is logged with method, path, status, duration
  and username. Bodies and cookies are never logged.

### 3. `web-ui/` (React app)

- Vite, React and TypeScript, as in revision 1. TypeScript message types
  are generated from `charmego.proto` with buf (`@bufbuild/protoc-gen-es`)
  and committed under `web-ui/frontend/src/gen/`. Requests and responses use the
  generated `toJson`/`fromJson`, so the app is typed end to end with no
  gRPC library in the browser.
- **Live data:** one `EventSource` per tab, managed by a provider that
  rebuilds the URL when the open database and store change.
  - On `reset`: reload the current view's data, then resubscribe.
  - On `ready`: the open view reloads its data. Loading after `ready`
    guarantees no gap.
- **Screens:** everything in revision 1's Goals, plus:
  - **Dashboard** (home page):
    - health badge
    - superusers only: sparklines over the last 10 minutes for calls per
      second, error rate, p99 latency, heap and goroutines, plus a table of
      databases with stores and records and the busiest RPC methods
    - a live feed of the latest 100 changes in the selected database
  - **Records list:** the Records tab pages through all records with
    `List` (page size 50, Next and Previous; Previous keeps a stack of
    tokens) and keeps the lookup by ID.
  - **Live records:** with live mode on, the shown page and an open record
    follow change events:
    - updated rows change in place
    - deleted rows disappear
    - an inserted record whose ID falls inside the shown page's ID range
      (or after it, on the last page) is added in order
    - a "live" toggle pauses updates
  - **Live graph:**
    - inserted nodes and edges appear in the graph view, updated ones
      change, and deleted ones are removed
    - changed elements flash briefly
    - nodes outside the loaded set are added as placeholders only when an
      event's edges touch loaded nodes
    - "Load more" pages through `List` (1000 nodes per page), so a store
      larger than 10000 records can be explored past the `Search` limit
  - **Live catalog:** the sidebar's database and store lists follow
    catalog events, including access gained or lost.
- Unchanged from revision 1:
  - the edge rule for graphs
  - the graph traits sample ("based on N of M records"), now loaded
    through `List`, up to 10000 records
  - Cytoscape.js for the graph view
  - error display (`Code: message`)
  - return to login with a notice when the session expires

## Constraints and facts

- **CharmeGo server:**
  - grpc-go v1.85; only unary interceptors today (`recoverPanics`,
    `authenticate`, `logCalls`)
  - dependencies are vendored (`vendor/`): a new Go dependency needs
    `go mod vendor`
  - auth tokens last 12 h, live in memory, and are lost on restart
  - permissions: database DDL and DCL need a superuser; store DDL needs
    `ADMIN`; DML needs `WRITE`; DQL needs `READ`
- **The backend** uses only the standard library plus the grpc and protobuf
  modules already in `go.mod` (protojson, protoregistry, dynamic
  invocation). It adds no new Go dependency. Session cookie encryption
  uses `crypto/aes` and `crypto/cipher` from the standard library.
- **Settings:** CharmeGo settings stay in `config/charmego.conf`. The web
  backend uses flags, so it does not need to share CharmeGo's settings
  format.
- **Browsers:** HTTP/1.1 allows about 6 connections per origin, so the app
  uses exactly one SSE stream per tab.

## What this replaces from revision 1

- No gRPC-Web endpoint and no `web_port`/`web_allowed_origins` settings in
  CharmeGo.
- No CORS anywhere; one origin.
- No token in `sessionStorage`; an encrypted HttpOnly cookie instead.

## Left to the builder

- Package layout inside `web-ui/backend/webui`, and where the broker lives (for
  example a new `internal/changefeed`), as long as `store` does not import
  `catalog`.
- How latency percentiles are computed (a fixed-bucket histogram per method
  over a 60 s ring is enough).
- The UI's component library and styling, its routing library, its
  sparkline implementation (plain SVG is fine), and its graph layout.
- Exact JSON shapes of the session endpoint and SSE payloads beyond what is
  stated, as long as they are documented in `docs/WEBUI.md`.
- Test tooling for the UI and how much of it to cover. Go parts need tests
  for: event order and content per store, no event on a failed write,
  neighbor records reported (undirected mirror, edges stripped on delete),
  broker overflow → `RESOURCE_EXHAUSTED`, Watch permission and revocation,
  the catalog feed filtered by grants,
  Health without a token, cookie tampering rejected, the CSRF header
  enforced, RPC allowlist and status mapping, fan-out sharing one upstream
  per user and database.
