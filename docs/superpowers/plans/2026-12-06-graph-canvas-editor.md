# Graph canvas editor, store tabs, layout and Go theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On `/db/<db>/<store>/graph`, users build and edit graphs on the canvas (nodes, metadata, edges, weights, rewiring) with changes held in memory until Save commits them in one atomic batch; the store page shows `Details | Records | Search | Graph` links, search rows get Edit and Delete, nodes no longer overlap, the Details tab shows a read-only graph, and the UI uses the Go palette.

**Architecture:** Pure modules carry the logic and are unit-tested: `src/lib/graphEdit.ts` (pending changes and the computed view), `src/lib/graphSave.ts` (pre-check and batch building, error mapping), `src/lib/graphLayout.ts` (incremental placement), `src/lib/contrast.ts` (palette checks). `GraphView` stays the only Cytoscape owner and gains layout, status classes, edit events and a `readOnly` mode; `GraphTab` holds the editor state and a new `GraphInspector` edits the selection. The app moves to a react-router data router so unsaved edits can block navigation.

**Tech Stack:** React 19, TypeScript, react-router-dom 7, protobuf-es v2, Cytoscape 3 plus `cytoscape-fcose` (the one new npm package), Vitest + Testing Library, `src/test/fakeBackend.ts`.

**Spec:** `docs/superpowers/specs/2026-12-06-graph-canvas-editor-design.md`, section "Part 3: Graph work" (and the Goals, Anti-goals and Constraints sections).

## Global Constraints

- Branch `feat/web-ui`. Never push or merge. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- No server, proto or web-backend change. The only new npm package is `cytoscape-fcose` (install with `npm install cytoscape-fcose`, commit `package.json` and `package-lock.json`; add a `src/types/cytoscape-fcose.d.ts` module declaration if it ships no types).
- Errors show as `CODE: message`; views reload on SSE `ready`; one EventSource per tab.
- Store tabs: plain links separated by ` | `, in order `Details | Records | Search | Graph`, plus `| Analytics` for graph-olap; Graph only for `ENGINE_GRAPH` and `ENGINE_GRAPH_OLAP`; the current tab is text with `aria-current="page"`; no tab in the URL means `details`.
- Canvas edits stay in memory until **Save**; Save is one `DataService/Batch`, all-or-nothing; **Discard** asks for inline confirmation. Search and Records keep saving immediately.
- Batch limit: more than 1000 operations → Save refuses with `Too many changes for one save (N operations, limit 1000). Save in smaller steps.`
- Conflict message: `<id> changed since you loaded it; reload it or discard your change.`
- Non-ABORTED batch error: `<id>: CODE: message` (the operation index mapped back to its record ID).
- Pending counter copy: `1 unsaved change` / `N unsaved changes`.
- Leave guard copy: `You have unsaved graph changes. Leave and lose them?`
- Layout: `FULL_LAYOUT_MAX = 1000`; first load ≤ 1000 nodes → `fcose`, fitted; > 1000 → `grid` and the notice `Large graph: arranged in a grid. Use Re-layout for a force layout (may take a while).`; Re-layout above the cap asks `Re-layout N nodes? This may take a while.`; while running shows `Laying out…`.
- Preview: up to 200 nodes; link `Open in Graph tab`.
- Palette (CSS variables): `--accent #00ADD8`, `--accent-dark #007D9C`, `--accent-light #5DC9E2`, `--ok #00A29C`, `--down #CE3262`, `--warn #FDDD00`, `--text #202224`. Header bar `#007D9C` with white text and a `#00ADD8` bottom stripe. Text on coloured backgrounds ≥ 4.5:1; never white text on `#00ADD8` or `#00A29C`.
- Graph colours: nodes `#00ADD8`; placeholders dashed; selection border `#007D9C`; new elements `#00A29C`; changed elements `#FDDD00` border; deleted elements faded `#CE3262`; search highlight `#5DC9E2`.

## Review Focus

