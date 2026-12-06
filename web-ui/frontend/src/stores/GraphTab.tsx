import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import { type Change, QueryService, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { applyChanges, buildGraph } from "../lib/graph";
import { FULL_LAYOUT_MAX } from "../lib/graphLayout";
import { useLiveEvents } from "../live/live";
import { GraphView } from "./GraphView";

const FIRST_PAGE = 500;
const MORE_PAGE = 1000;
const MAX_NODES = 10000;
const SEARCH_HITS = 100;

export function GraphTab({ database, store }: { database: string; store: string }) {
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const [records, setRecords] = useState<Map<string, Rec>>(new Map());
  const [next, setNext] = useState("");
  const [total, setTotal] = useState<number | null>(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [flash, setFlash] = useState<string[]>([]);
  const [relayout, setRelayout] = useState(0);
  const [confirmRelayout, setConfirmRelayout] = useState(false);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const seq = useRef(0);
  // The latest records, so live changes are applied outside a state updater.
  const recordsRef = useRef(records);
  recordsRef.current = records;

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const [list, count] = await Promise.all([
        rpc(QueryService.method.list, { store: ref, pageSize: FIRST_PAGE, pageToken: "" }),
        rpc(QueryService.method.count, { store: ref }),
      ]);
      if (mine !== seq.current) return;
      setRecords(new Map(list.records.map((r) => [r.id, r])));
      setNext(list.nextPageToken);
      setTotal(Number(count.count));
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(errorText(err));
    }
  }, [ref]);

  useEffect(() => {
    setRecords(new Map());
    setNext("");
    setTotal(null);
    setSelected(null);
    setMatches([]);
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

  useLiveEvents((batch) => {
    const changes: Change[] = [];
    let ready = false;
    for (const ev of batch) {
      if (ev.type === "ready") ready = true;
      else if (ev.type === "change" && ev.change.store === store) changes.push(ev.change);
    }
    if (ready) void loadFirst();
    else if (changes.length > 0 && liveRef.current) {
      const r = applyChanges(recordsRef.current, changes, MAX_NODES);
      recordsRef.current = r.records;
      setRecords(r.records);
      if (r.touched.length > 0) setFlash(r.touched);
    }
  });

  const graph = useMemo(() => buildGraph([...records.values()]), [records]);
  const highlight = useMemo(() => ({ nodes: matches, edges: [] as string[] }), [matches]);
  const sel = selected === null ? undefined : records.get(selected);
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
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar">
        <span>{total === null ? "Loading" : `${records.size} of ${total} nodes`}</span>
        <button onClick={() => void loadMore()} disabled={!canMore}>
          Load more
        </button>
        <label>
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Live
        </label>
        <button onClick={askRelayout} disabled={nodeCount === 0}>
          Re-layout
        </button>
        <span className="spacer" />
        <label>
          Search text <input value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button onClick={() => void search()}>Search</button>
      </div>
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
      {matches.length > 0 && <p className="muted">{matches.length} matches highlighted</p>}
      {layoutNotice !== null && (
        <p className="muted" role="status">
          {layoutNotice}
        </p>
      )}
      <GraphView
        nodes={graph.nodes}
        edges={graph.edges}
        highlight={highlight}
        flash={flash}
        relayout={relayout}
        onLayoutNotice={setLayoutNotice}
        onSelect={setSelected}
      />
      {selected !== null && (
        <aside aria-label="Selected node">
          <h2>Node {selected}</h2>
          {sel ? (
            <>
              <p>{sel.directed ? "Directed" : "Undirected"}</p>
              <ul>
                {Object.entries(sel.metadata).map(([k, v]) => (
                  <li key={k}>
                    {k}: {v}
                  </li>
                ))}
              </ul>
              <p>Edges: {sel.edges.map((e) => `${e.to} (${e.weight})`).join(", ") || "none"}</p>
              <button onClick={() => void expand(sel)}>Expand</button>
            </>
          ) : (
            <p className="muted">Not loaded</p>
          )}
        </aside>
      )}
    </div>
  );
}
