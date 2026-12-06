# Databases screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/databases` screen where users create, rename and delete databases, manage each database's stores and (superusers) its access, while the sidebar becomes navigation only and open pages follow a rename or show a deletion.

**Architecture:** Two new pages in `web-ui/frontend/src/databases/`: `DatabasesPage` (the list) and `DatabasePage` (`/databases/:name`, with Name, Stores and Access sections). A pure helper module (`src/lib/access.ts`) turns `ListUsers` output into summaries and per-database privileges. A hook (`src/live/useDatabaseFollow.ts`) makes `StorePage` and `DatabasePage` navigate on `DATABASE_RENAMED` and show a deleted notice on `DATABASE_DROPPED`. Frontend only: every RPC used already exists (`RenameDatabase` came in Part 1).

**Tech Stack:** React 19, TypeScript, react-router-dom, protobuf-es v2, Vitest + Testing Library, the existing fake backend (`src/test/fakeBackend.ts`).

**Spec:** `docs/superpowers/specs/2026-12-06-graph-canvas-editor-design.md`, section "Part 2: Databases screen (`/databases`)".

## Global Constraints

- Branch `feat/web-ui`. Never push or merge. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- No new npm packages. No server, proto or web-backend changes.
- Errors show inline as `CODE: message` via `errorText` (`src/api/rpc.ts`); views reload on SSE `ready`; one EventSource per tab (use `useLiveScope` / `useLiveEvents` from `src/live/live.tsx`).
- Superuser-only (hidden when `session.superuser` is false): create database, rename database, delete database, the access summary column, and the Access section.
- Shown to everyone: store create and store drop; the server enforces ADMIN and `PERMISSION_DENIED` shows inline.
- Delete database and drop store both use type-to-confirm: the confirm button is enabled only when the typed text equals the name exactly.
- Access summary format: `alice (admin), bob (read)` — direct grants sorted by username, privilege in lower case; `*` grants are not in the summary; `—` when there are none.
- Access section: one row per non-superuser user; select options `none`, `read`, `write`, `admin`; choosing a privilege calls `ControlService/Grant` with `{ username, grant: { database, privilege } }`, choosing `none` calls `ControlService/Revoke` with `{ username, database }`. A user whose only grant comes from `*` shows that privilege read-only with the note `via all databases`.
- Deleted notice copy: `This database was deleted` with a link `Back to databases` to `/databases`.
- Routes: `/databases` and `/databases/:name`; links encode names with `encodeURIComponent`.

