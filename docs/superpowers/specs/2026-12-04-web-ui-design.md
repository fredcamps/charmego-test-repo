# Web admin UI design

Date: 2026-12-04. Status: draft, awaiting approval. Reviewed by a builder check; its
questions were settled from the code and are marked *(builder-check call)*.

## Intent

An admin opens a browser, logs in to a CharmeGo server, and manages it
without writing client code: databases, stores and their schemas, records,
graph exploration, search and analytics, users and privileges. Today the only
way to do any of this is a gRPC client built from `charmego.proto`.

## Goals

- A single-page app in `web-ui/` (TypeScript, React, Vite) that calls the
  existing gRPC API from the browser.
- gRPC-Web support in the Go server, so the browser can reach it with no
  extra process.
- Screens covering:
  - **Auth:** log in, log out, session expiry.
  - **Databases:** list, create, drop (the `default` database cannot be
    dropped; show the server's error).
  - **Stores:** list per database; create with engine (`graph`,
    `graph-olap`, `hnsw`, `diskann`), vector dimension and metric (vector
    engines only) and an optional schema (fields with type, required, enum
    values; allow-unknown; edge rule with min/max weight and forced
    direction); drop.
  - **Store details:** engine, vector dimension and metric, schema, record
    count (`DescribeStore`), and for graph stores the graph traits: how many
    nodes are directed vs undirected, edge count (directed and undirected),
    edge weight min/max/mean. *(Builder-check call)* The Details tab loads
    its own sample with `Search` (empty text, `k` = min(record count,
    10000)), independent of the Graph tab, and computes the traits from it.
    When the store holds more than 10000 records the screen says "based on
    N of M records" (`Search` returns records in insertion order, so it is
    the first N).
  - **Records:** insert, upsert, update, delete; view one by ID (`Get`).
    Batches (`DataService/Batch`) are not a screen in the first version.
  - **Graph view:** an interactive diagram of a graph store. Nodes from
    `Search` with empty text (up to `k` records, default 500, max 10000);
    directed relations drawn with arrows, weight shown as label and line
    thickness. Edge rule, used by both the graph view and the traits
    *(builder-check call, following how `internal/graph` stores
    relations)*: a relation between two undirected nodes is stored on both
    records; the pair counts and is drawn as **one undirected edge** (no
    arrow). Any other relation is stored only on its source record and is
    **one directed edge** from source to target (arrow). Clicking a node shows its metadata and edges; "expand" calls
    `Get` on its neighbors to add them to the view. Searching by text
    highlights or loads matching nodes.
  - **Search:** text search on graph stores; vector search on vector stores
    (vector pasted as comma-separated or JSON numbers, `k`), showing hits
    with distance.
  - **Analytics** (graph-olap stores): shortest path (highlighted in the
    graph view), breadth-first, PageRank, top by degree, connected
    components, count by field. Results as tables; shortest path and
    components also drawn on the graph.
  - **Users and privileges:** list users with superuser flag and grants,
    create user, drop user, change password, grant and revoke
    (`READ`/`WRITE`/`ADMIN` on a database or `*`).

## Non-goals

- New RPCs or changes to the proto contract. Everything above maps onto
  existing RPCs.
- Batch editor, schema changes on existing stores (the server cannot do
  them yet), replication (see TODO_LIST.md).
- Serving the built UI from the Go server. The UI is built and served
  separately (Vite dev server in development; any static host in
  production). Can be revisited later.
- TLS (tracked in TODO_LIST.md).
- Mobile layout; desktop browser only.

## Anti-goals

- The UI must not weaken the server's access control: every check stays on
  the server. The UI may hide actions the user cannot do, but never relies
  on hiding.
- Must not require a separate proxy (Envoy or similar) to run.
- The gRPC-Web endpoint must not change behavior of the native gRPC port.

## Constraints and facts

- Server: grpc-go v1.85, one `grpc.Server` with a chain of unary
  interceptors (`recoverPanics`, `authenticate`, `logCalls`), listening on
  `host:port` (default `127.0.0.1:9090`) through a connection-limiting
  listener (`max_connections`). All RPCs are unary.
- Auth: `AuthService/Login` returns a bearer token (12 h, in memory on the
  server) and its expiry; every other RPC needs
  `authorization: Bearer <token>`. A server restart invalidates all tokens.
- Permissions: database DDL and DCL need a superuser; store DDL needs
  `ADMIN` on the database; DML needs `WRITE`; DQL needs `READ`. There is no
  "who am I" RPC.
