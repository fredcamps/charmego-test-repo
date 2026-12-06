import { useEffect, useRef, useState, type FormEvent } from "react";
import { Engine, type Record as Rec, type Schema } from "../gen/charmego/v1/charmego_pb";
import { edgesOf } from "../lib/graph";
import {
  addEdge,
  currentRecords,
  edgeIdFor,
  type Edits,
  listingRecord,
  removeEdge,
  rewire,
  setDirected,
  setEdgeWeight,
  setMetadata,
} from "../lib/graphEdit";
import { buildRecord, draftOf, draftWithSchema, schemaProblems, withoutUnsetChoices, type RecordDraft } from "../lib/record";
import { MetadataFields } from "./RecordPanel";

export type Selection = { kind: "node"; id: string } | { kind: "edge"; id: string } | null;

/**
 * Checks that an edge target exists, then calls then; fail gets the message when it does not.
 * Neither is called when the edits were discarded meanwhile.
 */
export type WithTarget = (id: string, then: () => void, fail: (message: string) => void) => void;

type Props = {
  selection: Selection;
  edits: Edits;
  loaded: Map<string, Rec>;
  schema: Schema | undefined;
  /** New edits; select, when given, is what the inspector shows next (a rewired edge has a new ID). */
  onChange: (next: Edits, select?: Selection) => void;
  /**
   * Applies fn to the latest edits and loaded records, for an edit that finishes after a Get; a
   * thrown refusal is shown by the caller (the inspector may have closed by then).
   */
  onUpdate: (fn: (e: Edits, loaded: Map<string, Rec>) => Edits | { edits: Edits; select: Selection }) => void;
  /** True while a save runs: every control is disabled. */
  disabled?: boolean;
  onRevert: (id: string) => void;
  /** Deletes the selected node. */
  onDelete: () => void;
  /** Turns on picking a new target for an edge by clicking a node (null: off). */
  onPickTarget: (edgeId: string | null) => void;
  /** The edge whose target is being picked, or null. */
  picking: string | null;
  withTarget: WithTarget;
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function GraphInspector(p: Props) {
  const [error, setError] = useState<string | null>(null);
  const key = p.selection === null ? "" : `${p.selection.kind}:${p.selection.id}`;
  useEffect(() => setError(null), [key]);
  if (p.selection === null) return null;
  // Applies an edit; graphEdit refusals ("Record x not found") show inline.
  const apply = (fn: () => Edits, select?: Selection | ((next: Edits) => Selection)) => {
    try {
      const next = fn();
      p.onChange(next, typeof select === "function" ? select(next) : select);
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  };
  const records = currentRecords(p.edits, p.loaded);
  const byId = new Map(records.map((r) => [r.id, r]));
  return (
    <fieldset className="graph-inspector" disabled={p.disabled}>
      {p.selection.kind === "node" ? (
        <NodeInspector key={key} {...p} id={p.selection.id} byId={byId} apply={apply} setError={setError} />
      ) : (
        <EdgeInspector key={key} {...p} id={p.selection.id} records={records} byId={byId} apply={apply} setError={setError} />
      )}
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

type Inner = Props & {
  id: string;
  byId: Map<string, Rec>;
  /** Applies an edit; select (or select of the new edits) is what the inspector shows next. */
  apply: (fn: () => Edits, select?: Selection | ((next: Edits) => Selection)) => void;
  setError: (m: string | null) => void;
};

function Status({ edits, id }: { edits: Edits; id: string }) {
  const kind = edits.pending.get(id)?.kind;
  const mark = edits.serverMarks.get(id);
  if (!kind && !mark) return null;
  return <p className={kind === "deleted" || mark ? "error" : "muted"}>{[kind, mark].filter(Boolean).join(", ")}</p>;
}

/** Metadata of the draft rows that are not blank, or the form errors. */
function draftMetadata(d: RecordDraft, schema: Schema | undefined): { metadata?: { [k: string]: string }; errors: string[] } {
  const rows = { ...d, metadata: d.metadata.filter((m) => m.key.trim() !== "" || m.value !== "") };
  const built = buildRecord({ ...withoutUnsetChoices(rows, schema), id: d.id || "-", vector: "", edges: [] }, Engine.GRAPH, 0);
  return { metadata: built.record?.metadata as { [k: string]: string } | undefined, errors: built.errors };
}

function sameMetadata(a: { [k: string]: string }, b: { [k: string]: string }): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && a[k] === b[k]);
}

function NodeInspector(p: Inner) {
  const rec = p.byId.get(p.id);
  const pend = p.edits.pending.get(p.id);
  if (!rec) {
    return (
      <>
        <h2>Node {p.id}</h2>
        <p className="muted">Not loaded</p>
      </>
    );
  }
  const deleted = pend?.kind === "deleted";
  return (
    <>
      <h2>Node {p.id}</h2>
      <Status edits={p.edits} id={p.id} />
      {!deleted && (
        <>
          <Direction {...p} rec={rec} />
          <NodeMetadata {...p} rec={rec} />
          <h3>Outgoing edges</h3>
          {rec.edges.length === 0 && <p className="muted">none</p>}
          {rec.edges.map((e, i) => (
            <OutgoingEdge key={`${e.to}:${i}`} {...p} rec={rec} index={i} to={e.to} weight={e.weight} />
          ))}
        </>
      )}
      <div className="toolbar">
        {!deleted && <button onClick={p.onDelete}>Delete node</button>}
        {pend && <button onClick={() => p.onRevert(p.id)}>Revert</button>}
      </div>
    </>
  );
}

/**
 * The directed flag of rec, which every edge it lists follows; disabled when the schema fixes it.
 * edgeTo: the inspected edge's other end, which the inspector follows (the switch changes its ID).
 */
function Direction(p: Inner & { rec: Rec; edgeTo?: string }) {
  const edgeTo = p.edgeTo;
  const follow =
    edgeTo === undefined
      ? undefined
      : (next: Edits): Selection => ({ kind: "edge", id: edgeIdFor(currentRecords(next, p.loaded), p.rec.id, edgeTo) });
  return (
    <div>
      <label>
        Direction{" "}
        <select
          value={p.rec.directed ? "directed" : "undirected"}
          disabled={p.schema?.edges?.directed !== undefined}
          onChange={(ev) => p.apply(() => setDirected(p.edits, p.loaded, p.rec.id, ev.target.value === "directed"), follow)}
        >
          <option value="directed">directed</option>
          <option value="undirected">undirected</option>
        </select>
      </label>{" "}
      <span className="muted">Changes every edge of {p.rec.id}.</span>
    </div>
  );
}

/** The schema-aware metadata form; each valid change goes into pending at once. */
function NodeMetadata(p: Inner & { rec: Rec }) {
  const [draft, setDraft] = useState(() => draftWithSchema(draftOf(p.rec), p.schema));
  const [formErrors, setFormErrors] = useState<string[]>([]);
  // The metadata the draft last matched; a different one (Revert, a mirror) resets the draft.
  const synced = useRef(p.rec.metadata);
  useEffect(() => {
    if (sameMetadata(synced.current, p.rec.metadata)) return;
    synced.current = p.rec.metadata;
    setDraft(draftWithSchema(draftOf(p.rec), p.schema));
    setFormErrors([]);
  }, [p.rec, p.schema]);

  const change = (f: (d: RecordDraft) => RecordDraft) => {
    const next = f(draft);
    setDraft(next);
    const { metadata, errors } = draftMetadata(next, p.schema);
    setFormErrors(errors);
    if (!metadata || sameMetadata(metadata, p.rec.metadata)) return;
    synced.current = metadata;
    p.apply(() => setMetadata(p.edits, p.loaded, p.id, metadata));
  };

  const pend = p.edits.pending.get(p.id);
  const problems = pend ? schemaProblems(draftOf(pend.record), p.schema) : [];
  return (
    <>
      <MetadataFields draft={draft} setDraft={change} schema={p.schema} />
      {[...formErrors, ...problems].length > 0 && (
        <ul className="error">
          {[...formErrors, ...problems].map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** A weight field that applies each valid number; it follows outside changes. */
function WeightField({ label, weight, onWeight }: { label: string; weight: number; onWeight: (w: number) => void }) {
  const [text, setText] = useState(String(weight));
  useEffect(() => {
    setText((t) => (Number(t) === weight && t.trim() !== "" ? t : String(weight)));
  }, [weight]);
  const bad = text.trim() === "" || !Number.isFinite(Number(text));
  return (
    <>
      <input
        aria-label={label}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          const w = Number(e.target.value);
          if (e.target.value.trim() !== "" && Number.isFinite(w) && w !== weight) onWeight(w);
        }}
      />
      {bad && <span className="error">Weight is not a number</span>}
    </>
  );
}

/** A target field with a Rewire button; the target is checked before the edit is applied. */
function TargetField({
  label,
  button,
  target,
  withTarget,
  setError,
  onTarget,
}: {
  label: string;
  button: string;
  target: string;
  withTarget: WithTarget;
  setError: (m: string | null) => void;
  onTarget: (to: string) => void;
}) {
  const [text, setText] = useState(target);
  useEffect(() => setText(target), [target]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const to = text.trim();
    if (to === "" || to === target) return;
    withTarget(to, () => onTarget(to), setError);
  };
  return (
    <form className="inline-form" onSubmit={submit}>
      <input aria-label={label} value={text} onChange={(e) => setText(e.target.value)} />
      <button type="submit" aria-label={button}>
        Rewire
      </button>
    </form>
  );
}

/** One outgoing edge of the inspected node: weight, target, remove. */
function OutgoingEdge(p: Inner & { rec: Rec; index: number; to: string; weight: number }) {
  const n = p.index + 1;
  const edgeId = edgeIdFor([...p.byId.values()], p.id, p.to);
  // Rewire this node's own entry, on the edits current when the target check ends; for an
  // undirected edge another end may be the one listing it.
  const retarget = (e: Edits, loaded: Map<string, Rec>, to: string) => {
    const records = currentRecords(e, loaded);
    const id = edgeIdFor(records, p.id, p.to);
    if (listingRecord(loaded, e, id) === p.id) return rewire(e, loaded, id, to).edits;
    const weight = records.find((r) => r.id === p.id)?.edges.find((x) => x.to === p.to)?.weight;
    if (weight === undefined) throw new Error(`Edge ${p.id} → ${p.to} not found`);
    return addEdge(removeEdge(e, loaded, id), loaded, p.id, to, weight);
  };
  return (
    <div className="graph-edge-row">
      <span>
        {p.rec.directed ? "→" : "—"} {p.to}
      </span>
      <WeightField label={`Edge ${n} weight`} weight={p.weight} onWeight={(w) => p.apply(() => setEdgeWeight(p.edits, p.loaded, edgeId, w))} />
      <TargetField
        label={`Edge ${n} target`}
        button={`Rewire edge ${n}`}
        target={p.to}
        withTarget={p.withTarget}
        setError={p.setError}
        onTarget={(to) => p.onUpdate((e, loaded) => retarget(e, loaded, to))}
      />
      <button onClick={() => p.apply(() => removeEdge(p.edits, p.loaded, edgeId))}>Remove</button>
    </div>
  );
}

function EdgeInspector(p: Inner & { records: Rec[] }) {
  const edge = edgesOf(p.records).find((x) => x.id === p.id);
  if (!edge) {
    return (
      <>
        <h2>Edge</h2>
        <p className="muted">Not on the canvas</p>
      </>
    );
  }
  const owner = listingRecord(p.loaded, p.edits, p.id);
  const other = owner === edge.source ? edge.target : edge.source;
  const ownerRec = p.byId.get(owner);
  const weight = ownerRec?.edges.find((x) => x.to === other)?.weight ?? edge.weight;
  const picking = p.picking === p.id;
  return (
    <>
      <h2>
        Edge {owner} {edge.directed ? "→" : "—"} {other}
      </h2>
      <Status edits={p.edits} id={owner} />
      {ownerRec && <Direction {...p} rec={ownerRec} edgeTo={other} />}
      <div className="inline-form">
        <span aria-hidden="true">Weight</span>
        <WeightField label="Weight" weight={weight} onWeight={(w) => p.apply(() => setEdgeWeight(p.edits, p.loaded, p.id, w))} />
      </div>
      <TargetField
        label="Target"
        button="Rewire"
        target={other}
        withTarget={p.withTarget}
        setError={p.setError}
        onTarget={(to) =>
          // The rewired edge has a new ID, which the inspector follows.
          p.onUpdate((e, loaded) => {
            const r = rewire(e, loaded, p.id, to);
            return { edits: r.edits, select: { kind: "edge", id: r.edgeId } };
          })
        }
      />
      <div className="toolbar">
        <button aria-pressed={picking} onClick={() => p.onPickTarget(picking ? null : p.id)}>
          Pick target
        </button>
        <button onClick={() => p.apply(() => removeEdge(p.edits, p.loaded, p.id), null)}>Remove edge</button>
        {p.edits.pending.has(owner) && <button onClick={() => p.onRevert(owner)}>Revert</button>}
      </div>
    </>
  );
}