1. **An undirected edge edited from either end.** Editing its weight changes exactly one record (the endpoint whose `edges` lists it) and the canvas shows one edge, not two. Test in Task 4 (`undirected edge edits change the listing record only`).
2. **Deleting a node that has incoming edges from loaded nodes.** The incoming edges show as deleted, no pending change is added for their source records, and the batch contains only the delete. Test in Tasks 4 and 5.
3. **A save conflict.** Another tab changed a record after it was loaded: Save shows the conflict message, writes nothing, and keeps every pending change. Test in Task 5 (`pre-check conflict writes nothing`) and Task 6 (`a conflict keeps pending changes`).
4. **New node referenced by a new edge from an existing node.** The batch inserts the new node before updating the existing node's edges, so the server accepts it. Test in Task 5 (`orders inserts before edges`).
5. **Leaving the Graph tab with unsaved changes** (tab link, sidebar link, or closing the tab) asks first and keeps the edits on Cancel. Test in Task 7.

---

### Task 1: Store tabs as ` | ` links, Search row actions

**Files:**
- Modify: `web-ui/frontend/src/stores/StorePage.tsx` (`tabsFor` and the tab `<nav>`), `web-ui/frontend/src/stores/SearchTab.tsx`, `web-ui/frontend/src/styles.css` (`.tab-links`)
- Test: `web-ui/frontend/src/stores/details.test.tsx` or a new `storeTabs.test.tsx`, `web-ui/frontend/src/stores/search.test.tsx`

**Interfaces:**
- Consumes: `RecordPanel` props (`src/stores/RecordPanel.tsx`), `draftWithSchema`, `schemaProblems`, `buildRecord` (`src/lib/record.ts`) — reuse how `RecordsTab` drives them.
- Produces: `tabsFor(engine: Engine): { path: string; label: string }[]` returning, in order, `details/Details`, `records/Records`, `search/Search`, then `graph/Graph` for graph engines and `analytics/Analytics` for graph-olap.

- [ ] **Step 1: Write the failing tests.**
  - `tabs are links separated by " | "`: on `/db/shop/products/records` for a graph store, the tab nav's text content is `Details | Records | Search | Graph`; `Records` is not a link and has `aria-current="page"`; the other three are links to `/db/shop/products/<path>`.
  - `graph-olap adds Analytics; vector stores have no Graph`: olap text ends `| Graph | Analytics`; hnsw text is `Details | Records | Search`.
  - `no tab means details`: `/db/shop/products` shows `Details` as the current tab and the Details content.
  - `search rows have Edit and Delete`: after a search with 2 hits, each row has visible buttons `Edit` and `Delete` (not hover-only: present in the DOM without hover).
  - `Edit opens the record panel and saves immediately`: click `Edit` on hit `a`, change a metadata value, click `Save` → one `DataService/Update` call with the record; the row shows the new value; `QueryService/Search` was called once (no re-run).
  - `Delete asks, then deletes and marks the row`: click `Delete`, then the inline confirm → `DataService/Delete` with `{ store, id: "a" }`; the row shows the existing deleted marker and its `Edit` is disabled.
- [ ] **Step 2: Run** `npx vitest run src/stores` in `web-ui/frontend` — FAIL.
- [ ] **Step 3: Implement.** Render tabs as `<nav aria-label="Store tabs" className="tab-links">` with a ` | ` text separator between items. Search rows keep their order; Edit opens `RecordPanel` beside the results exactly as `RecordsTab` does.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): store tabs as links; edit and delete on search results`.

---

### Task 2: Go theme

**Files:**
- Create: `web-ui/frontend/src/lib/contrast.ts`
- Modify: `web-ui/frontend/src/styles.css`, `web-ui/frontend/src/pages/Layout.tsx` (only class names if needed)
- Test: `web-ui/frontend/src/lib/contrast.test.ts`

**Interfaces:**
- Produces: `contrastRatio(fg: string, bg: string): number` (WCAG relative luminance, `#rrggbb` input); `export const PALETTE` with the Global Constraints colours keyed `accent, accentDark, accentLight, ok, down, warn, text, white`; `export const TEXT_PAIRS: { fg: keyof typeof PALETTE; bg: keyof typeof PALETTE; use: string }[]` listing every text-on-colour pair the CSS uses.

