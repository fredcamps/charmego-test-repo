# Web backend

`web-ui/backend` is the HTTP backend of the web admin UI. It serves the
frontend, a JSON API and live events (Server-Sent Events), and calls CharmeGo
over gRPC with each logged-in user's own token. The token lives in an
encrypted cookie, so the backend keeps no session state and every permission
check stays in CharmeGo. The library is `web-ui/backend/webui`; the program is
`web-ui/backend/main.go`.

## Running

```bash
# 1. CharmeGo (default 127.0.0.1:9090). The admin password needs 8+ bytes.
CHARMEGO_ADMIN_PASSWORD=change-me-now go run ./cmd/server

# 2. The web backend (default http://127.0.0.1:8080).
go run ./web-ui/backend -static-dir ""
```

`-static-dir ""` is required until the frontend has been built: the default
`web-ui/frontend/dist` must exist, and `npm run build` in `web-ui/frontend`
creates it.

SIGINT or SIGTERM stops the backend: open event streams end, then the HTTP
server shuts down (10 s limit).

### Flags

Each flag falls back to an environment variable, then to the default.

| Flag | Environment | Default |
|---|---|---|
| `-listen` | `CHARMEGO_WEBUI_LISTEN` | `127.0.0.1:8080` |
| `-charmego` | `CHARMEGO_WEBUI_UPSTREAM` | `127.0.0.1:9090` |
| `-static-dir` | `CHARMEGO_WEBUI_STATIC` | `web-ui/frontend/dist` (set but empty disables static files) |
| `-session-key` | `CHARMEGO_WEBUI_SESSION_KEY` | none: a random key and a warning |
| `-tls-cert`, `-tls-key` | none | off; set both or neither |
| `-secure-cookie` | none | on when TLS is set |

The session key is 32 bytes, base64 encoded (`openssl rand -base64 32`). A
missing `-static-dir` directory is a start-up error.

## Deployment behind a load balancer

- Give every backend instance the **same** session key. A cookie made by one
  instance is then valid on all of them, so no sticky sessions are needed. A
  cookie made with another key is treated as no session (401).
- Keep CharmeGo on a private network; only the backend is exposed. Terminate
  TLS at the load balancer or with `-tls-cert`/`-tls-key`, and set
  `-secure-cookie` if TLS ends before the backend.
- Turn off response buffering for `/api/v1/events` (the backend sends
  `X-Accel-Buffering: no`) and allow long-lived connections.

## Security

- Cookie `charmego_session`: AES-256-GCM over `{token, username, superuser,
  expiresAt}`, base64url; `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure`
  when configured, expiring with the token.
- **CSRF header:** every `/api/*` request except `GET /api/v1/events` needs
  `X-CharmeGo-UI: 1`, else 403 `PERMISSION_DENIED`. No CORS headers are sent.
- Every response carries `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: same-origin`, `X-Frame-Options: DENY` and a
  `Content-Security-Policy` of `default-src 'self'; style-src 'self'
  'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors
  'none'`.
- The request log has method, path, status, duration and username. Bodies,
  cookies, tokens and passwords are never logged.
- **TLS between the backend and CharmeGo is not implemented yet** (the
  connection is plaintext; see `TODO_LIST.md`). Run both on one host or a
  private network until it is.

## Endpoints

Bodies are JSON. Errors are `{"code": "NOT_FOUND", "message": "..."}` with
the gRPC code name in `UPPER_SNAKE`. Any unmatched `/api/*` path returns 404
`NOT_FOUND` as JSON.

### Session

```
POST /api/v1/login    {"username":"admin","password":"..."}
  200 {"username":"admin","superuser":true,"expiresAt":1796475433}  + Set-Cookie
POST /api/v1/logout   -> 204, cookie cleared, token revoked in CharmeGo
GET  /api/v1/session  -> 200 same body as login, or 401 UNAUTHENTICATED
```

`/session` confirms the token with CharmeGo (one `DefinitionService/ListDatabases`
call), so a session that died upstream (CharmeGo restarted, token revoked,
user dropped) answers 401 and the cookie is cleared. If CharmeGo is
unreachable it answers 503 and keeps the cookie. On any 401, or an SSE
`error` event with `UNAUTHENTICATED`, a client goes to the login screen;
`POST /api/v1/logout` is safe to call with a dead token. Every `/api/`
response carries `Cache-Control: no-store`.

