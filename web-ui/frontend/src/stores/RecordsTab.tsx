import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import {
  ChangeKind,
  type Change,
  DataService,
  QueryService,
  type Record as Rec,
  type StoreInfo,
} from "../gen/charmego/v1/charmego_pb";
import { applyToPage, type Page } from "../lib/liveList";
import { buildRecord, compareIds, isVectorEngine, type RecordDraft } from "../lib/record";
import { useLiveEvents } from "../live/live";

const PAGE_SIZE = 50;

const emptyDraft: RecordDraft = { id: "", vector: "", metadata: [], directed: false, edges: [] };

function draftOf(r: Rec): RecordDraft {
  return {
    id: r.id,
    vector: r.vector.join(", "),
    metadata: Object.entries(r.metadata).map(([key, value]) => ({ key, value })),
    directed: r.directed,
    edges: r.edges.map((e) => ({ to: e.to, weight: String(e.weight) })),
  };
}

function summary(r: Rec): string {
  const e = Object.entries(r.metadata);
  const text = e.slice(0, 3).map(([k, v]) => `${k}=${v}`);
  return text.join(", ") + (e.length > 3 ? ` (+${e.length - 3})` : "");
}

type Open = { id: string; deleted: boolean };

export function RecordsTab({ database, store, info }: { database: string; store: string; info: StoreInfo }) {
  const ref = useMemo(() => ({ database, store }), [database, store]);
  const vector = isVectorEngine(info.engine);
  const cmp = useMemo(() => compareIds(info.engine), [info.engine]);

  const [tokens, setTokens] = useState<string[]>([""]); // tokens[i] fetches page i
  const [page, setPage] = useState<Page>({ records: [], isLast: true });
  const [next, setNext] = useState("");
  const [live, setLive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const tokenRef = useRef("");
  const seq = useRef(0);

  const load = useCallback(
    async (token: string) => {
      const mine = ++seq.current;
      tokenRef.current = token;
      try {
        const res = await rpc(QueryService.method.list, { store: ref, pageSize: PAGE_SIZE, pageToken: token });
        if (mine !== seq.current) return;
        setPage({ records: res.records, isLast: res.nextPageToken === "" });
        setNext(res.nextPageToken);
        setError(null);
      } catch (err) {
        if (mine === seq.current) setError(errorText(err));
      }
    },
    [ref],
  );

  useEffect(() => {
    setTokens([""]);
    void load("");
  }, [load]);

  // Open record
  const [open, setOpen] = useState<Open | null>(null);
  const [draft, setDraft] = useState<RecordDraft>(emptyDraft);
  const [getId, setGetId] = useState("");
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  const openRecord = useCallback(
    async (id: string) => {
      setStatus(null);
      setConfirming(false);
      try {
        const res = await rpc(QueryService.method.get, { store: ref, id });
        if (!res.record) throw new Error("record not found");
        setOpen({ id, deleted: false });
        setDraft(draftOf(res.record));
        setFormErrors([]);
        setError(null);
      } catch (err) {
        setError(errorText(err));
      }
    },
    [ref],
  );

  useLiveEvents((batch) => {
    const changes: Change[] = [];
    for (const ev of batch) {
      if (ev.type === "ready") {
        void load(tokenRef.current);
        if (openRef.current && !openRef.current.deleted) void openRecord(openRef.current.id);
      } else if (ev.type === "change" && ev.change.store === store) {
        changes.push(ev.change);
        const o = openRef.current;
        const cid = ev.change.record?.id ?? ev.change.id;
        if (o && cid === o.id) {
          if (ev.change.kind === ChangeKind.DELETE) setOpen({ id: o.id, deleted: true });
          else if (ev.change.record) {
            setOpen({ id: o.id, deleted: false });
            setDraft(draftOf(ev.change.record));
          }
        }
      }
    }
    if (changes.length > 0 && liveRef.current) setPage((p) => applyToPage(p, changes, cmp));
  });

  const goNext = () => {
    setTokens((t) => [...t, next]);
    void load(next);
  };
  const goPrevious = () => {
    const t = tokens.slice(0, -1);
    setTokens(t);
    void load(t[t.length - 1]);
  };

  const save = async (kind: "insert" | "upsert" | "update") => {
    const built = buildRecord(draft, info.engine, info.vectorDimension);
    setFormErrors(built.errors);
    if (!built.record) return;
    try {
      await rpc(DataService.method[kind], { store: ref, record: built.record });
      setStatus(`${kind[0].toUpperCase()}${kind.slice(1)} done`);
      await openRecord(built.record.id as string);
      void load(tokenRef.current);
    } catch (err) {
      setFormErrors([errorText(err)]);
    }
  };

  const remove = async () => {
    if (!open) return;
    try {
      await rpc(DataService.method.delete, { store: ref, id: open.id });
      setConfirming(false);
      setOpen({ id: open.id, deleted: true });
      void load(tokenRef.current);
    } catch (err) {
      setFormErrors([errorText(err)]);
    }
  };

  const setMeta = (i: number, p: Partial<{ key: string; value: string }>) =>
    setDraft((d) => ({ ...d, metadata: d.metadata.map((m, j) => (j === i ? { ...m, ...p } : m)) }));
  const setEdge = (i: number, p: Partial<{ to: string; weight: string }>) =>
    setDraft((d) => ({ ...d, edges: d.edges.map((e, j) => (j === i ? { ...e, ...p } : e)) }));

  return (
    <div className="records">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar">
        <label>
          <input type="checkbox" checked={live} onChange={(e) => {
              setLive(e.target.checked);
              if (e.target.checked) void load(tokenRef.current);
            }} /> Live
        </label>
        <button onClick={goPrevious} disabled={tokens.length <= 1}>
          Previous
        </button>
        <button onClick={goNext} disabled={page.isLast}>
          Next
        </button>
        <span className="spacer" />
        <label>
          Record ID to get <input value={getId} onChange={(e) => setGetId(e.target.value)} />
        </label>
        <button onClick={() => void openRecord(getId.trim())} disabled={getId.trim() === ""}>
          Get
        </button>
      </div>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Metadata</th>
            <th>Directed</th>
            <th>{vector ? "Dimension" : "Edges"}</th>
          </tr>
        </thead>
        <tbody>
          {page.records.map((r) => (
            <tr key={r.id}>
              <td>
                <button className="link" onClick={() => void openRecord(r.id)}>
                  {r.id}
                </button>
              </td>
              <td>{summary(r)}</td>
              <td>{r.directed ? "yes" : "no"}</td>
              <td>{vector ? r.vector.length : r.edges.length}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {page.records.length === 0 && <p className="muted">No records on this page</p>}

      <section aria-label={open ? "Open record" : "New record"}>
        <h2>{open ? `Record ${open.id}` : "New record"}</h2>
        {open?.deleted && <p className="error">deleted</p>}
        <label>
          ID <input value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} />
        </label>
        {vector ? (
          <label>
            Vector <input value={draft.vector} onChange={(e) => setDraft({ ...draft, vector: e.target.value })} />
          </label>
        ) : (
          <label>
            <input
              type="checkbox"
              checked={draft.directed}
              onChange={(e) => setDraft({ ...draft, directed: e.target.checked })}
            />{" "}
            Directed
          </label>
        )}
        <h3>Metadata</h3>
        {draft.metadata.map((m, i) => (
          <div key={i}>
            <input aria-label={`Metadata key ${i + 1}`} value={m.key} onChange={(e) => setMeta(i, { key: e.target.value })} />
            <input
              aria-label={`Metadata value ${i + 1}`}
              value={m.value}
              onChange={(e) => setMeta(i, { value: e.target.value })}
            />
            <button onClick={() => setDraft((d) => ({ ...d, metadata: d.metadata.filter((_, j) => j !== i) }))}>
              Remove
            </button>
          </div>
        ))}
        <button onClick={() => setDraft((d) => ({ ...d, metadata: [...d.metadata, { key: "", value: "" }] }))}>
          Add metadata
        </button>
        {!vector && (
          <>
            <h3>Edges</h3>
            {draft.edges.map((e, i) => (
              <div key={i}>
                <input aria-label={`Edge target ${i + 1}`} value={e.to} onChange={(ev) => setEdge(i, { to: ev.target.value })} />
                <input
                  aria-label={`Edge weight ${i + 1}`}
                  value={e.weight}
                  onChange={(ev) => setEdge(i, { weight: ev.target.value })}
                />
                <button onClick={() => setDraft((d) => ({ ...d, edges: d.edges.filter((_, j) => j !== i) }))}>Remove</button>
              </div>
            ))}
            <button onClick={() => setDraft((d) => ({ ...d, edges: [...d.edges, { to: "", weight: "1" }] }))}>Add edge</button>
          </>
        )}
        {formErrors.length > 0 && (
          <ul className="error" role="alert">
            {formErrors.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        {status && <p className="muted">{status}</p>}
        <div className="toolbar">
          <button onClick={() => void save("insert")}>Insert</button>
          <button onClick={() => void save("upsert")}>Upsert</button>
          <button onClick={() => void save("update")}>Update</button>
          {open && !open.deleted && !confirming && <button onClick={() => setConfirming(true)}>Delete</button>}
          {confirming && (
            <>
              <button onClick={() => void remove()}>Confirm delete</button>
              <button onClick={() => setConfirming(false)}>Cancel</button>
            </>
          )}
          {open && (
            <button
              onClick={() => {
                setOpen(null);
                setDraft(emptyDraft);
                setConfirming(false);
              }}
            >
              New record
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