- [ ] **Step 1: Write the failing tests.** `contrastRatio("#ffffff","#00ADD8")` ≈ 2.64 (±0.02); `("#ffffff","#007D9C")` ≈ 4.76; `("#202224","#00ADD8")` ≈ 6.06; `("#202224","#FDDD00")` ≈ 11.8 (±0.1); `("#ffffff","#CE3262")` ≈ 4.93. `every TEXT_PAIR is at least 4.5:1`. `TEXT_PAIRS never puts white on accent or ok`.
- [ ] **Step 2: Run** `npx vitest run src/lib/contrast.test.ts` — FAIL.
- [ ] **Step 3: Implement** `contrast.ts` and the CSS: variables from the Global Constraints; header `.topbar` background `var(--accent-dark)`, white text, `border-bottom: 4px solid var(--accent)`; primary buttons `var(--accent)` with `var(--text)` text; links and headings `var(--accent-dark)`; focus rings `var(--accent-light)`; errors `var(--down)`; the `.tab-links` current item bold in `var(--accent-dark)`. Backgrounds stay light neutrals. Every coloured-background rule in the CSS must correspond to a `TEXT_PAIRS` entry.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): Go brand theme with checked contrast`.

---

### Task 3: Layout without overlaps (fcose, incremental placement) and status styles

**Files:**
- Create: `web-ui/frontend/src/lib/graphLayout.ts`, `web-ui/frontend/src/types/cytoscape-fcose.d.ts` (if needed)
- Modify: `web-ui/frontend/src/stores/GraphView.tsx`, `web-ui/frontend/package.json`, `web-ui/frontend/package-lock.json`
- Test: `web-ui/frontend/src/lib/graphLayout.test.ts`, `web-ui/frontend/src/stores/GraphView.test.tsx`, `web-ui/frontend/src/stores/graphLayout.headless.test.ts`

**Interfaces:**
- Produces:
  - `export type Box = { x: number; y: number; w: number; h: number }` (x, y = centre).
  - `export function placeNew(placed: Map<string, Box>, fresh: { id: string; neighbours: string[]; w: number; h: number }[], gap?: number): Map<string, { x: number; y: number }>` — positions for `fresh` only; never moves `placed`; result boxes overlap neither `placed` nor each other. Algorithm: centre of placed neighbours (already-placed fresh nodes count), else the next cell of a grid to the right of the placed bounding box; then nudge outward along a spiral in steps of `w + gap` until free, using a uniform spatial hash (cell size = largest box + gap). Default `gap = 12`.
  - `export const FULL_LAYOUT_MAX = 1000`.
  - `GraphViewProps` gains: `status?: Map<string, "new" | "changed" | "deleted">`, `relayout?: number` (incrementing triggers a full `fcose` over all nodes), `onLayoutNotice?: (notice: string | null) => void`, `readOnly?: boolean` (used by Task 8).
- Cytoscape classes: `new`, `changed`, `deleted`, `placeholder`, `hl`, `flash`, `:selected` styled with the Global Constraints graph colours.

- [ ] **Step 1: Write the failing tests.**
  - `graphLayout.test.ts`: `places a node next to its placed neighbour without overlap`; `nodes without placed neighbours go in a grid right of the placed box`; `never moves placed nodes`; `500 new nodes on a 5,000-node canvas: no overlaps and under 100 ms` (measure with `performance.now()`); `fresh nodes do not overlap each other`.
  - `graphLayout.headless.test.ts` (real `cytoscape` with `headless: true, styleEnabled: true`, registering `fcose`): build 300 nodes / 600 edges, run the same first-load layout function `GraphView` uses (export it as `firstLayout(cy)` from `GraphView.tsx`), assert no two node bounding boxes overlap; then add 50 nodes via `placeNew` and assert again. A 1,200-node graph gets a `grid` layout and the large-graph notice.
  - `GraphView.test.tsx` (mocked cytoscape as today): `a second data update does not run a layout` (layout spy called once on first load only); `relayout increments run fcose over all nodes`; `status classes are applied and removed`.
- [ ] **Step 2: Run** `npx vitest run src/lib/graphLayout.test.ts src/stores/GraphView.test.tsx src/stores/graphLayout.headless.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `npm install cytoscape-fcose`; register once with `cytoscape.use(fcose)` in `GraphView.tsx`. First non-empty load: `firstLayout(cy)` (fcose, `randomize: true`, `nodeSeparation: 75`, `animate: false`, `fit: true`, or `grid` above the cap and `onLayoutNotice(<notice>)`). Later additions: positions from `placeNew` using current `boundingBox()`es; dragged nodes are simply placed nodes. `relayout` change: above the cap the caller has already confirmed; show `Laying out…` via `onLayoutNotice` while it runs, then clear it.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): non-overlapping graph layout with fcose and incremental placement`.

---

### Task 4: Pending changes model (`graphEdit.ts`)

**Files:**
- Create: `web-ui/frontend/src/lib/graphEdit.ts`
- Test: `web-ui/frontend/src/lib/graphEdit.test.ts`

**Interfaces:**
- Consumes: `buildGraph(records: Rec[])`, `GraphNode`, `GraphEdge` (`src/lib/graph.ts`); `Record as Rec` from the generated code.
- Produces (all pure; every action returns a new `Edits`):
  - `export type PendingKind = "new" | "changed" | "deleted"`
  - `export type Edits = { pending: Map<string, { kind: PendingKind; record: Rec }>; base: Map<string, Rec>; serverMarks: Map<string, "changed on server" | "deleted on server"> }` — `base` holds, for each touched record, its state when first touched.
  - `export const noEdits: Edits`
  - `addNode(e: Edits, loaded: Map<string, Rec>, id: string, directed: boolean, metadata: Record<string,string>): Edits` — throws `Error("Key is empty")` / `Error("Key <id> is already used")`.
  - `setMetadata(e, loaded, id, metadata: Record<string,string>): Edits`
  - `addEdge(e, loaded, from: string, to: string, weight: number): Edits`
  - `setEdgeWeight(e, loaded, edgeId: string, weight: number): Edits`
  - `retargetEdge(e, loaded, edgeId: string, to: string): Edits`
  - `removeEdge(e, loaded, edgeId: string): Edits`
  - `deleteNode(e, loaded, id: string): Edits`
  - `revert(e, id: string): Edits`
  - `currentRecords(e, loaded: Map<string, Rec>): Rec[]` — loaded records with pending applied (deleted ones included, for display).
  - `editView(e, loaded): { nodes: GraphNode[]; edges: GraphEdge[]; status: Map<string, PendingKind> }` — edges into a pending-deleted node, and every element of a deleted node, get status `deleted`.
  - `pendingCount(e): number`
  - `listingRecord(loaded, edits, edgeId): string` — the ID of the record whose `edges` holds the edge (for undirected edges between two loaded undirected nodes: the source as `edgesOf` names it if it lists the edge, else the other end).
- Edge IDs are exactly the IDs `edgesOf` produces today.

- [ ] **Step 1: Write the failing tests** (table-style where natural):
  - `addNode` adds a `new` record with no edges; duplicate key (loaded or pending) and empty key throw the messages above.
  - `setMetadata` on a loaded record makes it `changed` and records its base once (a second edit keeps the first base).
  - `addEdge` changes the source's `edges` only; on two undirected nodes, the edge goes on `from` (the node clicked first) and the view shows one edge.
  - `undirected edge edits change the listing record only`: loaded `a` (undirected, edge to `b`), `b` (undirected, no edges): `setEdgeWeight` on the merged edge changes `a` only; the view has one edge.
  - `retargetEdge` replaces `to`, keeps weight; `removeEdge` drops it.
  - `deleteNode` marks it `deleted`; edges from other loaded nodes into it get status `deleted` and those sources are **not** added to pending.
  - `revert` drops only that record's own pending entry: reverting a new node `n` while pending `a` still has an edge to `n` leaves `a` unchanged, and the view shows that edge pointing at a placeholder node `n` (`loaded: false`).
  - `pendingCount` counts records, not edges.
  - `editView` marks `new`, `changed`, `deleted` correctly for nodes and edges.
- [ ] **Step 2: Run** `npx vitest run src/lib/graphEdit.test.ts` — FAIL.
- [ ] **Step 3: Implement** `graphEdit.ts` per the signatures.
- [ ] **Step 4: Run** `npx vitest run src/lib/graphEdit.test.ts && npx tsc -b` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): pending graph edits model`.

