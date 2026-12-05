import { useMemo, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import { ChangeKind, QueryService, type Record as Rec, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { isVectorEngine } from "../lib/record";
import { parseVector } from "../lib/vector";
import { useLiveEvents } from "../live/live";

const DEFAULT_K = 10;
const MAX_K = 10000;

type Row = { id: string; record: Rec | null; distance: number };

function summary(r: Rec): string {
  return Object.entries(r.metadata)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
}

export function SearchTab({ database, store, info }: { database: string; store: string; info: StoreInfo }) {
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const vector = isVectorEngine(info.engine);
  const [text, setText] = useState("");
  const [vec, setVec] = useState("");
  const [k, setK] = useState(String(DEFAULT_K));
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const run = async () => {
    const kk = Number(k);
    if (!Number.isInteger(kk) || kk < 1 || kk > MAX_K) {
      setError(`k must be a whole number from 1 to ${MAX_K}`);
      return;
    }
    let request: { store: typeof ref; k: number; text?: string; vector?: number[] };
    if (vector) {
      const parsed = parseVector(vec, info.vectorDimension);
      if (parsed.error !== undefined || !parsed.vector) {
        setError(parsed.error ?? "invalid vector");
        return;
      }
      request = { store: ref, k: kk, vector: parsed.vector };
    } else {
      if (text.trim() === "") {
        setError("enter search text");
        return;
      }
      request = { store: ref, k: kk, text: text.trim() };
    }
    const mine = ++seq.current;
    try {
      const res = await rpc(QueryService.method.search, request);
      if (mine !== seq.current) return;
      setRows(res.hits.flatMap((h) => (h.record ? [{ id: h.record.id, record: h.record, distance: h.distance }] : [])));
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(errorText(err));
    }
  };

  useLiveEvents((batch) => {
    for (const ev of batch) {
      if (ev.type !== "change" || ev.change.store !== store) continue;
      const c = ev.change;
      if (c.kind === ChangeKind.DELETE) {
        setRows((rs) => (rs?.some((r) => r.id === c.id) ? rs.map((r) => (r.id === c.id ? { ...r, record: null } : r)) : rs));
      } else if (c.record) {
        const rec = c.record;
        setRows((rs) => (rs?.some((r) => r.id === rec.id) ? rs.map((r) => (r.id === rec.id ? { ...r, record: rec } : r)) : rs));
      }
    }
  });

  return (
    <div className="search">
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        {vector ? (
          <label>
            Vector <textarea value={vec} onChange={(e) => setVec(e.target.value)} placeholder={`${info.vectorDimension} numbers, e.g. 0.1, 0.2`} />
          </label>
        ) : (
          <label>
            Text <input value={text} onChange={(e) => setText(e.target.value)} />
          </label>
        )}
        <label>
          k <input type="number" min={1} max={MAX_K} value={k} onChange={(e) => setK(e.target.value)} />
        </label>
        <button type="submit">Search</button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {rows && (
        <table>
          <thead>
            <tr>
              <th>ID</th>
              {vector && <th>Distance</th>}
              <th>Metadata</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.id}</td>
                {vector && <td>{r.distance}</td>}
                <td>{r.record ? summary(r.record) : <span className="muted">deleted</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows && rows.length === 0 && <p className="muted">No hits</p>}
    </div>
  );
}
