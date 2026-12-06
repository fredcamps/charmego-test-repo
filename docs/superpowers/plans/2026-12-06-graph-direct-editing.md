# Sidebar tree, fixed record IDs and direct graph editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The sidebar becomes a linked tree (Dashboard, Users, Databases → databases → stores). Existing records keep their ID. The Graph tab stops changing under unsaved edits, and graphs are edited directly on the canvas instead of through mode buttons: click to add a node, drag from a node's border to connect, change direction from the edge.

**Architecture:** Pure logic stays in `src/lib` (`graphEdit.ts` gains `setDirected`, plus the helpers moved out of `GraphInspector.tsx`). `GraphView` stays the only Cytoscape owner and gains edge-handle dragging through `cytoscape-edgehandles`. `useGraphEditor` drops the `Mode` state and gains a "waiting server updates" queue that `GraphTab`'s live handler fills while changes are pending.

**Tech Stack:** React 19, TypeScript, react-router-dom 7 (data router), protobuf-es v2, Cytoscape 3 + `cytoscape-fcose` + `cytoscape-edgehandles` (new), Vitest + Testing Library, `src/test/fakeBackend.ts`.

**Spec:** `docs/superpowers/specs/2026-12-06-graph-canvas-editor-design.md`, section "Part 4: Follow-up changes" (Part 3 still applies where Part 4 doesn't change it).

## Global Constraints

- Branch `feat/web-ui`. Never push or merge. Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- No server, proto or web-backend change. The only new npm package is `cytoscape-edgehandles` (`npm install cytoscape-edgehandles`; commit `package.json` and `package-lock.json`; add `src/types/cytoscape-edgehandles.d.ts` if it ships no types).
- Errors show as `CODE: message`. Views reload on SSE `ready` (except where the freeze below applies). One EventSource per tab.
- Sidebar order and targets: `Dashboard` → `/`, `Users` → `/users` (superusers only), `Databases` → `/databases`, each database → `/databases/<name>`, each store → `/db/<database>/<store>`. All are `NavLink`s; names are URL-encoded in paths.
- Waiting-updates copy: `1 update from the server is waiting` / `N updates from the server are waiting`.
- Direction control copy: label `Direction`, options `directed` and `undirected`, note `Changes every edge of <id>.`
- New-edge weight: `max(1, schema.edges.minWeight ?? 1)`.
- New canvas nodes are directed unless the schema's `edges.directed === false`.
- Component files (`*.tsx`) export only components and types (Vite Fast Refresh).
- All Part 3 behaviour not named in Part 4 stays: pending edits, atomic Save with pre-check, Discard confirm, leave guard, server markers, Re-layout, the read-only preview.

## Review Focus

1. **Switching an undirected node with mirrored edges to directed.** The other end's pending record (if pending) loses its mirror, a loaded other end loses it in the view only, and the batch writes exactly the switched record (plus any pending other ends). Test in Task 4.
2. **A live change arriving while edits are pending, then Save.** The canvas doesn't change before Save. After Save, one re-read brings the server state in and the waiting counter is gone. Test in Task 3.
3. **Dragging a node's centre vs. its border.** The centre moves the node and adds no edge; the border makes an edge; dropping on blank canvas makes none. Test in Task 5.
4. **Clicking the inspector or toolbar while a key prompt is open.** This is not "outside" and doesn't cancel the prompt; clicking the page header does. Test in Task 5.
5. **The open record's ID in Search Edit.** It is disabled there too (shared panel), and creating a new record on the Records tab still allows typing an ID. Test in Task 2.

---

### Task 1: Sidebar tree

**Files:**
- Modify: `web-ui/frontend/src/pages/Layout.tsx`, `web-ui/frontend/src/stores/DatabaseList.tsx`, `web-ui/frontend/src/styles.css`
- Test: the existing sidebar tests (find them with `grep -rn "DatabaseList\|sidebar" src --include=*.test.tsx`), or a new `src/stores/sidebar.test.tsx`

**Interfaces:**
- Produces: `DatabaseList` renders a `Databases` NavLink, then a `<ul className="db-tree">` with one `<li>` per database (a NavLink to `/databases/<db>`) holding a nested `<ul className="store-tree">` of store NavLinks. `Layout` renders `Dashboard`, then `Users` (superusers only), then `DatabaseList`.

- [ ] **Step 1: Write the failing tests.**
  - `sidebar order`: as a superuser, the sidebar's links in document order start `Dashboard`, `Users`, `Databases`.
  - `databases link to their page`: with databases `default` and `shop` (store `products`), the link `default` has href `/databases/default` and `shop` has `/databases/shop`.
  - `stores link under their database`: `products` has href `/db/shop/products`, and it is inside the `shop` list item.
  - `non-superusers have no Users link`.
  - Keep the existing loading, error and live-reload tests green.
- [ ] **Step 2: Run** `npx vitest run src/stores src/pages` in `web-ui/frontend`. Expected: FAIL.
- [ ] **Step 3: Implement.** Draw the tree connector in CSS: each store `li` gets a left border, plus a short bottom-left border before its link. Don't use literal characters.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web-ui): sidebar tree linking databases and stores`.

---

### Task 2: Fixed record IDs; component files export only components

**Files:**
- Modify: `web-ui/frontend/src/stores/RecordPanel.tsx`, `web-ui/frontend/src/stores/GraphInspector.tsx`, `web-ui/frontend/src/stores/useGraphEditor.ts`, `web-ui/frontend/src/lib/graphEdit.ts`
- Test: `web-ui/frontend/src/stores/records.test.tsx`, `web-ui/frontend/src/stores/search.test.tsx`, `web-ui/frontend/src/lib/graphEdit.test.ts`

**Interfaces:**
- Produces: `edgeIdFor(records: Rec[], from: string, to: string): string` and `rewire(e: Edits, loaded: Map<string, Rec>, edgeId: string, to: string): { edits: Edits; edgeId: string }`, now exported from `src/lib/graphEdit.ts` with the same signatures and behaviour. `GraphInspector.tsx` exports only `GraphInspector` and types.

- [ ] **Step 1: Write the failing tests.**
  - `the ID of an open record cannot be edited`: on the Records tab, open record `a`; the `ID` input is disabled and shows `a`.
  - `a new record's ID can be typed`: on New record, the `ID` input is enabled.
  - `search Edit shows a disabled ID`.
  - Move any existing `edgeIdFor`/`rewire` tests to `graphEdit.test.ts`, or add one for each: `edgeIdFor` returns the `u\0…` id for two undirected nodes and the `d\0…` id otherwise.
  - `component files export only components`: a test that imports `src/stores/GraphInspector.tsx` and asserts every runtime export is a function whose name starts with an uppercase letter. Apply it to all `src/stores/*.tsx` through `import.meta.glob`.
- [ ] **Step 2: Run** `npx vitest run src/stores/records.test.tsx src/stores/search.test.tsx src/lib/graphEdit.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The ID input gets `disabled={open !== null}`. Move the helpers and update the imports. Fix any other `src/stores/*.tsx` file that the export test flags.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(web-ui): keep record IDs fixed; graph helpers out of component files`.

---

### Task 3: Freeze the Graph tab while changes are unsaved

**Files:**
- Modify: `web-ui/frontend/src/stores/GraphTab.tsx`, `web-ui/frontend/src/stores/useGraphEditor.ts`
- Test: `web-ui/frontend/src/stores/graphEditor.test.tsx`

**Interfaces:**
- Consumes: `pendingCount(edits)` and `serverMarks` from `graphEdit.ts`. The existing `ready` reload and its server-mark logic in `GraphTab`.
- Produces:
  - `GraphTab` keeps `waiting: number`, the count of live record changes plus `ready` events received while `pendingCount > 0`.
  - The toolbar shows the waiting copy from Global Constraints while `waiting > 0`.
  - When pending goes to 0 through Save or Discard and `waiting > 0`, run one reload (the same as `ready`: re-read loaded records, place new nodes with `placeNew`, no full layout), then set `waiting = 0`.

- [ ] **Step 1: Write the failing tests.**
  - `live changes wait while edits are pending`: make one edit, then emit a live UPDATE for untouched record `b`. The canvas props (from the mocked GraphView) still show `b`'s old metadata, and the text `1 update from the server is waiting` appears.
  - `touched records are still marked`: a live UPDATE of an edited record shows `changed on server`.
  - `ready waits too`: with pending edits, a `ready` makes no `List`/`Get` call, and the counter counts it.
  - `after Save the waiting updates are applied once`: Save succeeds, then exactly one reload happens, `b` shows its new metadata, and the waiting text is gone.
  - `after Discard the same reload happens`.
  - `with nothing pending, live changes apply at once` (existing behaviour; keep or add).
  - `the layout is not re-run by the reload`: the mocked GraphView's `relayout` prop is unchanged.
- [ ] **Step 2: Run** `npx vitest run src/stores/graphEditor.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** in `GraphTab`'s live handler and `useGraphEditor`'s save/discard completion.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web-ui): hold server updates while graph edits are unsaved`.

---

### Task 4: Click an edge to change direction, weight, or remove it (`setDirected`)

**Files:**
- Modify: `web-ui/frontend/src/lib/graphEdit.ts`, `web-ui/frontend/src/stores/GraphInspector.tsx`, `web-ui/frontend/src/stores/useGraphEditor.ts`
- Test: `web-ui/frontend/src/lib/graphEdit.test.ts`, `web-ui/frontend/src/lib/graphSave.test.ts`, `web-ui/frontend/src/stores/graphEditor.test.tsx`

**Interfaces:**
- Produces:
  - `setDirected(e: Edits, loaded: Map<string, Rec>, id: string, directed: boolean): Edits`. It throws `Record <id> not found` like the other actions.
  - It changes the record's `directed` flag and keeps its `edges`. It keeps the mirror invariant as the spec describes. A node that becomes directed: every other pending undirected record drops its entry for `id`; loaded undirected ends drop it in the view only. A node that becomes undirected: every other pending undirected target gains `id` with the same weight; loaded ends match in the view only.
  - Clicking an edge opens the edge inspector, which offers three things together: change the relation's direction, change its weight, and remove it.
    - `Direction` is a select (`directed` / `undirected`) bound to the listing record's `directed` flag, with the note `Changes every edge of <id>.` It is disabled when `schema.edges.directed` is set.
    - `Weight` is a number input that calls `setEdgeWeight`. A value outside the schema's min/max shows the schema problem and disables Save, as other schema problems do.
    - `Remove edge` calls `removeEdge`, then closes the inspector.
    - `Revert` and the target field from Part 3 stay.
  - The node inspector's directed choice is shown for every node and calls `setDirected`.

- [ ] **Step 1: Write the failing tests.**
  - `graphEdit.test.ts`:
    - `undirected → directed drops pending mirrors`: a and b are both undirected and both pending, each listing the other. `setDirected(a, true)` leaves b with no entry for a; a still lists b; the view shows one directed edge a→b.
    - `undirected → directed with a loaded other end`: pending holds only a, and the view shows no b→a edge.
    - `directed → undirected adds mirrors to pending undirected targets`.
    - `only the switched record becomes pending when the other end is loaded`.
    - `setDirected on a new node keeps it new`.
  - `graphSave.test.ts`: `a direction switch writes an update with the new directed flag and a metadata check`.
  - `graphEditor.test.tsx`:
    - `edge inspector changes the source node's direction`: open edge a–b, choose `directed`. The note `Changes every edge of a.` is shown and the counter reads `1 unsaved change`.
    - `direction is disabled when the schema fixes it`.
    - `clicking an edge offers direction, weight and remove`: after `onTapEdge(<a–b id>)`, the inspector shows a `Direction` select, a `Weight` input and a `Remove edge` button.
    - `edge weight edit`: set `Weight` to 3. The pending record `a` lists `b` with weight 3, and the counter reads `1 unsaved change`.
    - `remove edge`: click `Remove edge`. The edge is gone from the view, the inspector is closed, and the counter reads `1 unsaved change`.
    - `weight outside the schema range disables Save`: with schema `maxWeight` 5, a weight of 9 shows the problem and Save is disabled.
- [ ] **Step 2: Run** `npx vitest run src/lib/graphEdit.test.ts src/lib/graphSave.test.ts src/stores/graphEditor.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web-ui): change edge direction from the edge inspector`.

---

### Task 5: Direct manipulation instead of modes

**Files:**
- Modify: `web-ui/frontend/src/stores/GraphView.tsx`, `web-ui/frontend/src/stores/GraphTab.tsx`, `web-ui/frontend/src/stores/useGraphEditor.ts`, `web-ui/frontend/src/styles.css`, `web-ui/frontend/package.json`, `web-ui/frontend/package-lock.json`, `docs/WEBUI.md`
- Create: `web-ui/frontend/src/types/cytoscape-edgehandles.d.ts` (if needed)
- Test: `web-ui/frontend/src/stores/GraphView.test.tsx`, `web-ui/frontend/src/stores/graphEditor.test.tsx`, `web-ui/frontend/src/stores/graphLayout.headless.test.ts` (or a new headless test for edge handles)

**Interfaces:**
- Consumes: Task 4's `setDirected`, the existing `addNode` and `addEdge`.
- Produces:
  - `GraphViewProps` loses `mode` and gains `onConnect?: (from: string, to: string) => void`, fired by edgehandles on a completed drag to a different node. Edgehandles is disabled when `readOnly` is set.
  - `onTapBackground` now always opens the key prompt. `onSelect` and `onTapEdge` always select.
  - `useGraphEditor` loses `Mode`, `mode` and `setMode`, and gains `cancelInteraction()`: it closes the key prompt, cancels an edge drag and clears the selection.
  - `GraphTab` calls `cancelInteraction` on `pointerdown` anywhere in the document outside the canvas box, the inspector and the toolbar.
  - New nodes are created with `directed = schema?.edges?.directed ?? true`.

- [ ] **Step 1: Write the failing tests.**
  - `graphEditor.test.tsx`:
    - `no mode buttons`: no buttons named `Select`, `Connect` or `Add node`.
    - `clicking blank canvas opens the key prompt`: call `onTapBackground({x, y})`, type `n1`, press Enter. Node `n1` is new, directed, and open in the inspector.
    - `dragging from a node to another makes an edge`: `onConnect("a","b")` adds edge a→b with the schema's min weight. The edge is selected and the counter shows `1 unsaved change`.
    - `connect to itself does nothing`.
    - `clicking outside cancels`: open the key prompt, then fire `pointerdown` on the page header. The prompt is gone and nothing is selected.
    - `clicking the inspector is not outside`: with a node selected, fire `pointerdown` inside the inspector. The node stays selected.
    - `Esc cancels the key prompt`.
  - `GraphView.test.tsx` (mocked cytoscape): `edgehandles complete calls onConnect`; `readOnly disables edgehandles`; `a node drag without the handle does not call onConnect`.
  - Headless (real cytoscape plus edgehandles registered): it initialises without errors next to fcose.
- [ ] **Step 2: Run** `npx vitest run src/stores/graphEditor.test.tsx src/stores/GraphView.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** `npm install cytoscape-edgehandles`. Register it once next to fcose. Use `cy.edgehandles({ snap: true, canConnect: (s, t) => !s.same(t), edgeParams: () => ({}) })`. On `ehcomplete`, remove the extension's temporary edge and call `onConnect(source.id(), target.id())`. The real edge comes back through props. Show the handle on node hover. Update `docs/WEBUI.md`: describe the editing gestures, the direction control, the freeze while unsaved, the sidebar tree and the fixed IDs.
- [ ] **Step 4: Run** `npx vitest run && npx tsc -b && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web-ui): edit graphs by clicking and dragging on the canvas`.
