import { useEffect, useRef, useState, type FormEvent } from "react";
import { Engine, type Record as Rec, type Schema } from "../gen/charmego/v1/charmego_pb";
import { edgesOf } from "../lib/graph";
import {
  addEdge,
  addNode,
  currentRecords,
  type Edits,
  listingRecord,
  removeEdge,
  retargetEdge,
  revert,
  setEdgeWeight,
  setMetadata,
} from "../lib/graphEdit";
import { buildRecord, draftOf, draftWithSchema, schemaProblems, withoutUnsetChoices, type RecordDraft } from "../lib/record";
import { MetadataFields } from "./RecordPanel";

export type Selection = { kind: "node"; id: string } | { kind: "edge"; id: string } | null;

/** Checks that an edge target exists: null when it does, else the message to show. */
export type TargetCheck = (id: string) => string | null | Promise<string | null>;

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
  /** Deletes the selection. */
  onDelete: () => void;
  /** Turns on picking a new target for an edge by clicking a node (null: off). */
  onPickTarget: (edgeId: string | null) => void;
  /** The edge whose target is being picked, or null. */
  picking: string | null;
  checkTarget: TargetCheck;
};

/** The ID edgesOf gives the edge that `from` lists to `to`. */
export function edgeIdFor(records: Rec[], from: string, to: string): string {
  const id = edgesOf(records).find(
    (x) => (x.source === from && x.target === to) || (!x.directed && x.source === to && x.target === from),
  )?.id;
  return id ?? `d\u0000${from}\u0000${to}`;
}

/** Rewires an edge to `to`; returns the edits and the rewired edge's new ID. Throws when the edge is gone. */
export function rewire(e: Edits, loaded: Map<string, Rec>, edgeId: string, to: string): { edits: Edits; edgeId: string } {
  const owner = listingRecord(loaded, e, edgeId);
  if (!edgesOf(currentRecords(e, loaded)).some((x) => x.id === edgeId)) {
    const [, a, b] = edgeId.split("\u0000");
    throw new Error(`Edge ${a} → ${b} not found`);
  }
  const edits = retargetEdge(e, loaded, edgeId, to);
  return { edits, edgeId: edgeIdFor(currentRecords(edits, loaded), owner, to) };
}

/** Runs a check that may be synchronous, then calls done with its result. */
function check(fn: TargetCheck, id: string, done: (err: string | null) => void) {
  const r = fn(id);
  if (r instanceof Promise) void r.then(done);
  else done(r);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function GraphInspector(p: Props) {
  const [error, setError] = useState<string | null>(null);
  const key = p.selection === null ? "" : `${p.selection.kind}:${p.selection.id}`;
  useEffect(() => setError(null), [key]);
  if (p.selection === null) return null;
  // Applies an edit; graphEdit refusals ("Record x not found") show inline.
  const apply = (fn: () => Edits, select?: Selection) => {
    try {
      p.onChange(fn(), select);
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
  apply: (fn: () => Edits, select?: Selection) => void;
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
          <Directed {...p} rec={rec} />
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

/** Directed for loaded nodes is shown only; a new node with no edges can switch. */
function Directed(p: Inner & { rec: Rec }) {
  const forced = p.schema?.edges?.directed;
  const isNew = p.edits.pending.get(p.id)?.kind === "new";
  if (!isNew) return <p>{p.rec.directed ? "Directed" : "Undirected"}</p>;
  const linked = p.rec.edges.length > 0 || [...p.byId.values()].some((r) => r.edges.some((e) => e.to === p.id));
  return (
    <label>
      <input
        type="checkbox"
        checked={p.rec.directed}
        disabled={forced !== undefined || linked}
        onChange={(ev) =>
          p.apply(() => addNode(revert(p.edits, p.id), p.loaded, p.id, ev.target.checked, p.rec.metadata), { kind: "node", id: p.id })
        }
      />{" "}
      Directed
    </label>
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
  checkTarget,
  setError,
  onTarget,
}: {
  label: string;
  button: string;
  target: string;
  checkTarget: TargetCheck;
  setError: (m: string | null) => void;
  onTarget: (to: string) => void;
}) {
  const [text, setText] = useState(target);
  useEffect(() => setText(target), [target]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const to = text.trim();
    if (to === "" || to === target) return;
    check(checkTarget, to, (err) => (err === null ? onTarget(to) : setError(err)));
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
        checkTarget={p.checkTarget}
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
  const weight = p.byId.get(owner)?.edges.find((x) => x.to === other)?.weight ?? edge.weight;
  const picking = p.picking === p.id;
  return (
    <>
      <h2>
        Edge {owner} {edge.directed ? "→" : "—"} {other}
      </h2>
      <Status edits={p.edits} id={owner} />
      <div className="inline-form">
        <span aria-hidden="true">Weight</span>
        <WeightField label="Weight" weight={weight} onWeight={(w) => p.apply(() => setEdgeWeight(p.edits, p.loaded, p.id, w))} />
      </div>
      <TargetField
        label="Target"
        button="Rewire"
        target={other}
        checkTarget={p.checkTarget}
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
        <button onClick={p.onDelete}>Delete edge</button>
        {p.edits.pending.has(owner) && <button onClick={() => p.onRevert(owner)}>Revert</button>}
      </div>
    </>
  );
}
