import { create } from "@bufbuild/protobuf";
import { useMemo, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import { ChangeKind, DataService, QueryService, RecordSchema, type Record as Rec, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { buildRecord, draftOf, draftWithSchema, isVectorEngine, schemaProblems, withoutUnsetChoices, type RecordDraft } from "../lib/record";
import { parseVector } from "../lib/vector";
import { useLiveEvents } from "../live/live";
import { RecordPanel, type PanelOpen } from "./RecordPanel";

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

  // Edit panel: rows save and delete immediately; the results are not re-run.
  const [open, setOpen] = useState<PanelOpen>(null);
  const [draft, setDraft] = useState<RecordDraft | null>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [rowConfirm, setRowConfirm] = useState<string | null>(null);
  const label = vector ? "New record" : "New node";

  const edit = (r: Row) => {
    if (!r.record) return;
    setOpen({ id: r.id, deleted: false });
    setDraft(draftWithSchema(draftOf(r.record), info.schema));
    setFormErrors([]);
    setStatus(null);
    setConfirming(false);
  };

  const closePanel = () => {
    setOpen(null);
    setDraft(null);
    setConfirming(false);
  };

  const save = async (kind: "update" | "upsert") => {
    if (!draft) return;
    const toSend = withoutUnsetChoices(draft, info.schema);
    const built = buildRecord(toSend, info.engine, info.vectorDimension);
    const problems = schemaProblems(toSend, info.schema);
    setFormErrors([...built.errors, ...problems]);
    if (!built.record || problems.length > 0) return;
    try {
      await rpc(DataService.method[kind], { store: ref, record: built.record });
      const saved = create(RecordSchema, built.record);
      setRows((rs) => rs?.map((r) => (r.id === saved.id ? { ...r, record: saved } : r)) ?? rs);
      setOpen({ id: saved.id, deleted: false });
      setStatus(`${kind[0].toUpperCase()}${kind.slice(1)} done`);
    } catch (err) {
      setFormErrors([errorText(err)]);
    }
  };

  const remove = async (id: string, fromPanel: boolean) => {
    try {
      await rpc(DataService.method.delete, { store: ref, id });
      setRows((rs) => rs?.map((r) => (r.id === id ? { ...r, record: null } : r)) ?? rs);
      setRowConfirm(null);
      setConfirming(false);
      if (open?.id === id) setOpen({ id, deleted: true });
    } catch (err) {
      if (fromPanel) setFormErrors([errorText(err)]);
      else setError(errorText(err));
    }
  };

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
    <div className={open ? "search with-panel" : "search"}>
      <div>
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
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.id}</td>
                {vector && <td>{r.distance}</td>}
                <td>{r.record ? summary(r.record) : <span className="muted">deleted</span>}</td>
                <td>
                  <button onClick={() => edit(r)} disabled={!r.record}>
                    Edit
                  </button>{" "}
                  {rowConfirm === r.id ? (
                    <>
                      <button onClick={() => void remove(r.id, false)}>Confirm delete</button>{" "}
                      <button onClick={() => setRowConfirm(null)}>Back</button>
                    </>
                  ) : (
                    <button onClick={() => setRowConfirm(r.id)} disabled={!r.record}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {rows && rows.length === 0 && <p className="muted">No hits</p>}
      </div>
      {open && draft && (
        <RecordPanel
          open={open}
          label={label}
          draft={draft}
          setDraft={(f) => setDraft((d) => (d ? f(d) : d))}
          vector={vector}
          schema={info.schema}
          errors={formErrors}
          status={status}
          confirming={confirming}
          setConfirming={setConfirming}
          onSave={() => void save("update")}
          onUpsert={() => void save("upsert")}
          onDelete={() => void remove(open.id, true)}
          onClose={closePanel}
        />
      )}
    </div>
  );
}