---

### Task 5: Save — pre-check, batch building, error mapping (`graphSave.ts`)

**Files:**
- Create: `web-ui/frontend/src/lib/graphSave.ts`
- Test: `web-ui/frontend/src/lib/graphSave.test.ts`

**Interfaces:**
- Consumes: `Edits` (Task 4); `rpc` (`src/api/rpc.ts`); `DataService`, `QueryService` methods.
- Produces:
  - `buildBatch(e: Edits): { operations: OperationInit[]; owners: string[] }` — `owners[i]` is the record ID of operation `i`. Order: checks (`check { id, exists: true, matchMetadata: true, metadata: base.metadata }` for changed/deleted; `check { id, exists: false }` for new), then inserts of new records **without** edges, then updates giving new records their edges (only for new records that have edges), then updates of changed records, then deletes.
  - `export const BATCH_LIMIT = 1000`
  - `conflicts(e: Edits, current: Map<string, Rec | null>): string[]` — IDs whose current server record differs from base in metadata, `directed` or edges (order-insensitive edge comparison), or is missing.
  - `saveEdits(ref: StoreRef, e: Edits, signal?: AbortSignal): Promise<{ saved: string[]; deleted: string[] }>` — `Get` every changed/deleted ID (at most 8 at a time), throw `SaveError` with the conflict message for the first conflict; refuse above `BATCH_LIMIT` with the Global Constraints message; send one `DataService/Batch`; on ABORTED throw `SaveError` with `ABORTED: <server message>`; on any other error throw `SaveError` with `<owners[index]>: CODE: message` (parse the index from the server message `operation <n>`; if absent, plain `CODE: message`).
  - `export class SaveError extends Error`.