**Ruling (controller's call, deviates from the spec):** the spec hides the rename form for the default database, but the UI has no way to learn the default database's name (no RPC returns it). The rename form and Delete are shown for every database; the server answers `FAILED_PRECONDITION` for the default one, shown inline. Cost if wrong: a superuser sees a form that the server refuses for one database.

## Review Focus

1. **A rename while a store page of that database is open.** The page moves to `/db/<new>/<store>/<tab>` (same tab), with no error banner. Test in Task 4 (`StorePage follows a rename`).
2. **Names that need URL encoding** (`a b` cannot occur — names are validated — but a name with `-`/`_` and mixed case must round-trip through links and `useParams`). Test in Task 1 (`links encode database names`).
3. **A non-superuser opens `/databases/<name>`.** No Rename, Delete or Access controls appear, store controls do, and a refused store drop shows `PERMISSION_DENIED: …` inline. Tests in Tasks 2 and 3.
4. **Grant then immediately Revoke on the Access table** (two quick changes). Each select change sends one RPC and the table reloads to the server's state, never showing a stale selection after an error. Test in Task 3 (`a failed grant reverts the select`).
5. **The database page is open when the database is dropped elsewhere.** The page shows the deleted notice and stops showing store or access controls. Test in Task 4.

---

### Task 1: `/databases` list page, sidebar becomes navigation

**Files:**
- Create: `web-ui/frontend/src/databases/DatabasesPage.tsx`, `web-ui/frontend/src/lib/access.ts`
- Modify: `web-ui/frontend/src/App.tsx` (routes), `web-ui/frontend/src/stores/DatabaseList.tsx` (remove create/drop/new-store controls; heading becomes a link), `web-ui/frontend/src/styles.css` (table styles if needed)
- Test: `web-ui/frontend/src/databases/databases.test.tsx` (new), `web-ui/frontend/src/lib/access.test.ts` (new), `web-ui/frontend/src/stores/stores.test.tsx` (sidebar tests)

**Interfaces:**
- Produces:
  - `export function accessSummary(users: User[], database: string): string` in `src/lib/access.ts`.
  - `export function DatabasesPage(): JSX.Element`, routed at `/databases`.
  - `export function ConfirmByName(props: { name: string; action: string; onConfirm: () => void; onCancel: () => void }): JSX.Element` in `src/databases/ConfirmByName.tsx` — label `Type <name> to confirm`, a text input, a button labelled `<action>` (e.g. `Delete database`, `Drop store`) enabled only when the input equals `name`, and `Cancel`. Task 2 uses it.

- [ ] **Step 1: Write the failing tests.**
  - `access.test.ts`: `accessSummary` with users `[{username:"bob", grants:[{database:"shop", privilege:READ}]}, {username:"alice", grants:[{database:"shop", privilege:ADMIN}]}, {username:"carol", grants:[{database:"*", privilege:WRITE}]}, {username:"root", superuser:true, grants:[]}]` and `"shop"` returns `"alice (admin), bob (read)"`; for `"other"` returns `"—"`.
  - `databases.test.tsx` (render `AppRoutes`-style: `MemoryRouter initialEntries={["/databases"]}` with `SessionProvider`, `LiveProvider` and a `Routes` holding the `/databases` route; reuse `installFakeBackend`):
    - `lists each database with its store count and access summary`: databases `["crm","shop"]`, `ListStores` returns 2 stores for shop, 0 for crm, `ListUsers` returns alice admin on shop. Row `shop` shows `2`, `alice (admin)`; row `crm` shows `0`, `—`.
    - `links encode database names`: database `Shop_1-a` → the Edit link has href `/databases/Shop_1-a`.
    - `a superuser creates a database`: click `+ New database`, type `crm` into `New database name`, submit `Create database` → one `DefinitionService/CreateDatabase` call with body `{ name: "crm" }`, then the list reloads.
    - `delete needs the typed name`: click `Delete` on `shop`; `Delete database` is disabled; typing `sho` keeps it disabled; typing `shop` enables it; clicking calls `DefinitionService/DropDatabase` with `{ name: "shop" }`.
    - `a non-superuser sees no create, delete or access`: session `alice`: no `+ New database`, no `Delete`, no Access column header; `ListUsers` is never called.
    - `catalog events reload the list`: emitting `CATALOG_KIND_DATABASE_CREATED`, `..._DROPPED` and `..._RENAMED` each triggers a new `ListDatabases` call.
    - `errors show inline`: `CreateDatabase` returns `apiError(409, "ALREADY_EXISTS", "database \"crm\"")` → `ALREADY_EXISTS: database "crm"` is shown in an alert.
  - `stores.test.tsx`: replace the create/drop tests with `the sidebar heading links to /databases` (link named `Databases`, href `/databases`) and `the sidebar has no create or drop controls` (no `New database name`, no `Drop` buttons, no `New store` buttons, for a superuser). Keep the listing and reload tests.
- [ ] **Step 2: Run** `cd web-ui/frontend && npx vitest run src/databases src/lib/access.test.ts src/stores/stores.test.tsx` — FAIL (missing modules, sidebar still has controls).
- [ ] **Step 3: Implement.** `DatabasesPage` loads `ListDatabases`, then `ListStores` per database (as `DatabaseList` does today), and `ListUsers` only for superusers; reloads on `ready` and on `DATABASE_CREATED`, `DATABASE_DROPPED`, `DATABASE_RENAMED`, `STORE_CREATED`, `STORE_DROPPED`, `ACCESS_CHANGED`. Table columns: Name, Stores, Access (superuser only), and actions (`Edit` link to `/databases/<name>`; `Delete` for superusers, opening `ConfirmByName` in the row). `DatabaseList` keeps listing databases and store links; its `<h2>` contains `<NavLink to="/databases">Databases</NavLink>`; remove `StoreCreateForm`, drop and create code from it. Add the route `/databases` in `AppRoutes` inside `Layout`.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b` in `web-ui/frontend` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): databases list page; sidebar is navigation only`.

---

### Task 2: `/databases/:name` — Name and Stores sections

**Files:**
- Create: `web-ui/frontend/src/databases/DatabasePage.tsx`
- Modify: `web-ui/frontend/src/App.tsx` (route `/databases/:name`)
- Test: `web-ui/frontend/src/databases/database.test.tsx` (new)

**Interfaces:**
- Consumes: `ConfirmByName` (Task 1); `StoreCreateForm({ database, onCreated, onCancel })` (`src/stores/StoreCreateForm.tsx`); `describeSchema(s: Schema | undefined): string[]` (`src/lib/schema.ts`).
- Produces: `export function DatabasePage(): JSX.Element` with three `<section>`s whose headings are `Name`, `Stores`, `Access`; Task 3 fills `Access` by rendering `<AccessSection database={name} />` there; Task 4 adds the live-follow hook. The page calls `useLiveScope({ database: name })`.

- [ ] **Step 1: Write the failing tests** in `database.test.tsx` (render `/databases/shop` with routes for `/databases/:name`, `/databases` and `/db/:database/:store/:tab?` stubs):
  - `shows the stores with engine and schema summary`: `ListStores` returns `products` (graph, schema with field `name: string, required`) and `vecs` (hnsw, no schema) → rows `products | graph | name: string, required` and `vecs | hnsw | —`; each row has an `Open` link to `/db/shop/<store>`.
  - `New store opens the store form`: click `New store` → the `StoreCreateForm` (its name input) is shown; after `CreateStore` succeeds, the stores reload.
  - `drop store needs the typed name`: click `Drop` on `products` → `Drop store` disabled until `products` is typed → `DefinitionService/DropStore` with `{ store: { database: "shop", store: "products" } }`.
  - `a refused drop shows PERMISSION_DENIED`: session alice, `DropStore` returns `apiError(403, "PERMISSION_DENIED", "needs admin on shop")` → alert `PERMISSION_DENIED: needs admin on shop`.
  - `a superuser renames the database`: type `store2` into `New name`, click `Rename` → `DefinitionService/RenameDatabase` with `{ name: "shop", newName: "store2" }`, then the location is `/databases/store2`.
  - `rename errors show inline`: `RenameDatabase` returns `apiError(412, "FAILED_PRECONDITION", "the default database \"default\" cannot be renamed")` → that text in an alert, location unchanged.
  - `a non-superuser sees no rename form`: session alice → no `New name` input, but `New store` and `Drop` are present.
- [ ] **Step 2: Run** `npx vitest run src/databases/database.test.tsx` — FAIL.
- [ ] **Step 3: Implement** `DatabasePage`: `name` from `useParams`; loads `ListStores({ database: name })`; reloads on `ready` and on `STORE_CREATED`, `STORE_DROPPED`, `STORE_ALTERED` for this database. Engine column uses the lower-case `Engine` enum name with `_` → `-` (`graph-olap`). Schema summary is `describeSchema(s.schema).join("; ")` or `—`. Rename form (superusers only) navigates with `navigate(\`/databases/${encodeURIComponent(newName)}\`, { replace: true })` after success. The Access section renders a placeholder `<section aria-label="Access">` with heading `Access`, shown only to superusers (Task 3 fills it).
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): database page with rename and stores`.

---

### Task 3: Access section

**Files:**
- Create: `web-ui/frontend/src/databases/AccessSection.tsx`
- Modify: `web-ui/frontend/src/lib/access.ts`, `web-ui/frontend/src/databases/DatabasePage.tsx`
- Test: `web-ui/frontend/src/lib/access.test.ts`, `web-ui/frontend/src/databases/database.test.tsx`

**Interfaces:**
- Consumes: `DatabasePage`'s Access placeholder (Task 2).
- Produces: `export function privilegeOn(user: User, database: string): { direct?: Privilege; viaAll?: Privilege }` in `src/lib/access.ts`; `export function AccessSection({ database }: { database: string }): JSX.Element`.

- [ ] **Step 1: Write the failing tests.**
  - `access.test.ts`: `privilegeOn` for a user with `shop: READ` and `*: WRITE` on `"shop"` → `{ direct: READ, viaAll: WRITE }`; with only `*: ADMIN` → `{ viaAll: ADMIN }`; with none → `{}`.
  - `database.test.tsx`:
    - `lists users with their privilege on this database`: `ListUsers` returns alice (READ on shop), bob (none), carol (`*` WRITE), root (superuser). Rows for alice (select value `read`), bob (`none`), carol (`write` shown as text with `via all databases`, no select); no row for root.
    - `choosing a privilege grants it`: change bob's select to `write` → `ControlService/Grant` with `{ username: "bob", grant: { database: "shop", privilege: "PRIVILEGE_WRITE" } }`, then `ListUsers` reloads.
    - `choosing none revokes`: change alice to `none` → `ControlService/Revoke` with `{ username: "alice", database: "shop" }`.
    - `a failed grant reverts the select`: `Grant` returns `apiError(500, "INTERNAL", "internal error")` → alert `INTERNAL: internal error`, and bob's select shows `none` again (after the reload).
    - `a user with a direct grant and a * grant shows the direct one in the select and the note`: carol2 with `shop: READ`, `*: ADMIN` → select `read` and text `admin via all databases`.
    - `ACCESS_CHANGED reloads the users`: emit `CATALOG_KIND_ACCESS_CHANGED` → a second `ListUsers` call.
- [ ] **Step 2: Run** `npx vitest run src/lib/access.test.ts src/databases/database.test.tsx` — FAIL.
- [ ] **Step 3: Implement** `privilegeOn` and `AccessSection` (table: User, Privilege; superusers excluded; select is controlled from the loaded state, so a failed RPC plus reload restores the server's value). Render it in `DatabasePage`'s Access section.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): grant and revoke access per database`.