### Generic RPC

```
POST /api/v1/rpc/{Service}/{Method}
```

The body is the protobuf request as JSON (field names as in the proto, either
the proto name or lowerCamel; unknown fields rejected, at most 8 MiB); the
answer is the response as JSON with lowerCamelCase names (for example
`expiresAt`, `batchId`, `timeUnixMs`) and default values included. Allowed: every unary method of `DefinitionService`,
`DataService`, `QueryService` and `ControlService`, plus
`MonitorService/Health` and `MonitorService/Stats`. `AuthService/*` and
`MonitorService/Watch` return 404. Only `Health` works without a session.

```
POST /api/v1/rpc/QueryService/Get
{"store":{"database":"shop","store":"products"},"id":"p1"}
-> 200 {"record": {...}}
```

### Status mapping

| gRPC code | HTTP |
|---|---|
| `INVALID_ARGUMENT` | 400 |
| `UNAUTHENTICATED` | 401 (the cookie is cleared) |
| `PERMISSION_DENIED` | 403 |
| `NOT_FOUND` | 404 |
| `ALREADY_EXISTS`, `ABORTED` | 409 |
| `FAILED_PRECONDITION` | 412 |
| `RESOURCE_EXHAUSTED` | 413 |
| `UNAVAILABLE`, CharmeGo unreachable | 503 |
| anything else | 500 |

A non-POST to an RPC path is 405; a malformed body is 400.

### Live events

```
GET /api/v1/events?database=shop&store=products&store=orders&stats=1
```

`database` adds that database's record changes (limited to the `store`
values, if any). `stats=1` adds statistics for superusers. Every stream also
carries the catalog feed and health. Events:

| Event | Payload | When |
|---|---|---|
| `ready` | `{}` | sent once, when every requested feed is open |
| `change` | `Change` (protojson) | a record changed |
| `catalog` | `CatalogChange` | a database, store or grant changed |
| `stats` | `StatsResponse` | every 2 s, superusers with `stats=1` |
| `health` | `HealthResponse` | every 5 s |
| `reset` | `{"reason": "..."}` | the stream must be reopened |
| `error` | `{"code","message"}` | the stream is over |

A `: ` comment heartbeat is sent every 15 s. Streams are shared: the backend
opens one upstream feed per (session, database) and per session for the
catalog and statistics, and keeps an idle feed for 10 s, so a tab that
reloads does not reopen it.

- **Health:** when CharmeGo is unreachable, `health` reports `NOT_SERVING`.
- **`reset`** ends the stream; reconnect (the browser does this on its own).
  Reasons: `"lagged"` (the client read too slowly), `"database dropped"`, `"database renamed"`, and
  `"upstream unavailable"` (CharmeGo went away, or the backend is shutting
  down; sent with `retry: 5000`, so the browser waits 5 s).
- **`error`** ends the stream for `UNAUTHENTICATED` (the session ended, for
  example after a CharmeGo restart), `PERMISSION_DENIED`, `INVALID_ARGUMENT`,
  or a missing database. **Clients must not reconnect automatically after `error`**:
  log in again or fix the request first. A request with no valid session
  gets a plain 401 JSON response instead of a stream.

### Sidebar

The sidebar is one tree: `Dashboard` (`/`), `Users` (`/users`, superusers
only), `Databases` (`/databases`), then each database (`/databases/<name>`)
with its stores under it (`/db/<database>/<store>`). Every entry is a link and
the current page is marked.

### Databases screen

`/databases` lists the databases the session can see, with the access summary
column for superusers; superusers also create and delete databases there.
`/databases/<name>` shows the database's stores (create and drop are open to
everyone; the server enforces ADMIN and a refusal shows inline) and, for
superusers only, the rename form and the Access section that grants or revokes
a privilege per user. The Access table and the summary refresh after your own
changes and on reconnect, but not when another superuser changes a grant,
because the server sends `ACCESS_CHANGED` only to the affected user; reload the
page to see their changes. Open database and store pages follow a rename
through the live `catalog` events and show "This database was deleted" with a
link back to `/databases` after a delete.

### Store pages