- [ ] **Step 1: Write the failing tests:**
  - `orders inserts before edges`: new `n` (edge to existing `a`), existing `a` changed to add an edge to `n` → operations are `[check a exists+metadata, check n !exists, insert n (no edges), update n (edges), update a, ]` and `owners` match.
  - `deleted node adds only a delete`: the batch for a deleted node with incoming edges is `[check, delete]`.
  - `refuses above 1000 operations` with the exact message.
  - `pre-check conflict writes nothing` (fake backend): `Get` returns a record whose edges differ → `SaveError` with `a changed since you loaded it; reload it or discard your change.` and no `DataService/Batch` call.
  - `maps a batch error to its record`: `Batch` returns `apiError(400, "INVALID_ARGUMENT", "operation 3: field price is required")` → message starts `n: INVALID_ARGUMENT:`.
  - `ABORTED shows the server message`: `apiError(409, "ABORTED", "metadata of record \"a\" changed")` → `ABORTED: metadata of record "a" changed`.
- [ ] **Step 2: Run** `npx vitest run src/lib/graphSave.test.ts` — FAIL.
- [ ] **Step 3: Implement** `graphSave.ts`.
- [ ] **Step 4: Run** `npx vitest run src/lib && npx tsc -b` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): atomic graph save with conflict pre-check`.

---

### Task 6: Editing UI — toolbar, modes, inspector, Save and Discard

**Files:**
- Create: `web-ui/frontend/src/stores/GraphInspector.tsx`
- Modify: `web-ui/frontend/src/stores/GraphTab.tsx`, `web-ui/frontend/src/stores/GraphView.tsx` (edit events), `web-ui/frontend/src/styles.css`
- Test: `web-ui/frontend/src/stores/graphEditor.test.tsx` (new), `web-ui/frontend/src/stores/graph.test.tsx` (keep green)

**Interfaces:**
- Consumes: Tasks 3–5; `RecordPanel` pieces / `draftWithSchema` / `schemaProblems` for the metadata form; `DescribeStore` schema (GraphTab gets `info: StoreInfo` from `StorePage`, like other tabs).
- Produces:
  - `GraphViewProps` gains `mode?: "select" | "connect" | "add"`, `onTapBackground?: (pos: { x: number; y: number }) => void`, `onTapEdge?: (id: string) => void`, `onDeleteKey?: () => void`, `pending?: Map<string, { x: number; y: number }>` (positions for nodes added by click).
  - `GraphInspector({ selection, edits, loaded, schema, onChange, onRevert, onDelete, onPickTarget })` where `selection` is `{ kind: "node"; id } | { kind: "edge"; id } | null`.
  - `GraphTab` state: `edits: Edits`, `mode`, `selection`, `saving`, `saveError`.
- Behaviour fixed by the spec: Select (tap opens inspector; drag moves; Delete/Backspace on the focused canvas deletes the selection); Add node (tap background → inline key prompt → node at the click, opened in the inspector with required schema keys pre-filled); Connect (tap source, tap target → edge with weight `max(1, schema.edges.minWeight ?? 1)`, opened in the inspector; Esc cancels); inspector for nodes (schema-aware metadata, directed choice for new nodes only, outgoing edges with weight / target / remove, `Delete node`, `Revert`) and edges (weight, target with a "pick target" toggle, `Delete edge`, `Revert`); edge targets must be on the canvas or confirmed by `Get` (error `No record <id>`); toolbar adds `Select`, `Connect`, `Add node`, `Re-layout`, the counter, `Save`, `Discard` (inline confirm); Save disabled while any schema problem exists, the problems listed beside the counter; after Save: clear pending, re-read saved IDs with `Get` (8 at a time), drop deleted IDs; errors shown inline and pending kept.

- [ ] **Step 1: Write the failing tests** in `graphEditor.test.tsx`, driving the component through buttons, the inspector, and `GraphView` callbacks (mock `GraphView` to expose its props, so tests can call `onTapBackground`, `onSelect`, `onTapEdge`, `onDeleteKey`):
  - `adding a node and saving sends one batch`: Add node → tap background → type key `n1` → set metadata `name=x` → Save → one `DataService/Batch` whose operations are `check n1 !exists`, `insert n1`; then the counter is gone and `Get n1` was called.
  - `connect adds an edge with the schema's min weight`: schema `edges.minWeight = 2` → Connect, tap `a`, tap `b` → inspector shows weight `2`; counter `1 unsaved change`.
  - `rewire by typing an unknown target checks it exists`: type `zz` in target → `Get zz` NOT_FOUND → `No record zz`, no change.
  - `delete key deletes the selection`; `revert drops the change`.
  - `discard asks first`: Discard → confirm → counter gone, no RPC.
  - `schema problems disable Save`: required field `name` missing on a new node → Save disabled and the problem text shown.
  - `a conflict keeps pending changes`: pre-check `Get` returns changed metadata → conflict message shown, counter unchanged, no Batch.
  - `non-superuser still sees the editor; PERMISSION_DENIED shows in the save error`.
