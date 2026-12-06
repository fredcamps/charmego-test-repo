import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import {
  ChangeKind,
  type Change,
  DataService,
  QueryService,
  type Record as Rec,
  FieldType,
  type StoreInfo,
} from "../gen/charmego/v1/charmego_pb";
import { applyToPage, type Page } from "../lib/liveList";
import { buildRecord, compareIds, draftWithSchema, isVectorEngine, schemaProblems, type RecordDraft } from "../lib/record";
import { useLiveEvents } from "../live/live";
import { RecordPanel } from "./RecordPanel";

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
  const label = vector ? "New record" : "New node";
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
  const [panel, setPanel] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [rowConfirm, setRowConfirm] = useState<string | null>(null);
  const schemaRef = useRef(info.schema);
  schemaRef.current = info.schema;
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
        setPanel(true);
        setOpen({ id, deleted: false });
        setDraft(draftWithSchema(draftOf(res.record), schemaRef.current));
        setFormErrors([]);
        setError(null);
      } catch (err) {
        setError(errorText(err));
      }
    },
    [ref],
  );

  // A schema change keeps what the user typed and only adds rows for newly required keys.
  useEffect(() => {
    setDraft((d) => draftWithSchema(d, info.schema));
  }, [info.schema]);

  const openNew = () => {
    setPanel(true);
    setOpen(null);
    setDraft(draftWithSchema(emptyDraft, info.schema));
    setFormErrors([]);
    setStatus(null);
    setConfirming(false);
  };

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
    // An empty choice on an optional enum or bool field means "not set": leave the key out.
    const fields = info.schema?.fields ?? {};
    const unset = (m: { key: string; value: string }) => {
      const f = fields[m.key.trim()];
      return m.value === "" && f !== undefined && !f.required && (f.type === FieldType.ENUM || f.type === FieldType.BOOL);
    };
    const toSend = { ...draft, metadata: draft.metadata.filter((m) => !unset(m)) };
    const built = buildRecord(toSend, info.engine, info.vectorDimension);
    const problems = schemaProblems(toSend, info.schema);
    setFormErrors([...built.errors, ...problems]);
    if (!built.record || problems.length > 0) return;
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

  const removeRow = async (id: string) => {
    try {
      await rpc(DataService.method.delete, { store: ref, id });
      setRowConfirm(null);
      if (openRef.current?.id === id) setOpen({ id, deleted: true });
      void load(tokenRef.current);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className={panel ? "records with-panel" : "records"}>
      <div className="records-main">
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
        <button onClick={openNew}>{label}</button>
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
            <th>Actions</th>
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
              <td>
                <button onClick={() => void openRecord(r.id)}>Edit</button>{" "}
                {rowConfirm === r.id ? (
                  <>
                    <button onClick={() => void removeRow(r.id)}>Confirm delete</button>{" "}
                    <button onClick={() => setRowConfirm(null)}>Back</button>
                  </>
                ) : (
                  <button onClick={() => setRowConfirm(r.id)}>Delete</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {page.records.length === 0 && <p className="muted">No records on this page</p>}
      </div>
      {panel && (
        <RecordPanel
          open={open}
          label={label}
          draft={draft}
          setDraft={setDraft}
          vector={vector}
          schema={info.schema}
          errors={formErrors}
          status={status}
          confirming={confirming}
          setConfirming={setConfirming}
          onSave={() => void save(open && !open.deleted ? "update" : "insert")}
          onUpsert={() => void save("upsert")}
          onDelete={() => void remove()}
          onClose={() => {
            setPanel(false);
            setOpen(null);
            setConfirming(false);
          }}
        />
      )}
    </div>
  );
}