A store page has the tabs `Details | Records | Search | Graph`, plus
`| Analytics` for `graph-olap`. Graph appears only for the `graph` and
`graph-olap` engines. The current tab is plain text; the others are links, and
a store URL with no tab shows Details. Search rows have Edit and Delete
buttons next to each hit; like the Records tab, they save at once. The ID of
an existing record is fixed: its input is disabled when you edit it, and only
a new record's ID can be typed.

**Details preview.** For graph stores the Details tab shows a read-only
preview above the store details: up to 200 nodes (the first page of `List`),
kept current by live changes (a change that would add a node beyond 200 is
ignored). Clicking a node shows its key, metadata and edges in a side panel
with no inputs. The link `Open in Graph tab` goes to
`/db/<db>/<store>/graph`. The preview code is loaded only for graph stores.

### Graph canvas editor

`/db/<db>/<store>/graph` draws the store as a graph (Cytoscape) and edits it
on the canvas. It loads 500 nodes, then 1000 more per `Load more`, up to
10000; neighbours that are not loaded appear as dashed placeholders, and
`Expand` fetches them. Text search highlights matches.

- **Editing gestures** (there are no modes):
  - Click blank canvas: a key prompt opens; Enter adds the node where you
    clicked and opens it in the inspector. New nodes are directed unless the
    schema sets `edges.directed` to false.
  - Hover a node to show its edge handle, its border. Drag from the border
    and drop on another node to add an edge from the first to the second,
    with weight 1 (or the schema's minimum weight when that is above 1).
    Dropping on blank canvas or on the source adds nothing. Dragging a node's
    centre moves it.
  - Click a node or an edge to open it in the inspector. Delete or Backspace
    removes the selection.
  - Esc cancels the key prompt or an edge drag. Clicking anywhere outside the
    canvas, the inspector and the toolbars cancels them too and clears the
    selection.
- **Inspector:** edits metadata (typed by the store schema), edge weight and
  edge target, and has Revert and Delete for the selection. An edge offers
  its direction, weight and Remove.
- **Direction:** `Direction: directed | undirected` sets the `directed` flag
  of the record that lists the edge, so it says `Changes every edge of <id>.`
  The node inspector has the same control for every node. It is disabled when
  the schema fixes `edges.directed`.
- **Pending changes:** every edit stays in memory and is drawn on the canvas
  (new elements green, changed ones with a yellow border, deleted ones faded
  red). The toolbar shows `N unsaved changes`.
- **Frozen while unsaved:** while there are pending changes, nothing from the
  server changes the canvas. Live changes and reloads wait, and the toolbar
  shows `N updates from the server are waiting`; a record with a pending
  change that changed on the server is still marked `changed on server` or
  `deleted on server`. After Save or Discard the waiting updates are read in
  once. With nothing pending, live updates apply at once.
- **Save** sends all pending changes as **one** `DataService/Batch`, so it is
  all-or-nothing. Before sending, it checks each changed record against the
  server; if one changed since you loaded it, Save stops with
  `<id> changed since you loaded it; reload it or discard your change.`
  More than 1000 operations are refused (`Too many changes for one save`).
  If the server rejects the batch with another error, it is shown as
  `<id>: CODE: message`, the id being the record of the failing operation.
  Editing is paused while the save runs.
- **Discard** drops all pending changes after an inline confirmation.
- **Leave guard:** leaving the page (links, back button) or closing the browser
  tab with pending changes asks `You have unsaved graph changes. Leave and lose
  them?`.
- **Layout:** the first load uses `fcose` (force-directed) and fits the view;
  above 1000 nodes it uses a grid and says so. `Re-layout` runs a full force
  layout; above 1000 nodes it asks first. Nodes added later are placed next to
  their neighbours without moving the rest.

### Theme

The UI follows the Go brand colours: header bar `#007D9C` with white text and
a `#00ADD8` stripe, accent `#00ADD8`, success `#00A29C`, error `#CE3262`,
warning `#FDDD00`, text `#202224`, all as CSS variables. White text is never
put on `#00ADD8` or `#00A29C`.

### Static files

When `-static-dir` is set, files are served from it. A `GET` for a path
outside `/api/` with no file extension and no matching file returns
`index.html` (client-side routes); a missing file with an extension is 404.
