# Databases screen with rename, graph canvas editor, store tabs, layout fix and Go theme — design

Status: draft 2026-12-06 (builder-checked twice).

Built in three parts, in this order, each with its own plan:

1. **Server:** the `RenameDatabase` RPC.
2. **Databases screen.**
3. **Graph work:** the canvas editor, store tabs, layout fix and Go theme.

## Intent

Today the web admin UI's Graph tab (`/db/<database>/<store>/graph`) only
shows a graph store's nodes and edges. The user wants the canvas to be
where graphs are made and maintained:

- build a graph from scratch,
- edit existing graphs,
- rewire edges (point an edge at another node),
- fix individual nodes (their metadata).

They also want:

- the same graph shown read-only on the store's main page (`/db/<database>/<store>/`),
- nodes no longer drawn on top of each other when the graph first loads,
- a better look and feel, with a theme built from the Go brand colours;
- the store page (`/db/<database>/<store>/`) organised as tabs for Search,
  Graph (view/edit) and the record list, with visible Edit and Delete
  buttons on every search result.

## Goals

- **Edit the canvas.** On the Graph tab you can add nodes, delete nodes,
  edit a node's metadata, add edges, delete edges, change an edge's
  weight, and point an existing edge at another target node.
- **Edits stay in memory until Save.** Nothing is written while you edit.
  "Save" commits every pending change at once, all-or-nothing.
  "Discard" throws them away.
- **The canvas shows pending changes clearly.** Pending changes look
  different from saved ones: new, changed and deleted elements are
  visibly marked, and a counter shows how many changes are pending.
- **Read-only preview.** A graph store's main page shows the graph in a
  read-only canvas. Clicking a node shows its details, and there is a
  link to the Graph tab to edit.
- **No overlapping nodes.** After any load, "Load more", "Expand", search
  or live update, no two nodes overlap. Nodes you dragged stay where you
  put them, and a "Re-layout" button re-runs the layout for everything.
- **Store tabs.** The store page's tabs are links separated by ` | `, in
  order: Details, Records, Search, Graph (graph engines only), and
  Analytics (graph-olap only).
  Search results carry visible Edit and Delete buttons.
- **Go theme.** The whole UI, not only the graph, uses the Go brand
  palette.

- **Databases screen.** The sidebar's "Databases" heading links to a
  `/databases` screen. There you can:
  - create, rename and delete databases;
  - manage a database's stores;
  - grant and revoke users' access to a database.

## Non-goals

- **Renaming a node's key (ID).** The key is the record ID, and the user
  dropped renaming. A new node's key is chosen once, when it is created.
- Editing vector stores on a canvas.
- Multi-user merging. A conflicting save is reported and you decide;
  nothing is merged automatically.
- Undo/redo history beyond "Discard all" and per-element revert.
- Dark mode.

## Anti-goals

- **A half-applied save.** Either every pending change is written or none
  is.
- **Silently overwriting someone else's change.** If a node you edited
  was changed by someone else after you loaded it, Save fails and says
  which node; it does not write over it.
- **Losing pending edits without warning.** Leaving the tab, closing the
  page, or switching store with pending changes asks for confirmation
  first.
- **Live updates rearranging the graph** under the cursor while you edit.

## Constraints

- **Frontend stack.** React 19, TypeScript, protobuf-es v2, Vitest and
  Cytoscape 3 in `web-ui/frontend`. Add no new npm packages unless a step
  below names one (only `cytoscape-fcose` is named).
- **No server or proto change needed.** `DataService/Batch` already
  exists:
  - it runs 1–1000 operations atomically (`insert`, `upsert`, `update`,
    `delete`, `check`);
  - a failed `check` gives ABORTED;
  - other errors name the failing operation's index.
  - The web backend already allows it, since it allows every unary
    DataService method.
- **Batch limit.** At most 1000 operations per Save. Above that, Save
  refuses with a message asking to save in smaller steps.