- [ ] **Step 2: Run** `npx vitest run src/stores/graphEditor.test.tsx` — FAIL.
- [ ] **Step 3: Implement** the UI per the interfaces and behaviour above.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): edit graphs on the canvas, saved atomically`.

---

### Task 7: Live updates while editing, and the leave guard

**Files:**
- Modify: `web-ui/frontend/src/App.tsx` (data router), `web-ui/frontend/src/main.tsx` if it renders `App`, `web-ui/frontend/src/stores/GraphTab.tsx`
- Test: `web-ui/frontend/src/stores/graphEditor.test.tsx`, `web-ui/frontend/src/app.test.tsx` or the existing route tests (keep green)

**Interfaces:**
- Produces: `export const routes: RouteObject[]` in `App.tsx` (the same tree `AppRoutes` renders today), and `App` renders `<RouterProvider router={createBrowserRouter(routes)} />` inside `AppProviders` (providers move inside a root route element so they sit under the router). Tests that need the blocker use `createMemoryRouter(routes, { initialEntries })`. Keep `AppRoutes` exported only if existing tests need it; otherwise switch those tests to `createMemoryRouter`.
- `useBlocker` in `GraphTab` blocks when `pendingCount(edits) > 0`; the blocked state renders an inline bar with the leave copy, `Leave` (proceed) and `Stay` (reset). `beforeunload` is registered while pending exists.

- [ ] **Step 1: Write the failing tests:**
  - `live change to an untouched record is applied`; `live change to a touched record is not applied and marks it "changed on server"`; `ready reloads the base and keeps pending`; `a reload where a changed record is gone marks it "deleted on server"`.
  - `leaving with unsaved changes asks`: with one pending change, click the `Records` tab link → the leave bar shows `You have unsaved graph changes. Leave and lose them?`; `Stay` keeps location and counter; repeating and `Leave` navigates.
  - `beforeunload is prevented only while changes are pending`.
  - All existing router-based tests still pass.
- [ ] **Step 2: Run** `npx vitest run src/stores/graphEditor.test.tsx` — FAIL.
- [ ] **Step 3: Implement** the data-router move and the live/leave behaviour.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): keep graph edits through live updates and guard leaving`.

