# CharmeGo web admin app

React + TypeScript (Vite) admin UI. It talks only to the web backend
(`web-ui/backend`, see `docs/WEBUI.md`) through relative `/api/v1/...` URLs.

## Prerequisites

Node 20+ with npm, and Go (to run CharmeGo and the backend).

```bash
npm install
```

## Development

```bash
# 1. CharmeGo on 127.0.0.1:9090 (admin password needs 8+ bytes)
CHARMEGO_ADMIN_PASSWORD=change-me-now go run ./cmd/server

# 2. The web backend on 127.0.0.1:8080; no static files while developing
go run ./web-ui/backend -static-dir ""

# 3. The dev server (proxies /api to 127.0.0.1:8080, SSE included)
cd web-ui/frontend && npm run dev
```

## Generated code

`src/gen` holds the protobuf types generated from
`internal/server/proto`. It is committed; regenerate it after a proto change:

```bash
npm run generate
```

## Tests

```bash
npm test            # unit tests (the smoke test is skipped)
npm run typecheck
```

The smoke test runs against a live CharmeGo and web backend (started as
above). It logs in, creates and drops a throwaway database, and checks
`List`, `ShortestPath` and the `ready` and `change` events:

```bash
WEBUI_E2E_URL=http://127.0.0.1:8080 WEBUI_E2E_PASSWORD=change-me-now npm test -- smoke
```

`WEBUI_E2E_USER` defaults to `admin`.

## Production build

```bash
npm run build       # creates dist/
go run ./web-ui/backend   # serves web-ui/frontend/dist by default
```

Use `-static-dir <path>` to serve another directory.