- **Rules from the earlier web UI parts stay:**
  - errors show as `CODE: message`;
  - views reload on SSE `ready`;
  - one EventSource per tab;
  - writes need WRITE on the database, and the server enforces it.
- **The schema still applies.** The node form reuses the Records tab's
  schema-aware pieces (`RecordPanel`, `draftWithSchema`,
  `schemaProblems`).
- **How edges are stored.** Edges belong to their source node's record
  (`Record.edges`: `to`, `weight`). A record is either directed or
  undirected. This shapes the mapping below.
- **Server graph rules** (`internal/graph/graph.go`):
  - An edge between two undirected nodes is one symmetric relation. The
    server mirrors it, and creating, changing or removing it on either
    end affects both.
  - Edge targets must exist at write time.
  - Deleting a node removes every edge to it on the server, loaded or
    not, so no dangling edges are left.
- **Batch errors.** A failed `check` returns ABORTED with a message that
  names the record: `metadata of record "<id>" changed`,
  `record "<id>" exists` or `record "<id>" does not exist`. Other batch
  errors name the index of the failing operation.

## Approaches

1. **Build the editing tools on the Cytoscape canvas we already use
   (chosen, controller's call).**
   - Tools: modes in a toolbar (Select, Connect, Add node), and a side
     inspector panel.
   - Cost: no new package, and everything is testable through the
     component and a small pure "pending changes" module.
2. **Add the `cytoscape-edgehandles` plugin** for drag-to-connect.
   - Gain: a smoother gesture for less code.
   - Cost: a new package, and hard to test under jsdom.
   - It can be added later on top of approach 1.
3. **Move to React Flow.**
   - Gain: a ready-made editor feel.
   - Cost: rewriting the Graph tab, a large new package, and poorer
     handling of thousands of nodes.
   - Rejected.

The user chose to keep edits in memory until Save (over saving every
action straight away).

## Design

### Part 1: `RenameDatabase` (server)

**API**

- New `DefinitionService` method:
  `rpc RenameDatabase(RenameDatabaseRequest) returns (RenameDatabaseResponse);`
  - `message RenameDatabaseRequest { string name = 1; string new_name = 2; }`
    — both fields required.
  - `message RenameDatabaseResponse {}`.
  - Needs superuser, like `CreateDatabase` and `DropDatabase`.
- Status codes:
  - `INVALID_ARGUMENT`: an invalid name, or `new_name` equal to `name`.
  - `NOT_FOUND`: `name` does not exist.
  - `ALREADY_EXISTS`: `new_name` is already taken.
  - `FAILED_PRECONDITION`: renaming the default database, matching the
    rule for dropping it.
  - `UNAVAILABLE` during shutdown.

**Catalog: `Catalog.RenameDatabase(name, newName string) error`**

Runs under the catalog write lock, so no other catalog operation
interleaves. In order:

1. Validate the request.
2. Record the rename in `catalog.json` before touching any file. The
   entry moves to `newName` with a marker `RenamedFrom: name`, and the
   file is saved. If the save fails, nothing has changed.
3. Close every store of the database that keeps data on disk: graph with
   a journal, `graph-olap` with a journal, and `diskann`. Their open files
   and saved paths still point at the old directory.
   - Stores that keep data only in memory (`hnsw`, and graph with
     `graph_journal = off`) are **not closed**. Closing them would lose
     their data. They move to the new name as they are.
4. Rename `databases/<name>` to `databases/<newName>` with `os.Rename`.
5. Reopen the closed stores from the new paths.
6. Clear the marker and save `catalog.json`.
7. Replace the `Database` object. The old `*Database` is marked renamed,
   so a request still holding it fails with NOT_FOUND. A new `*Database`
   for `newName` holds the reopened stores and the moved in-memory stores.
8. Publish `DatabaseRenamed`.

If step 4 or 5 fails, the error is returned and the marker stays. The
next `Open` finishes the rename.

**Crash recovery in `Catalog.Open`**

This runs before `removeLeftovers`, which would otherwise delete the old
directory as unknown. For every entry that has `RenamedFrom`:

- If `databases/<old>` exists and `databases/<new>` does not, rename it.
- Clear the marker and save.
- If both directories exist, fail `Open` with `ErrInvalid`, naming both
  paths. That state only arises from manual tampering.

**Grants (server)**

- Grants on `name` move to `newName`, in the same way as
  `Server.dropDatabase`, under `grantMu`.
  - Before the catalog step, copy every grant on `name` to `newName`
    with a new `Auth.CopyGrants(from, to)`.
  - After the rename succeeds, remove the old grants with
    `Auth.RevokeDatabase(name)`.
  - If the catalog rename fails before it takes effect, remove the
    copies.
- At startup, the server compares the catalog with the users file. Any
  database whose rename was finished during catalog recovery has its old
  grants moved, using the catalog's list of finished renames. This way a
  database created later under the old name never inherits them.
- A failure only ever loses access, never grants it.

**Event**

- New `changefeed.DatabaseRenamed`, appended after `StoreAltered`.
- Proto: `CATALOG_KIND_DATABASE_RENAMED = 7;`, plus a new field
  `string new_name` on the catalog change message.
- Routed like `DatabaseDropped`:
  - catalog-feed subscribers receive it;
  - subscribers of the old database receive it, and their subscriptions
    then end.
- The web backend's SSE passes it through, so the web UI can follow the
  rename.

**Docs**

`docs/API.md`, `TODO_LIST.md` (if it lists the item) and
`INTERNAL_PACKAGES.md`.

**Tests**

- Rename with each engine type. Data survives, including in-memory
  stores.
- Restart after a rename.
- Crash between saving `catalog.json` and renaming the directory, using
  a test hook. The next `Open` finishes the rename, and the data is
  intact.
- Grants move to the new name.
- Error codes.
- A Watch subscriber of the old database gets `DATABASE_RENAMED` with
  `new_name`, and its stream then ends.
- A write racing the rename either lands before it or fails with
  NOT_FOUND. It never lands in the old directory.

**Decisions after the builder check** (controller's calls)

- **Commit events from stores that stay open.** The catalog's `OnCommit`
  closure stops capturing the database name.
  - It reads the name from a small per-database holder, a pointer the
    catalog owns, and the rename updates that holder under the catalog
    lock.
  - This way the in-memory stores that stay open publish under the new
    name.
  - The same holder is used for every store, which keeps the code the
    same for both kinds.
- **Ending the old Watch stream.** A Watch on the old database receives
  `DATABASE_RENAMED`, with `new_name`, and then ends with NOT_FOUND, as a
  drop does (`monitor.go`).
  - The web backend hub (`hub.go`) remembers that the last catalog event
    it forwarded for that scope was a rename. It then sends
    `reset renamed`, not `reset dropped`.
  - The frontend navigates on the `DATABASE_RENAMED` event itself, so the
    reset arrives for a scope it has already left and is ignored, as
    scope-change filtering already does.
  - `monitor.go`, `hub.go` and their tests are in scope.
- **Writes that race the rename.** A write that holds a store handle
  while the rename runs either lands before the store closes or fails.
  - A closed store fails with `CLOSED`, which maps to `UNAVAILABLE`.
  - A request that looks the database up after the swap gets `NOT_FOUND`.
  - The test accepts either, and asserts that no successful write is
    lost: after a reopen, every acknowledged write is present under the
    new name.
- **The marker's on-disk shape and the pending grant move.**
  - `databaseEntry` gains `RenamedFrom string \`json:"renamed_from,omitempty"\``.
    There is no version bump: the field appears only during a rename.
    An older binary would refuse such a file, because the decoder rejects
    unknown fields. That is acceptable, since only a crashed rename
    leaves it.
  - The marker is cleared only after the grants have moved, so it also
    marks a grant move that has not finished yet.
  - The catalog exposes `PendingRenames() map[string]string`, mapping
    new name to old, and `FinishRename(newName string) error`, which
    clears the marker and saves.
  - Order for an online rename:
    1. Copy the grants.
    2. Save the catalog with the marker.
    3. Rename the directory.
    4. Reopen the stores.
    5. Revoke the old grants.
    6. Call `FinishRename`.
  - Superseded by the final review: the marker is saved first and the
    grants are copied only once the rename took effect (marker, directory,
    reopen, copy, revoke, `FinishRename`), so no grant is written for a
    name the catalog does not reserve.
  - At startup, the catalog's `Open` finishes any directory rename it
    finds. The server then moves the grants for each pending rename and
    calls `FinishRename`. Every step is safe to repeat.
- **Moving grants.**
  - `Auth.CopyGrants(from, to string)` overwrites any grant a user already
    has on `to`, so the moved grants win. A stale grant on an unused name
    can only come from editing the users file by hand.
  - Grants on all databases (`*`) are never touched.
  - `*` is not a valid database name, so it can never be renamed.

### Part 2: Databases screen (`/databases`)

- **Sidebar.**
  - The "Databases" heading becomes a link to `/databases`.
  - The inline "Create database", drop and "New store" controls move off
    the sidebar, which then only lists databases and stores for
    navigation.
- **List.** One table row per database, showing:
  - the name;
  - the store count (from `ListStores`);
  - an access summary, shown only to superusers (from `ListUsers`):
    "alice (admin), bob (read)";
  - **Edit** and **Delete** buttons.
  - "+ New database" opens an inline form that calls `CreateDatabase`.
- **Delete.** Deleting keeps today's type-to-confirm: you type the
  database name, then confirm.
- **Edit** opens `/databases/<name>` with three sections:
  - **Name.** A rename form that calls `RenameDatabase`. On success the
    page moves to `/databases/<new>`. It is hidden for the default
    database.
  - **Stores.** The table lists each store's name, engine and schema
    summary.
    - "New store" opens today's `StoreCreateForm`.
    - Each store has a drop button, with type-to-confirm, and an "Open"
      link to the store page. Edit schema lives on the store's Details tab.
  - **Access.** This section is for superusers only. A table shows each
    user's privilege on this database, with a select (read, write,
    admin, or none) that calls `Grant` or `Revoke`.
    - Grants on all databases (`*`) are shown read-only, with the note
      "via all databases".
- **Permissions.** The session already says whether the user is a
  superuser (`session.superuser`). It decides what is shown:
  - Create, rename and delete database, and the Access section, need
    superuser, and are hidden for everyone else, as the sidebar does
    today.
  - Store create and drop need ADMIN on the database, which the UI cannot
    see, so they are shown to everyone. The server enforces them, and
    `PERMISSION_DENIED` shows inline.
  - `ListUsers` already returns each user's grants, including `*`, so
    the Access table needs no new RPC.
  - These are controller's calls.
- **Live updates.**
  - A `DATABASE_CREATED`, `DATABASE_DROPPED` or `DATABASE_RENAMED`
    event reloads the list and the sidebar.
  - On a store page or a database page whose database was renamed, the
    UI navigates to the same page under `new_name` and moves its live
    scope there.
  - If the database was dropped, the page shows "This database was
    deleted" with a link to `/databases`.


### Part 3: Graph work

#### Pending changes model (`src/lib/graphEdit.ts`, pure, unit-tested)

- **Pending state.** The tab holds the loaded records, the base, and a
  pending map: record ID → `{ kind: "new" | "changed" | "deleted", record }`.
  - For every record the user touches, the original base metadata is
    also kept, for the conflict check.
- **Every action edits the source record in pending:**
  - Add node: a new record with no edges.
  - Edit metadata: the record becomes `changed`.
  - Add, delete or retarget an edge: the source node's `edges` list
    changes.
  - Delete a node: the record becomes `deleted`.
    - Edges pointing to it disappear from the view. Nothing is added to
      pending for them, because the server removes every edge to a
      deleted node itself.
    - Records loaded later (by Load more, search or Expand) that have an
      edge to a pending-deleted node show that edge as deleted too.
  - Undirected edges (controller's call):
    - An edge between two undirected nodes is one edge in the view, as
      `edgesOf` already merges it.
    - Editing it changes whichever loaded endpoint's record lists it in
      `edges`; the server mirrors the other end. Only that record becomes
      `changed`.
    - Connect between two undirected nodes adds one edge, to the node
      clicked first.
  - Edge targets (controller's call): the target of a new or rewired edge
    must be either a node on the canvas (loaded or pending-new) or an ID
    typed into the target field that a `Get` confirms exists.
- **The view is computed.** It is base plus pending, built with the
  existing `buildGraph`, and each element gets a status: `new`,
  `changed` or `deleted`. Deleted elements stay visible until Save,
  struck through or faded.
- **Base.** A record's base is its state when it was first changed in
  pending, wherever it was loaded from.
- **Save**, in order:
  1. **Pre-check (not atomic).** `Get` every changed or deleted record and
     compare its metadata, directed flag and edges with its base. Any
     difference stops the save with "<id> changed since you loaded it;
     reload it or discard your change." This is what catches edge
     changes, which the server's `check` cannot see.
  2. **One atomic `Batch`.**
     - Checks first:
       - for each changed or deleted record,
         `check { id, exists: true, match_metadata: true, metadata: base }`;
       - for each new record, `check { id, exists: false }`.
     - Then the writes, in this order, so edge targets exist:
       1. inserts of new records without their edges;
       2. updates that give the new records their edges;
       3. updates of changed records;
       4. deletes.
  3. **Errors.**
     - ABORTED shows the server's message, which names the record, with
       the same advice.
     - Any other error maps the operation index back to its record ID:
       "<id>: CODE: message".
     - Pending changes are kept on any failure.
  - **Residual gap (accepted, controller's call).** If someone changes only
    edges in the milliseconds between the pre-check and the batch, their
    change is overwritten. Closing that gap needs a server-side edge
    check, which is out of scope.
- **Batch limit.** More than 1000 operations is refused before sending.
- **After a successful Save:**
  - pending is cleared;
  - saved IDs are re-read with `Get`, at most 8 at a time, so the base
    matches what the server stored after schema normalization;
  - deleted IDs are dropped from the base.
- **Pending survives** Load more, search, Expand and `ready` reloads.
  - If a reload shows that a pending `changed` record no longer exists on
    the server, it gets a "deleted on server" marker, and Save's
    pre-check reports it.

#### Graph tab editing UI (`GraphTab`, `GraphView`, new `GraphInspector`)

- Editing is on for `GRAPH` and `GRAPH_OLAP` stores. Controls are shown to
  everyone who can open the store; the server enforces WRITE and
  `PERMISSION_DENIED` shows in the Save error (the UI does not know a
  user's grants). (Controller's call, as for "Edit schema".)

- **Toolbar.** The existing controls (Load more, Live, Search) stay, and
  these are added:
  - mode buttons **Select**, **Connect** and **Add node**;
  - **Re-layout**;
  - a pending counter, "3 unsaved changes";
  - **Save** and **Discard**. Discard asks for confirmation inline, the
    same way the other tabs do.
- **Select mode.**
  - Click a node or edge to open it in the inspector.
  - Drag a node to move it; this is position only and not a data change.
  - Press Delete or Backspace to delete the selected element (the focus
    must be on the canvas).
- **Add node.**
  - Click empty canvas to open a small inline prompt for the key.
  - The key must be non-empty and not already used by a loaded or
    pending node. That check is client-side only; the Save check catches
    the rest.
  - The node appears where you clicked and opens in the inspector, with
    required schema keys pre-filled.
- **Connect.**
  - Click the source node, then the target node, to add an edge with
    weight 1, or the schema's `min_weight` when it is above 1.
  - The edge then opens in the inspector to set its weight.
  - Esc cancels.
- **Inspector, for a node:**
  - the schema-aware metadata form (`RecordPanel` pieces), and the
    directed/undirected choice for a new node;
  - its outgoing edges, each with weight, a "target" field to rewire it,
    and remove;
  - "Delete node" and "Revert" (drops that record's pending change).
  - Form changes go into pending as you type, or on blur; this is the
    builder's choice, as long as the canvas updates.
- **Inspector, for an edge:** weight, target (rewire), "Delete edge" and
  "Revert".
  - A rewire can also pick the new target by clicking a node while the
    inspector's "pick target" toggle is on.
- **Live updates while editing.**
  - A change to a record you have not touched is applied as today.
  - A change to a record with a pending change is not applied to the
    view. The record gets a "changed on server" marker, and Save's check
    will catch it.
  - `ready` reloads the base and keeps pending.
- **Leaving with unsaved changes.** With pending changes, a tab change or
  route change inside the app asks for confirmation, using react-router's
  blocker. Closing the browser tab triggers `beforeunload`.
- **Schema problems.** `schemaProblems` for each new or changed node is
  shown on that node in the inspector, and Save is disabled while any
  exist. The pending counter lists them.

#### Read-only preview on the store's main page

- **Where it shows.** For graph engines (`GRAPH`, `GRAPH_OLAP`), the
  store's default view (`/db/<db>/<store>` with no tab) shows a
  read-only graph above the Details content.
  - It shows the first page, up to 200 nodes.
  - It has "Open in Graph tab".
- **What it uses.** The same `GraphView` with `readOnly`: no editing
  modes, no Delete key, no inspector editing. Clicking a node shows its
  key, metadata and edges in a small read-only panel.
- **Live behaviour.** It follows live changes like the Graph tab, and
  never loads more than its cap.

#### Store page tabs and Search actions (`StorePage`, `SearchTab`)

- **Tabs** (user's choice, 2026-12-06, replacing the earlier "Overview"
  tab bar): the store page shows its tabs as plain links separated by
  ` | `, in this order: `Details | Records | Search | Graph`, plus
  `| Analytics` for graph-olap. The current tab is shown as text (not a
  link) and marked `aria-current="page"`.

  | Tab | Path | Content |
  |---|---|---|
  | Details | `details`; also the default when no tab is given | read-only graph preview (graph engines) above today's Details content, including "Edit schema" |
  | Records | `records` | today's record list with its node panel |
  | Search | `search` | today's Search, plus row actions |
  | Graph | `graph` | the canvas editor; graph engines only |
  | Analytics | `analytics` | unchanged; graph-olap only |

- **Search row actions.** Every result row gets **Edit** and **Delete**
  buttons, always visible, not shown on hover.
  - Edit opens the same side panel the Records tab uses (`RecordPanel`),
    with Save, Upsert, Delete and Close. These write straight away, as in
    the Records tab; staging until Save applies to the graph canvas only.
  - Delete asks for confirmation inline, as the Records tab does, then
    deletes. The row shows the existing "deleted" marker.
  - A deleted row disables Edit.
  - After a save, the row shows the saved record. The search is not
    re-run, so the hit order stays stable.

#### Layout fix (`GraphView`)

- **Cause.** Today only newly added nodes are laid out (`cose` on the
  new subset), so live, expanded or searched nodes land near the centre
  on top of existing ones.
- **Measured cost of `cose`** (headless Cytoscape under Node, 2 edges
  per node): 500 nodes 3.0 s, 2,000 nodes 53 s, 5,000 nodes 6 min 17 s.
  Adding the elements themselves takes under 70 ms. A full layout after
  every update would freeze the tab, so the fix places new nodes
  incrementally and runs a full layout only when asked.
- **Layout package.** Add `cytoscape-fcose` (user approved,
  2026-12-06). It is the only new npm package in this design.
- **Fix:**
  - **First load:** a full `fcose` layout over every node, and the view
    is fitted. Above `FULL_LAYOUT_MAX = 1000` nodes, the first load uses
    a `grid` layout instead and shows "Large graph: arranged in a grid.
    Use Re-layout for a force layout (may take a while)."
  - **Nodes added later** (Load more, Expand, search, live updates,
    "Add node"): no layout run. Each new node is placed by a pure
    function, `placeNew` in `src/lib/graphLayout.ts`:
    - next to the centre of its already-placed neighbours (either edge
      direction);
    - nodes with no placed neighbour go in a grid beside the bounding
      box of the placed nodes;
    - a placed node is then nudged outward in steps until its box
      overlaps no other node's box (a spatial grid index keeps this
      fast).
    - Existing nodes never move, so live updates do not rearrange the
      graph under the cursor. Dragged nodes keep their position.
  - **Re-layout** runs a full `fcose` layout over every node (dragged
    ones included) and fits. Above `FULL_LAYOUT_MAX` it asks first:
    "Re-layout N nodes? This may take a while." The canvas shows
    "Laying out…" while it runs.
- **Acceptance.**
  - After a first load, a Re-layout, and adding nodes later, no two node
    bounding boxes overlap. Tests assert this on Cytoscape's headless
    instance, and `placeNew` has its own unit tests.
  - **Speed:** `placeNew` for 500 new nodes on a 5,000-node canvas runs
    in under 100 ms in the unit test.

#### Go theme (`src/styles.css`, Cytoscape style)

- **Colours.** The CSS variables move to the Go brand palette:

  | Variable | Colour | Use |
  |---|---|---|
  | `--accent` | Gopher Blue `#00ADD8` | primary buttons, active tab, selection |
  | `--accent-dark` | `#007D9C` | links, headings, hover |
  | `--accent-light` | Light Blue `#5DC9E2` | highlights, focus rings |
  | `--ok` | Aqua `#00A29C` | success |
  | `--down` | Fuchsia `#CE3262` | errors, deletes |
  | `--warn` | Yellow `#FDDD00` | pending or unsaved markers, with dark text |
  | `--text` | near-black `#202224` | body text |

  Backgrounds stay light neutrals.
- **Shell.** The header bar becomes dark teal `#007D9C` with white text
  (4.76:1), with a Gopher Blue stripe along its bottom edge.
- **Graph colours:**
  - nodes are Gopher Blue;
  - placeholders are dashed;
  - selection uses a dark-teal border;
  - new elements are Aqua;
  - changed elements have a Yellow border;
  - deleted elements are faded Fuchsia;
  - search highlights are Light Blue.
- **Contrast.** Text on coloured backgrounds keeps at least 4.5:1
  contrast. A unit test checks the palette's text/background pairs
  (controller's call). Measured ratios:
  - White on Gopher Blue is 2.64:1, so white text never sits on Gopher
    Blue.
  - Primary buttons are Gopher Blue with near-black text (6.06:1), or
    dark teal with white text (4.76:1).
  - White on Aqua is 3.16:1, so Aqua is an accent only and never a
    background for text.
  - Yellow takes near-black text (11.8:1).
  - White on Fuchsia is 4.93:1.

## Left to the builder

- **Inspector internals:** component split, CSS layout and keyboard
  shortcuts beyond Delete and Esc.
- **When form edits enter pending:** per keystroke or on blur.
- **Layout tuning:** exact `fcose` parameters, the nudge step, and the grid used for
  isolated nodes.
- **Test fakes:** how tests fake Cytoscape interactions. Prefer driving
  the component through its buttons and the inspector, plus
  `cy.emit` on the headless instance.

## Part 4: Follow-up changes (requested after Part 3)

The user asked for these after using Part 3. Their decisions are marked
"(user)"; the rest are the controller's calls.

### Sidebar tree

The sidebar becomes one tree, in this order:

```
Dashboard                → /
Users                    → /users        (superusers only, as today)
Databases                → /databases
  default                → /databases/default
  shop                   → /databases/shop
   └ products            → /db/shop/products
```

- Every entry is a link (`NavLink`, so the current page is marked).
  Database entries link to `/databases/<name>`; store entries link to
  `/db/<database>/<store>`.
- Stores hang under their database with a tree connector drawn in CSS
  (a left and bottom border), not with literal characters.
- Loading, error and "No databases" states and the live reload stay as
  they are.

### Records: the ID is fixed once a record exists

In the record panel (Records tab, and the Search tab's Edit, which reuses
it), the ID input is disabled for an open (existing) record. It stays
editable when creating a new record.

### Fast Refresh warning

`GraphInspector.tsx` exports helper functions (`edgeIdFor`, `rewire`)
next to its component, which breaks Vite Fast Refresh ("edgeIdFor export
is incompatible"). Move the helpers to `src/lib/graphEdit.ts`; component
files export only components and types.

### Graph tab: freeze while unsaved (user)

While there are unsaved changes, nothing from the server changes the
canvas:

- Live changes and `ready` reloads are queued, not applied. Node
  positions never move on their own.
- The toolbar shows `1 update from the server is waiting` /
  `N updates from the server are waiting`.
- Touched records still get the "changed on server" / "deleted on server"
  markers, as these don't change the canvas.
- After Save or Discard, the queue is dropped and the loaded records are
  re-read once (the same reload as a `ready`), placing any new nodes with
  `placeNew`.
- With no unsaved changes, live updates apply as today.
- The Save pre-check is unchanged and still catches conflicts.

### Graph tab: direct manipulation instead of modes

- The Select / Connect / Add node buttons are removed (user). The toolbar
  keeps Re-layout, the counter, Save, Discard and Live.
- **Click blank canvas** → the inline key prompt opens at that point.
  Enter creates the node there and opens it in the inspector, with the
  schema's required keys pre-filled (user).
- **Drag from a node's border (edge handle) and drop on another node** →
  a new edge from the first to the second node (user), with weight 1 or
  the schema's `min_weight` when that is above 1. It uses the
  `cytoscape-edgehandles` extension (user allowed it). Dragging a node's
  centre still moves it. Dropping on blank canvas or on the source makes
  no edge.
- **Direction (user: toggle the source node).** Direction belongs to a
  node's record, so:
  - New nodes created on the canvas are directed by default (unless the
    schema forces undirected), so a drag from a new node makes a directed
    edge (controller's call, to honour "must create a directed edge"
    without changing other nodes).
  - Clicking an edge opens the edge inspector (user), which offers:
    - changing the relation's direction (directed or undirected);
    - changing its weight;
    - removing it.
  - The direction control shows `Direction: directed | undirected`. Changing
    it sets the `directed` flag of the record that lists the edge, and
    says `Changes every edge of <id>.` It is disabled when the schema
    fixes `edges.directed`.
  - The node inspector keeps its directed choice, now for every node, not
    only new ones.
  - The pending model keeps the undirected-mirror invariant across the
    switch: a node that becomes directed loses its mirror entries on other
    undirected records (pending ends updated, loaded ends adjusted in the
    view only); a node that becomes undirected gains mirrors on undirected
    targets the same way.
- **Click a node or edge** → it opens in the inspector (select).
- **Click outside the canvas box** → back to plain select: the key prompt
  and any half-drawn edge are cancelled and the selection is cleared
  (user). Clicks on the inspector and toolbar don't count as outside.
- Delete/Backspace still deletes the selection; Esc cancels the key
  prompt or an edge drag.
