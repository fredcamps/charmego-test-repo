import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { type Change, ChangeKind, QueryService, type Record as Rec, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { applyChanges } from "../lib/graph";
import { FULL_LAYOUT_MAX } from "../lib/graphLayout";
import { fetchRecords } from "../lib/graphSave";
import { useLiveEvents } from "../live/live";
import { GraphInspector } from "./GraphInspector";
import { GraphView } from "./GraphView";
import { useGraphEditor } from "./useGraphEditor";

const FIRST_PAGE = 500;
const MORE_PAGE = 1000;
const MAX_NODES = 10000;
const SEARCH_HITS = 100;

const counterText = (n: number) => (n === 1 ? "1 unsaved change" : `${n} unsaved changes`);
const waitingText = (n: number) =>
  n === 1 ? "1 update from the server is waiting" : `${n} updates from the server are waiting`;

export function GraphTab({ database, store, info }: { database: string; store: string; info: StoreInfo }) {
  const schema = info.schema;
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const [records, setRecords] = useState<Map<string, Rec>>(new Map());
  const [next, setNext] = useState("");
  const [total, setTotal] = useState<number | null>(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<string[]>([]);
  const [flash, setFlash] = useState<string[]>([]);
  const [relayout, setRelayout] = useState(0);
  const [confirmRelayout, setConfirmRelayout] = useState(false);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);
  // Live changes and readies held back while edits are unsaved.
  const [waiting, setWaiting] = useState(0);
  // What is waiting: whether a ready came (events may have been missed) and the changes.
  const held = useRef<{ ready: boolean; changes: Change[] }>({ ready: false, changes: [] });
  const liveRef = useRef(live);
  liveRef.current = live;
  const seq = useRef(0);
  // The latest records, so live changes are applied outside a state updater.
  const recordsRef = useRef(records);
  recordsRef.current = records;

  // Loads the first page; true when it is shown.
  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [list, count] = await Promise.all([
        rpc(QueryService.method.list, { store: ref, pageSize: FIRST_PAGE, pageToken: "" }),
        rpc(QueryService.method.count, { store: ref }),
      ]);
      if (mine !== seq.current) return false;
      setRecords(new Map(list.records.map((r) => [r.id, r])));
      setNext(list.nextPageToken);
      setTotal(Number(count.count));
      setError(null);
      return true;
    } catch (err) {
      if (mine === seq.current) setError(errorText(err));
      return false;
    }
  }, [ref]);

  useEffect(() => {
    setRecords(new Map());
    setNext("");
    setTotal(null);
    setMatches([]);
    setWaiting(0);
    held.current = { ready: false, changes: [] };
    void loadFirst();
    return () => {
      seq.current++;
    };
  }, [loadFirst]);

  const loadMore = async () => {
    const mine = seq.current;
    try {
      const size = Math.min(MORE_PAGE, MAX_NODES - records.size);
      const res = await rpc(QueryService.method.list, { store: ref, pageSize: size, pageToken: next });
      if (mine !== seq.current) return;
      setRecords((m) => {
        const n = new Map(m);
        for (const r of res.records) if (n.size < MAX_NODES || n.has(r.id)) n.set(r.id, r);
        return n;
      });
      setNext(res.nextPageToken);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const search = async () => {
    const text = query.trim();
    if (text === "") {
      setMatches([]);
      return;
    }
    try {
      const res = await rpc(QueryService.method.search, { store: ref, text, k: SEARCH_HITS });
      const hits = res.hits.flatMap((h) => (h.record ? [h.record] : []));
      setRecords((m) => {
        const n = new Map(m);
        for (const r of hits) if (!n.has(r.id) && n.size < MAX_NODES) n.set(r.id, r);
        return n;
      });
      setMatches(hits.map((r) => r.id));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const expand = async (rec: Rec) => {
    const missing = [...new Set(rec.edges.map((e) => e.to))].filter((id) => !records.has(id));
    const got = await Promise.allSettled(missing.map((id) => rpc(QueryService.method.get, { store: ref, id })));
    const found: Rec[] = [];
    for (const g of got) if (g.status === "fulfilled" && g.value.record) found.push(g.value.record);
    setRecords((m) => {
      const n = new Map(m);
      for (const r of found) if (n.size < MAX_NODES) n.set(r.id, r);
      return n;
    });
  };

  const ed = useGraphEditor({ ref, schema, records, setRecords, onError: setError });

  const edRef = useRef(ed);
  edRef.current = ed;
  // The reload a ready runs: the first page again, then the touched records are checked. Nodes
  // that are new to the canvas are placed beside their neighbours; nothing is laid out again.
  const reload = useCallback(
    () => void loadFirst().then((shown) => (shown ? edRef.current.recheck() : undefined)),
    [loadFirst],
  );

  // While refreshLoaded's Gets run: the IDs live changes have written since, which are newer.
  const liveDuring = useRef<Set<string> | null>(null);

  // After held changes with no ready: the loaded records are read again (gone ones dropped), so
  // the canvas keeps its nodes, then held inserts and upserts are applied as live changes would be.
  const refreshLoaded = useCallback(
    async (changes: Change[]) => {
      const mine = seq.current;
      const seen = new Set<string>();
      liveDuring.current = seen;
      let got: Map<string, Rec | null>;
      try {
        got = await fetchRecords(ref, [...recordsRef.current.keys()]);
      } catch (err) {
        if (mine === seq.current) setError(errorText(err));
        return;
      } finally {
        if (liveDuring.current === seen) liveDuring.current = null;
      }
      if (mine !== seq.current) return;
      // A record just read is newer than a held change to it; a live change applied while
      // reading is newer than both.
      const writes = changes.filter(
        (c) =>
          (c.kind === ChangeKind.INSERT || c.kind === ChangeKind.UPSERT) &&
          c.record &&
          !got.has(c.record.id) &&
          !seen.has(c.record.id),
      );
      setRecords((m) => {
        const n = new Map(m);
        for (const [id, r] of got) {
          if (seen.has(id)) continue;
          if (r) n.set(id, r);
          else n.delete(id);
        }
        return applyChanges(n, writes, MAX_NODES).records;
      });
    },
    [ref],
  );

  // While edits are unsaved nothing from the server changes the canvas: changes and readies
  // are held and counted, and a change to a record with a pending change marks it. Once
  // nothing is pending (Save, Discard) the held updates are read in once.
  useLiveEvents((batch) => {
    const changes: Change[] = [];
    let readies = 0;
    for (const ev of batch) {
      if (ev.type === "ready") readies++;
      else if (ev.type === "change" && ev.change.store === store) changes.push(ev.change);
    }
    if (ed.count > 0) {
      ed.markChanges(changes);
      if (readies > 0) held.current.ready = true;
      if (liveRef.current) held.current.changes.push(...changes);
      const n = readies + (liveRef.current ? changes.length : 0);
      if (n > 0) setWaiting((w) => w + n);
      return;
    }
    if (readies > 0) {
      reload();
      return;
    }
    if (changes.length === 0 || !liveRef.current) return;
    const during = liveDuring.current;
    if (during) for (const c of changes) during.add(c.record?.id ?? c.id);
    const r = applyChanges(recordsRef.current, changes, MAX_NODES);
    recordsRef.current = r.records;
    setRecords(r.records);
    const touched = r.touched.filter((id) => !ed.edits.pending.has(id));
    if (touched.length > 0) setFlash(touched);
  });

  // Nothing pending any more (Save, Discard, the last Revert): the held updates are read once.
  // A held ready means events may have been missed, so the ready reload runs instead.
  useEffect(() => {
    if (ed.count > 0 || waiting === 0) return;
    const h = held.current;
    held.current = { ready: false, changes: [] };
    setWaiting(0);
    if (h.ready) reload();
    else void refreshLoaded(h.changes);
  }, [ed.count, waiting, reload, refreshLoaded]);

  // Unsaved changes: leaving the page asks first, and closing the browser tab warns.
  const unsaved = ed.count > 0;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => unsaved && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
  // A press anywhere outside the canvas, inspector, toolbars and key prompt goes back to plain select.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const editBarRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLFormElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const inside = [toolbarRef, editBarRef, promptRef, canvasRef, inspectorRef];
    const onDown = (e: PointerEvent) => {
      if (inside.some((r) => r.current?.contains(e.target as Node))) return;
      edRef.current.cancelInteraction();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);
  const graph = ed.graph;
  const inspected = ed.inspected;
  const highlight = useMemo(() => ({ nodes: matches, edges: [] as string[] }), [matches]);
  const canMore = next !== "" && records.size < MAX_NODES;
  const nodeCount = graph.nodes.length;
  const runRelayout = () => {
    setConfirmRelayout(false);
    setRelayout((n) => n + 1);
  };
  // Above the cap a force layout can take a while, so it is confirmed first.
  const askRelayout = () => (nodeCount > FULL_LAYOUT_MAX ? setConfirmRelayout(true) : runRelayout());

  return (
    <div className="graph">
      {blocker.state === "blocked" && (
        <div className="confirm" role="alert">
          <span>You have unsaved graph changes. Leave and lose them?</span>
          <button type="button" onClick={() => blocker.proceed()}>
            Leave
          </button>
          <button type="button" onClick={() => blocker.reset()}>
            Stay
          </button>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar" ref={toolbarRef}>
        <span>{total === null ? "Loading" : `${records.size} of ${total} nodes`}</span>
        <button onClick={() => void loadMore()} disabled={!canMore}>
          Load more
        </button>
        <label>
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Live
        </label>
        <span className="spacer" />
        <label>
          Search text <input value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button onClick={() => void search()}>Search</button>
      </div>
      <div className="toolbar graph-edit-bar" ref={editBarRef}>
        <button onClick={askRelayout} disabled={nodeCount === 0}>
          Re-layout
        </button>
        <span className="spacer" />
        {waiting > 0 && <span className="muted">{waitingText(waiting)}</span>}
        {ed.count > 0 && <span className="pending-count">{counterText(ed.count)}</span>}
        <button onClick={() => void ed.save()} disabled={ed.count === 0 || ed.problems.length > 0 || ed.saving}>
          Save
        </button>
        <button onClick={() => ed.setConfirmDiscard(true)} disabled={ed.count === 0 || ed.saving}>
          Discard
        </button>
      </div>
      {ed.problems.length > 0 && (
        <ul className="error graph-problems">
          {ed.problems.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      {ed.edits.serverMarks.size > 0 && (
        <ul className="error graph-problems">
          {[...ed.edits.serverMarks].map(([id, mark]) => (
            <li key={id}>
              {id}: {mark}
            </li>
          ))}
        </ul>
      )}
      {ed.saving && <p className="muted">Saving… Editing is paused until the save finishes.</p>}
      {ed.saveError !== null && (
        <p className="error" role="alert">
          {ed.saveError}
        </p>
      )}
      {ed.confirmDiscard && (
        <div className="confirm">
          <span>Discard {counterText(ed.count)}?</span>
          <button type="button" onClick={ed.discard}>
            Confirm discard
          </button>
          <button type="button" onClick={() => ed.setConfirmDiscard(false)}>
            Back
          </button>
        </div>
      )}
      {confirmRelayout && (
        <div className="confirm">
          <span>Re-layout {nodeCount} nodes? This may take a while.</span>
          <button type="button" onClick={runRelayout}>
            Confirm re-layout
          </button>
          <button type="button" onClick={() => setConfirmRelayout(false)}>
            Back
          </button>
        </div>
      )}
      {ed.prompt !== null && (
        <form className="inline-form" onSubmit={ed.submitNewNode} ref={promptRef}>
          <label>
            New node key <input autoFocus value={ed.newKey} onChange={(e) => ed.setNewKey(e.target.value)} />
          </label>
          <button type="submit">Add</button>
          <button type="button" onClick={() => ed.setPrompt(null)}>
            Cancel
          </button>
        </form>
      )}
      {ed.picking !== null && <p className="muted">Pick the new target node. Esc cancels.</p>}
      {ed.editError !== null && (
        <p className="error" role="alert">
          {ed.editError}
        </p>
      )}
      {matches.length > 0 && <p className="muted">{matches.length} matches highlighted</p>}
      {layoutNotice !== null && (
        <p className="muted" role="status">
          {layoutNotice}
        </p>
      )}
      <div ref={canvasRef}>
        <GraphView
          nodes={graph.nodes}
          edges={graph.edges}
          status={graph.status}
          highlight={highlight}
          flash={flash}
          relayout={relayout}
          onLayoutNotice={setLayoutNotice}
          onSelect={ed.tapNode}
          onTapBackground={ed.tapBackground}
          onTapEdge={ed.tapEdge}
          onConnect={ed.connect}
          cancel={ed.cancelDrag}
          onDeleteKey={ed.saving ? undefined : ed.deleteSelection}
          pending={ed.positions}
        />
      </div>
      {ed.selection !== null && (
        <aside aria-label="Inspector" ref={inspectorRef}>
          <GraphInspector
            selection={ed.selection}
            edits={ed.edits}
            loaded={records}
            schema={schema}
            onChange={ed.edit}
            onUpdate={ed.update}
            disabled={ed.saving}
            onRevert={ed.revert}
            onDelete={ed.deleteSelection}
            onPickTarget={ed.setPicking}
            picking={ed.picking}
            withTarget={ed.withTarget}
          />
          {inspected && <button onClick={() => void expand(inspected)}>Expand</button>}
        </aside>
      )}
    </div>
  );
}
