import { FieldType, type Schema } from "../gen/charmego/v1/charmego_pb";
import type { RecordDraft } from "../lib/record";

export type PanelOpen = { id: string; deleted: boolean } | null;

type Props = {
  open: PanelOpen;
  label: string;
  draft: RecordDraft;
  setDraft: (f: (d: RecordDraft) => RecordDraft) => void;
  vector: boolean;
  schema: Schema | undefined;
  errors: string[];
  status: string | null;
  confirming: boolean;
  setConfirming: (v: boolean) => void;
  onSave: () => void;
  onUpsert: () => void;
  onDelete: () => void;
  onClose: () => void;
};

/** The value choices a schema field offers, or undefined when it takes free text. */
function choices(schema: Schema | undefined, key: string): string[] | undefined {
  const f = schema?.fields[key.trim()];
  if (!f) return undefined;
  if (f.type === FieldType.ENUM) return f.values;
  if (f.type === FieldType.BOOL) return ["true", "false"];
  return undefined;
}

/** The schema-aware metadata rows of a record draft: required keys fixed, enum and bool values chosen. */
export function MetadataFields({
  draft,
  setDraft,
  schema,
}: {
  draft: RecordDraft;
  setDraft: (f: (d: RecordDraft) => RecordDraft) => void;
  schema: Schema | undefined;
}) {
  const setMeta = (i: number, patch: Partial<{ key: string; value: string }>) =>
    setDraft((d) => ({ ...d, metadata: d.metadata.map((m, j) => (j === i ? { ...m, ...patch } : m)) }));
  // With a schema that forbids unknown keys, a new row picks one of the fields not yet in the draft.
  const closed = schema !== undefined && !schema.allowUnknown;
  const used = new Set(draft.metadata.map((m) => m.key.trim()));
  const unused = schema ? Object.keys(schema.fields).sort().filter((n) => !used.has(n)) : [];
  return (
    <>
      <h3>Metadata</h3>
      {draft.metadata.map((m, i) => {
        const field = schema?.fields[m.key.trim()];
        const fixed = field?.required === true;
        const opts = choices(schema, m.key);
        const keyLabel = `Metadata key ${i + 1}`;
        return (
          <div key={i}>
            {closed && !fixed ? (
              <select aria-label={keyLabel} value={m.key} onChange={(e) => setMeta(i, { key: e.target.value, value: "" })}>
                <option value=""></option>
                {m.key !== "" && !(m.key in (schema?.fields ?? {})) && <option value={m.key}>{m.key}</option>}
                {[...(m.key in (schema?.fields ?? {}) ? [m.key] : []), ...unused].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            ) : (
              <input aria-label={keyLabel} value={m.key} readOnly={fixed} onChange={(e) => setMeta(i, { key: e.target.value })} />
            )}
            {opts ? (
              <select aria-label={`Metadata value ${i + 1}`} value={m.value} onChange={(e) => setMeta(i, { value: e.target.value })}>
                {(!fixed || m.value === "") && <option value=""></option>}
                {m.value !== "" && !opts.includes(m.value) && <option value={m.value}>{m.value}</option>}
                {opts.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            ) : (
              <input aria-label={`Metadata value ${i + 1}`} value={m.value} onChange={(e) => setMeta(i, { value: e.target.value })} />
            )}
            {!fixed && (
              <button onClick={() => setDraft((d) => ({ ...d, metadata: d.metadata.filter((_, j) => j !== i) }))}>Remove</button>
            )}
          </div>
        );
      })}
      <button
        onClick={() => setDraft((d) => ({ ...d, metadata: [...d.metadata, { key: "", value: "" }] }))}
        disabled={closed && unused.length === 0}
      >
        Add metadata
      </button>
    </>
  );
}

export function RecordPanel(p: Props) {
  const { draft, schema, vector, open } = p;
  const setEdge = (i: number, patch: Partial<{ to: string; weight: string }>) =>
    p.setDraft((d) => ({ ...d, edges: d.edges.map((e, j) => (j === i ? { ...e, ...patch } : e)) }));

  return (
    <section className="record-panel" aria-label={open ? "Open record" : "New record"}>
      <h2>{open ? `Record ${open.id}` : p.label}</h2>
      {open?.deleted && <p className="error">deleted</p>}
      <label>
        ID <input value={draft.id} disabled={open !== null} onChange={(e) => p.setDraft((d) => ({ ...d, id: e.target.value }))} />
      </label>
      {vector ? (
        <label>
          Vector <input value={draft.vector} onChange={(e) => p.setDraft((d) => ({ ...d, vector: e.target.value }))} />
        </label>
      ) : (
        <label>
          <input
            type="checkbox"
            checked={draft.directed}
            onChange={(e) => p.setDraft((d) => ({ ...d, directed: e.target.checked }))}
          />{" "}
          Directed
        </label>
      )}
      <MetadataFields draft={draft} setDraft={p.setDraft} schema={schema} />
      {!vector && (
        <>
          <h3>Edges</h3>
          {draft.edges.map((e, i) => (
            <div key={i}>
              <input aria-label={`Edge target ${i + 1}`} value={e.to} onChange={(ev) => setEdge(i, { to: ev.target.value })} />
              <input aria-label={`Edge weight ${i + 1}`} value={e.weight} onChange={(ev) => setEdge(i, { weight: ev.target.value })} />
              <button onClick={() => p.setDraft((d) => ({ ...d, edges: d.edges.filter((_, j) => j !== i) }))}>Remove</button>
            </div>
          ))}
          <button onClick={() => p.setDraft((d) => ({ ...d, edges: [...d.edges, { to: "", weight: "1" }] }))}>Add edge</button>
        </>
      )}
      {p.errors.length > 0 && (
        <ul className="error" role="alert">
          {p.errors.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      {p.status && <p className="muted">{p.status}</p>}
      <div className="toolbar">
        <button onClick={p.onSave}>Save</button>
        <button onClick={p.onUpsert}>Upsert</button>
        {open && !open.deleted && !p.confirming && <button onClick={() => p.setConfirming(true)}>Delete</button>}
        {p.confirming && (
          <>
            <button onClick={p.onDelete}>Confirm delete</button>
            <button onClick={() => p.setConfirming(false)}>Back</button>
          </>
        )}
        <button onClick={p.onClose}>Close</button>
      </div>
    </section>
  );
}
