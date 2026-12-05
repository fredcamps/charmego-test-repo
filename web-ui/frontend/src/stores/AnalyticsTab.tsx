import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { errorText, rpc } from "../api/rpc";
import { Direction, QueryService, type Record as Rec, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { buildGraph } from "../lib/graph";
import { useLiveEvents } from "../live/live";
import { GraphView } from "./GraphView";

const MAX_DRAWN = 500;

/** Empty means "server default" (0); otherwise a number within the bounds. */
function optional(text: string, label: string, opts: { int?: boolean; min?: number; max?: number } = {}): number {
  const t = text.trim();
  if (t === "") return 0;
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error(`${label} must be a number`);
  if (opts.int && !Number.isInteger(n)) throw new Error(`${label} must be a whole number`);
  if (opts.min !== undefined && n < opts.min) throw new Error(`${label} must be at least ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new Error(`${label} must be at most ${opts.max}`);
  return n;
}

function required(text: string, label: string): string {
  if (text.trim() === "") throw new Error(`${label} is required`);
  return text.trim();
}

/** Runs one analytic. It reports its result, an error, and whether changes arrived since the result. */
function Panel<T>({
  title,
  changes,
  compute,
  form,
  render,
}: {
  title: string;
  changes: number;
  compute: () => Promise<T>;
  form: ReactNode;
  render: (result: T) => ReactNode;
}) {
  const [result, setResult] = useState<{ value: T; at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const computeRef = useRef(compute);
  computeRef.current = compute;

  const run = async () => {
    const mine = ++seq.current;
    const at = changes;
    setBusy(true);
    try {
      const value = await computeRef.current();
      if (mine !== seq.current) return;
      setResult({ value, at });
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setResult(null);
      setError(err instanceof Error && err.name === "Error" ? err.message : errorText(err));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  };

  const stale = result !== null && changes > result.at;
  return (
    <section aria-label={title} className="analytic">
      <h2>{title}</h2>
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        {form}
        <button type="submit" disabled={busy}>
          Run
        </button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {result && stale && (
        <p className="muted">
          Results may be stale: the store changed since this was computed.{" "}
          <button type="button" onClick={() => void run()}>
            Re-run
          </button>
        </p>
      )}
      {result && render(result.value)}
    </section>
  );
}

function ScoreTable({ rows, valueLabel }: { rows: { id: string; value: number }[]; valueLabel: string }) {
  return (
    <table>
      <thead>
        <tr>
          <th>ID</th>
          <th>{valueLabel}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>{r.id}</td>
            <td>{r.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Fetches the records for the IDs (missing ones are skipped) and draws them. */
function useRecords(ref: { database: string; store: string }) {
  return useCallback(
    async (ids: string[]): Promise<Rec[]> => {
      const got = await Promise.allSettled(ids.map((id) => rpc(QueryService.method.get, { store: ref, id })));
      const out: Rec[] = [];
      for (const g of got) if (g.status === "fulfilled" && g.value.record) out.push(g.value.record);
      return out;
    },
    [ref],
  );
}

function Drawing({ records, highlightNodes }: { records: Rec[]; highlightNodes: string[] }) {
  const graph = useMemo(() => buildGraph(records), [records]);
  const highlight = useMemo(() => {
    const pos = new Map(highlightNodes.map((id, i) => [id, i]));
    const edges = graph.edges
      .filter((e) => {
        const a = pos.get(e.source);
        const b = pos.get(e.target);
        if (a === undefined || b === undefined) return false;
        return e.directed ? b === a + 1 : Math.abs(a - b) === 1;
      })
      .map((e) => e.id);
    return { nodes: highlightNodes, edges };
  }, [graph, highlightNodes]);
  return <GraphView nodes={graph.nodes} edges={graph.edges} highlight={highlight} onSelect={() => {}} />;
}

export function AnalyticsTab({ database, store, info }: { database: string; store: string; info: StoreInfo }) {
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const getRecords = useRecords(ref);
  const [changes, setChanges] = useState(0);
  useLiveEvents((batch) => {
    const n = batch.filter((ev) => ev.type === "change" && ev.change.store === store).length;
    if (n > 0) setChanges((c) => c + n);
  });

  const fields = useMemo(() => Object.keys(info.schema?.fields ?? {}).sort(), [info.schema]);

  // Shortest path
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [delta, setDelta] = useState("");
  const [workers, setWorkers] = useState("");
  // Breadth first
  const [bfsSource, setBfsSource] = useState("");
  const [maxDepth, setMaxDepth] = useState("");
  // PageRank
  const [damping, setDamping] = useState("");
  const [iterations, setIterations] = useState("");
  const [tolerance, setTolerance] = useState("");
  const [top, setTop] = useState("");
  // Top by degree
  const [degreeK, setDegreeK] = useState("10");
  const [direction, setDirection] = useState<Direction>(Direction.OUT);
  // Components
  const [component, setComponent] = useState<{ ids: string[]; records: Rec[] } | null>(null);
  // Count by
  const [field, setField] = useState(fields[0] ?? "");

  return (
    <div className="analytics">
      <Panel
        title="Shortest path"
        changes={changes}
        form={
          <>
            <label>
              Source <input value={source} onChange={(e) => setSource(e.target.value)} />
            </label>
            <label>
              Target <input value={target} onChange={(e) => setTarget(e.target.value)} />
            </label>
            <label>
              Delta (optional) <input value={delta} onChange={(e) => setDelta(e.target.value)} />
            </label>
            <label>
              Workers (optional) <input value={workers} onChange={(e) => setWorkers(e.target.value)} />
            </label>
          </>
        }
        compute={async () => {
          const req = {
            store: ref,
            source: required(source, "Source"),
            target: required(target, "Target"),
            delta: optional(delta, "Delta", { min: 0 }),
            workers: optional(workers, "Workers", { int: true, min: 0, max: 1024 }),
          };
          const res = await rpc(QueryService.method.shortestPath, req);
          return { nodes: res.nodes, cost: res.cost, records: await getRecords(res.nodes) };
        }}
        render={(r) => (
          <>
            <p>{r.nodes.join(" → ")}</p>
            <p>Cost: {r.cost}</p>
            <Drawing records={r.records} highlightNodes={r.nodes} />
          </>
        )}
      />
      <Panel
        title="Breadth first"
        changes={changes}
        form={
          <>
            <label>
              Source <input value={bfsSource} onChange={(e) => setBfsSource(e.target.value)} />
            </label>
            <label>
              Max depth (optional) <input value={maxDepth} onChange={(e) => setMaxDepth(e.target.value)} />
            </label>
          </>
        }
        compute={async () => {
          const res = await rpc(QueryService.method.breadthFirst, {
            store: ref,
            source: required(bfsSource, "Source"),
            maxDepth: optional(maxDepth, "Max depth", { int: true, min: 0 }),
          });
          return Object.entries(res.depths).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
        }}
        render={(rows) => (
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Depth</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([id, depth]) => (
                <tr key={id}>
                  <td>{id}</td>
                  <td>{depth}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      />
      <Panel
        title="PageRank"
        changes={changes}
        form={
          <>
            <label>
              Damping (optional) <input value={damping} onChange={(e) => setDamping(e.target.value)} />
            </label>
            <label>
              Max iterations (optional) <input value={iterations} onChange={(e) => setIterations(e.target.value)} />
            </label>
            <label>
              Tolerance (optional) <input value={tolerance} onChange={(e) => setTolerance(e.target.value)} />
            </label>
            <label>
              Top (optional) <input value={top} onChange={(e) => setTop(e.target.value)} />
            </label>
          </>
        }
        compute={() =>
          rpc(QueryService.method.pageRank, {
            store: ref,
            damping: optional(damping, "Damping", { min: 0, max: 1 }),
            maxIterations: optional(iterations, "Max iterations", { int: true, min: 0, max: 10000 }),
            tolerance: optional(tolerance, "Tolerance", { min: 0 }),
            top: optional(top, "Top", { int: true, min: 0 }),
          })
        }
        render={(r) => (
          <>
            <p>
              Iterations: {r.iterations}, converged: {r.converged ? "yes" : "no"}
            </p>
            <ScoreTable rows={r.scores} valueLabel="Score" />
          </>
        )}
      />
      <Panel
        title="Top by degree"
        changes={changes}
        form={
          <>
            <label>
              K <input value={degreeK} onChange={(e) => setDegreeK(e.target.value)} />
            </label>
            <label>
              Direction{" "}
              <select value={direction} onChange={(e) => setDirection(Number(e.target.value) as Direction)}>
                <option value={Direction.OUT}>Out</option>
                <option value={Direction.IN}>In</option>
              </select>
            </label>
          </>
        }
        compute={async () => {
          const k = optional(degreeK, "K", { int: true, min: 1, max: 10000 });
          if (k === 0) throw new Error("K is required");
          return (await rpc(QueryService.method.topByDegree, { store: ref, k, direction })).scores;
        }}
        render={(rows) => <ScoreTable rows={rows} valueLabel="Degree" />}
      />
      <Panel
        title="Connected components"
        changes={changes}
        form={null}
        compute={async () => {
          setComponent(null);
          return (await rpc(QueryService.method.connectedComponents, { store: ref })).components.map((c) => c.ids);
        }}
        render={(components) => (
          <>
            <ul>
              {components.map((ids, i) => (
                <li key={i}>
                  <button
                    type="button"
                    onClick={() => {
                      const shown = ids.slice(0, MAX_DRAWN);
                      void getRecords(shown).then((records) => setComponent({ ids, records }));
                    }}
                  >
                    Component {i + 1}: {ids.length} {ids.length === 1 ? "node" : "nodes"}
                  </button>
                </li>
              ))}
            </ul>
            {component && (
              <>
                {component.ids.length > MAX_DRAWN && <p className="muted">Showing the first {MAX_DRAWN} of {component.ids.length} nodes</p>}
                <Drawing records={component.records} highlightNodes={[]} />
              </>
            )}
          </>
        )}
      />
      <Panel
        title="Count by"
        changes={changes}
        form={
          <>
            {fields.length > 0 && (
              <label>
                Schema field{" "}
                <select value={fields.includes(field) ? field : ""} onChange={(e) => e.target.value && setField(e.target.value)}>
                  <option value="">Other</option>
                  {fields.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Field <input value={field} onChange={(e) => setField(e.target.value)} />
            </label>
          </>
        }
        compute={async () => {
          const res = await rpc(QueryService.method.countBy, { store: ref, field: required(field, "Field") });
          return Object.entries(res.counts).sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : 1) : a[1] > b[1] ? -1 : 1));
        }}
        render={(rows) => (
          <table>
            <thead>
              <tr>
                <th>Value</th>
                <th>Count</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([value, count]) => (
                <tr key={value}>
                  <td>{value}</td>
                  <td>{String(count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      />
    </div>
  );
}
