# Graph canvas editor, read-only graph preview, layout fix and Go theme — design

Status: draft 2026-12-06 (builder-checked).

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
- **Store tabs.** The store page's tabs are, in order: Overview, Search,
  Graph (graph engines only), Records, and Analytics (graph-olap only).
  Search results carry visible Edit and Delete buttons.
- **Go theme.** The whole UI, not only the graph, uses the Go brand
  palette.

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
  below names one.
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

### Pending changes model (`src/lib/graphEdit.ts`, pure, unit-tested)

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

### Graph tab editing UI (`GraphTab`, `GraphView`, new `GraphInspector`)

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

### Read-only preview on the store's main page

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

### Store page tabs and Search actions (`StorePage`, `SearchTab`)

- **Tabs** (controller's call for the order and the name "Overview"),
  shown as a tab bar on `/db/<db>/<store>/<tab>`:

  | Tab | Path | Content |
  |---|---|---|
  | Overview | `/db/<db>/<store>` (no tab; `details` stays an alias) | read-only graph preview (graph engines) above today's Details content, including "Edit schema" |
  | Search | `search` | today's Search, plus row actions |
  | Graph | `graph` | the canvas editor; graph engines only |
  | Records | `records` | today's record list with its node panel |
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

### Layout fix (`GraphView`)

- **Cause.** Today only newly added nodes are laid out (`cose` on the
  new subset), so live, expanded or searched nodes land near the centre
  on top of existing ones.
- **Fix:**
  - After any change in the set of nodes, run the layout over all nodes
    with `randomize: false`.
    - Nodes the user dragged (tracked by ID) and nodes already placed
      stay locked during the run, so only new nodes move.
    - The run uses enough `nodeOverlap` and `idealEdgeLength` that new
      nodes settle clear of existing ones.
  - The first load fits the view.
  - "Re-layout" unlocks everything, runs a full layout, and fits.
- **Acceptance.** After layout, no two node bounding boxes overlap. A
  test asserts this on Cytoscape's headless instance, for a first load
  and for nodes added later.
- **Placement.** Isolated nodes (no edges) are placed in a grid beside
  the connected part rather than stacked.

### Go theme (`src/styles.css`, Cytoscape style)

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
- **Layout tuning:** exact `cose` parameters, and the grid used for
  isolated nodes.
- **Test fakes:** how tests fake Cytoscape interactions. Prefer driving
  the component through its buttons and the inspector, plus
  `cy.emit` on the headless instance.