---

### Task 4: Follow renames, show deletions

**Files:**
- Create: `web-ui/frontend/src/live/useDatabaseFollow.ts`
- Modify: `web-ui/frontend/src/stores/StorePage.tsx`, `web-ui/frontend/src/databases/DatabasePage.tsx`, `docs/WEBUI.md` (a short "Databases screen" paragraph)
- Test: `web-ui/frontend/src/live/useDatabaseFollow.test.tsx` (new), `web-ui/frontend/src/databases/database.test.tsx`, `web-ui/frontend/src/stores/details.test.tsx` or a new `storePage.follow.test.tsx`

**Interfaces:**
- Consumes: `useLiveEvents` (`src/live/live.tsx`); the SSE `catalog` event's `CatalogChange` has `kind`, `database` and `newName`.
- Produces: `export function useDatabaseFollow(database: string, pathFor: (newName: string) => string): { deleted: boolean }`. On a `catalog` event with `kind === DATABASE_RENAMED && database === <database>` it calls `navigate(pathFor(newName), { replace: true })`; on `DATABASE_DROPPED` for it, `deleted` becomes true. `deleted` resets to false when `database` changes.

- [ ] **Step 1: Write the failing tests.**
  - `useDatabaseFollow.test.tsx`: a test component using the hook for `shop` inside a `MemoryRouter` that also renders the current location. Emitting `DATABASE_RENAMED` `{database:"shop", newName:"store2"}` → location becomes `pathFor("store2")`; a rename of `other` does nothing; `DATABASE_DROPPED` for `shop` → `deleted` true.
  - `StorePage follows a rename`: render `/db/shop/products/records` with `DescribeStore` stubbed; emit `DATABASE_RENAMED` `{database:"shop", newName:"store2"}` → location `/db/store2/products/records`.
  - `StorePage shows the deleted notice`: emit `DATABASE_DROPPED` `{database:"shop"}` → text `This database was deleted` and a link `Back to databases` to `/databases`; the tabs are gone.
  - `database.test.tsx`: `DatabasePage follows a rename` → location `/databases/store2`; `DatabasePage shows the deleted notice` → notice shown, no `New store`, no Access table.
- [ ] **Step 2: Run** `npx vitest run src/live/useDatabaseFollow.test.tsx src/databases src/stores` — FAIL.
- [ ] **Step 3: Implement** the hook and use it in `StorePage` (`pathFor = n => \`/db/${encodeURIComponent(n)}/${encodeURIComponent(store)}/${tab}\``) and `DatabasePage` (`pathFor = n => \`/databases/${encodeURIComponent(n)}\``). When `deleted`, both pages render only their heading and the deleted notice. Add a WEBUI.md paragraph describing `/databases`, `/databases/<name>` and who sees which controls.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` in `web-ui/frontend` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): pages follow a database rename and show a deletion`.
