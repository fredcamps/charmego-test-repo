import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { QueryService, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { applyChanges, buildGraph } from "../lib/graph";
import { useLiveEvents } from "../live/live";
import { GraphView } from "./GraphView";

const PREVIEW_NODES = 200;

/** A read-only look at the first 200 nodes of a graph store, kept current by live changes. */
export function GraphPreview({ database, store }: { database: string; store: string }) {
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const [records, setRecords] = useState<Map<string, Rec>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const list = await rpc(QueryService.method.list, { store: ref, pageSize: PREVIEW_NODES, pageToken: "" });
      if (mine !== seq.current) return;
      setRecords(new Map(list.records.map((r) => [r.id, r])));
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(errorText(err));
    }
  }, [ref]);

  useEffect(() => {
    setRecords(new Map());
    setSelected(null);
    void load();
    return () => {
      seq.current++;
    };
  }, [load]);

  useLiveEvents((batch) => {
    if (batch.some((ev) => ev.type === "ready")) {
      void load();
      return;
    }
    const changes = batch.flatMap((ev) => (ev.type === "change" && ev.change.store === store ? [ev.change] : []));
    if (changes.length === 0) return;
    const r = applyChanges(recordsRef.current, changes, PREVIEW_NODES);
    recordsRef.current = r.records;
    setRecords(r.records);
  });

  const graph = useMemo(() => buildGraph([...records.values()]), [records]);
  const chosen = selected === null ? undefined : records.get(selected);
  const noop = useCallback(() => undefined, []);

  return (
    <section className="graph-preview" aria-label="Graph preview">
      <h2>Graph preview</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <GraphView nodes={graph.nodes} edges={graph.edges} readOnly onSelect={setSelected} onLayoutNotice={noop} />
      <p>
        <Link to={`/db/${encodeURIComponent(database)}/${encodeURIComponent(store)}/graph`}>Open in Graph tab</Link>
      </p>
      {selected !== null && (
        <aside aria-label="Node details">
          <h3>{selected}</h3>
          {chosen ? (
            <>
              <dl>
                {Object.entries(chosen.metadata).map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              <ul>
                {chosen.edges.map((e) => (
                  <li key={`${e.to}`}>
                    {chosen.directed ? "to" : "with"} {e.to} (weight {e.weight})
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="muted">Not loaded in the preview.</p>
          )}
        </aside>
      )}
    </section>
  );
}