---

### Task 8: Read-only preview on the Details tab, and docs

**Files:**
- Create: `web-ui/frontend/src/stores/GraphPreview.tsx`
- Modify: `web-ui/frontend/src/stores/StorePage.tsx` (render above `DetailsTab` for graph engines), `web-ui/frontend/src/stores/GraphView.tsx` (`readOnly`), `docs/WEBUI.md`, `TODO_LIST.md` if it lists canvas editing
- Test: `web-ui/frontend/src/stores/graphPreview.test.tsx`

**Interfaces:**
- Consumes: `GraphView` with `readOnly` (Task 3 prop): no modes, no Delete key, no edit events; `buildGraph`, `applyChanges(records, changes, max)`.
- Produces: `GraphPreview({ database, store }: { database: string; store: string })` — loads `List` with `pageSize: 200`, follows live changes with `applyChanges(..., 200)`, shows a read-only side panel (key, metadata, edges) on node click, and a link `Open in Graph tab` to `/db/<db>/<store>/graph`.

- [ ] **Step 1: Write the failing tests:** `the details tab of a graph store shows the preview with at most 200 nodes` (List called with `pageSize: 200`); `vector stores show no preview`; `clicking a node shows its key, metadata and edges read-only` (no inputs); `Open in Graph tab links to the graph tab`; `live changes beyond 200 nodes are not added`.
- [ ] **Step 2: Run** `npx vitest run src/stores/graphPreview.test.tsx` — FAIL.
- [ ] **Step 3: Implement** `GraphPreview` and wire it; update `docs/WEBUI.md` (store tabs, the canvas editor and Save semantics, the preview, the theme).
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build` — PASS.
- [ ] **Step 5: Commit** `feat(web-ui): read-only graph preview on the details tab`.