- The Go module vendors its dependencies (`vendor/`), so a new Go
  dependency needs `go mod vendor` and a commit of the vendored code.
- Settings live in `config/charmego.conf`, parsed by `internal/config`
  (unknown keys are errors; every setting has a default and a validator).
- Codegen: `internal/server/buf.gen.yaml` generates Go into
  `internal/server/gen`.

## Approaches considered

1. **gRPC-Web inside the Go server (chosen).** An HTTP handler that speaks
   gRPC-Web wraps the existing `grpc.Server` and listens on a second port.
   One process, no new deployment piece; costs a small amount of Go and one
   dependency.
2. **Envoy proxy in front of the server.** No Go changes, but an extra
   process to configure and run in development and production.

Dropped: a REST/JSON gateway (duplicates the whole API) and Vite's dev
proxy (cannot convert gRPC-Web to native gRPC).

The user picked approach 1.

## Design

### Server: gRPC-Web endpoint

- New settings in `internal/config` and `config/charmego.conf` under
  Network:
  - `web_port`: TCP port of the gRPC-Web endpoint on the same `host`.
    `0` (default) disables it. Must differ from `port`.
  - `web_allowed_origins`: comma-separated list of origins allowed by CORS
    (e.g. `http://localhost:5173`). Default empty: no cross-origin requests
    allowed. `*` allows any origin.
- An `http.Server` on `host:web_port` whose handler translates gRPC-Web
  (binary `application/grpc-web+proto`; text mode not needed) into calls on
  the same `grpc.Server`, so the interceptors, validation, auth and
  logging apply unchanged. CORS: answer preflight requests, allow the
  `authorization`, `content-type`, `x-grpc-web`, `x-user-agent` request
  headers, and expose `grpc-status` and `grpc-message`.
- `max_receive_message_length` also applies to the web endpoint.
  `max_connections` applies to each port separately *(builder-check call)*:
  the web endpoint gets its own `limitListener`, so browser connections
  never take slots from native gRPC clients; the documentation says the
  server can hold up to twice `max_connections` when both ports are on.
- `Server` gains a way to serve the web endpoint on a listener, and
  `GracefulStop`/`Stop` stop both. `cmd/server/main.go` opens the second
  listener when `web_port` is set.
- Tests: a gRPC-Web request reaches a service and gets the same status codes
  as native gRPC (e.g. `UNAUTHENTICATED` without a token); CORS preflight
  from an allowed origin succeeds and from another origin is refused;
  disabled by default.
- Docs: `docs/API.md` (connecting from a browser), `INTERNAL_PACKAGES.md`
  (server section, settings enforced).

### Client: `web-ui/`

- Vite + React + TypeScript, `npm` as package manager.
- TypeScript clients generated from
  `internal/server/proto/charmego/v1/charmego.proto` with buf
  (`@bufbuild/protoc-gen-es`), using `@connectrpc/connect` and
  `@connectrpc/connect-web` with the gRPC-Web transport. Generated code is
  committed under `web-ui/src/gen/` and regenerated by an npm script.
- Server URL from a Vite env variable (`VITE_CHARMEGO_URL`, default
  `http://127.0.0.1:9091`), shown on the login screen.
- Session: token kept in `sessionStorage`, attached to every call by a
  transport interceptor. On `UNAUTHENTICATED` the app returns to the login
  screen with a message. Logout calls `AuthService/Logout` and clears the
  token.
- Superuser detection: after login, call `ListUsers`; success means
  superuser (show database DDL and the Users section), `PERMISSION_DENIED`
  means not. Non-superusers still see what their grants allow.
- Errors: every failed call shows the gRPC status and message from the
  server.
- Graph view: Cytoscape.js (via a thin React wrapper).
- Layout: sidebar with databases and their stores; main area with tabs per
  store (Details, Records, Graph, Search, Analytics as applicable to the
  engine); a separate Users page.

## Left to the builder

- Which Go library implements the gRPC-Web translation (prefer a
  maintained one; whatever is chosen must wrap the existing `grpc.Server`
  so interceptors still run).
- Component library and styling (plain CSS or a small UI kit), routing
  library, data-fetching approach, graph layout algorithm.
- Client-side test tooling and how much to test; the server change needs Go
  tests as listed above.
- Exact default port for `web_port` in the shipped `charmego.conf`
  (example comments may suggest 9091).
