import { useEffect, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import {
  ChangeKind,
  DefinitionService,
  Engine,
  Metric,
  QueryService,
  type DescribeStoreResponse,
  type Record as Rec,
} from "../gen/charmego/v1/charmego_pb";
import { graphTraits, type GraphTraits } from "../lib/graph";
import { buildSchema, describeSchema, draftFromSchema, hasUneditableEnumValue, type SchemaDraft } from "../lib/schema";
import { useLiveEvents } from "../live/live";
import { SchemaEditor } from "./SchemaEditor";

const PAGE = 1000;
const SAMPLE_MAX = 10000;

const engineName: { [k in Engine]: string } = {
  [Engine.UNSPECIFIED]: "unspecified",
  [Engine.GRAPH]: "graph",
  [Engine.GRAPH_OLAP]: "graph-olap",
  [Engine.HNSW]: "hnsw",
  [Engine.DISKANN]: "diskann",
};

function num(n: number | null): string {
  return n === null ? "-" : String(Math.round(n * 1e6) / 1e6);
}

function Traits({ t }: { t: GraphTraits }) {
  return (
    <>
      <h2>Graph traits</h2>
      {t.sampled && (
        <p className="muted">
          based on {t.nodes} of {t.total} records
        </p>
      )}
      <dl>
        <dt>Nodes</dt>
        <dd>
          {t.nodes} ({t.directedNodes} directed, {t.undirectedNodes} undirected)
        </dd>
        <dt>Edges</dt>
        <dd>
          {t.directedEdges + t.undirectedEdges} ({t.directedEdges} directed, {t.undirectedEdges} undirected)
        </dd>
        <dt>Weight min / max / mean</dt>
        <dd>
          {num(t.minWeight)} / {num(t.maxWeight)} / {num(t.meanWeight)}
        </dd>
      </dl>
    </>
  );
}

/** The store's description. Remounted (key) whenever the parent re-reads DescribeStore. */
export function DetailsTab({
  database,
  store,
  desc,
  onAltered,
}: {
  database: string;
  store: string;
  desc: DescribeStoreResponse;
  onAltered: () => void;
}) {
  const info = desc.store;
  const [delta, setDelta] = useState(0);
  const [traits, setTraits] = useState<GraphTraits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SchemaDraft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const isGraph = info?.engine === Engine.GRAPH || info?.engine === Engine.GRAPH_OLAP;
  const total = Number(desc.recordCount);

  useLiveEvents((batch) => {
    let d = 0;
    for (const ev of batch) {
      if (ev.type !== "change" || ev.change.store !== store) continue;
      if (ev.change.kind === ChangeKind.INSERT) d++;
      else if (ev.change.kind === ChangeKind.DELETE) d--;
    }
    if (d !== 0) setDelta((x) => x + d);
  });

  useEffect(() => {
    if (!isGraph) return;
    const ctl = new AbortController();
    (async () => {
      const records: Rec[] = [];
      let pageToken = "";
      do {
        const res = await rpc(
          QueryService.method.list,
          { store: { database, store }, pageSize: PAGE, pageToken },
          { signal: ctl.signal },
        );
        records.push(...res.records);
        pageToken = res.nextPageToken;
      } while (pageToken !== "" && records.length < SAMPLE_MAX);
      setTraits(graphTraits(records, total));
    })().catch((err) => {
      if (!ctl.signal.aborted) setError(errorText(err));
    });
    return () => ctl.abort();
  }, [database, store, isGraph, total]);

  if (!info) return null;

  async function save(schema: ReturnType<typeof buildSchema>["schema"]) {
    setSaving(true);
    setSaveError(null);
    try {
      await rpc(DefinitionService.method.alterStoreSchema, { store: { database, store }, schema });
      setDraft(null);
      setConfirming(false);
      onAltered();
    } catch (err) {
      setSaveError(errorText(err));
      setConfirming(false);
    } finally {
      setSaving(false);
    }
  }

  function submit() {
    if (!draft) return;
    const built = buildSchema(draft);
    if (built.errors.length > 0) {
      setSaveError(built.errors.join("; "));
      return;
    }
    setSaveError(null);
    if (!built.schema) {
      setConfirming(true);
      return;
    }
    void save(built.schema);
  }

  const schema = describeSchema(info.schema);
  const vector = info.engine === Engine.HNSW || info.engine === Engine.DISKANN;
  return (
    <div className="details">
      <dl>
        <dt>Engine</dt>
        <dd>{engineName[info.engine]}</dd>
        {vector && (
          <>
            <dt>Vector dimension</dt>
            <dd>{info.vectorDimension}</dd>
            <dt>Metric</dt>
            <dd>{Metric[info.vectorMetric]?.toLowerCase() ?? "unknown"}</dd>
          </>
        )}
        <dt>Records</dt>
        <dd data-testid="record-count">{Math.max(0, total + delta)}</dd>
      </dl>
      <h2>Schema</h2>
      {schema.length === 0 ? (
        <p className="muted">No schema</p>
      ) : (
        <ul>
          {schema.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      {draft === null && (
        <button
          type="button"
          onClick={() => {
            setSaveError(null);
            setConfirming(false);
            setDraft(draftFromSchema(info.schema));
          }}
        >
          Edit schema
        </button>
      )}
      {draft !== null && hasUneditableEnumValue(info.schema) && (
        <>
          <p className="muted">This schema has enum values the editor cannot keep exactly (commas, empty values or surrounding spaces); change it through the API.</p>
          <button type="button" onClick={() => setDraft(null)}>
            Cancel
          </button>
        </>
      )}
      {draft !== null && !hasUneditableEnumValue(info.schema) && (
        <>
          <SchemaEditor value={draft} onChange={setDraft} edges={isGraph} />
          {confirming ? (
            <div className="confirm">
              <span>Remove the schema from {store}?</span>
              <button type="button" disabled={saving} onClick={() => void save(undefined)}>
                Confirm remove
              </button>
              <button type="button" onClick={() => setConfirming(false)}>
                Back
              </button>
            </div>
          ) : (
            <div>
              <button type="button" disabled={saving} onClick={submit}>
                Save
              </button>{" "}
              <button type="button" onClick={() => setDraft(null)}>
                Cancel
              </button>
            </div>
          )}
        </>
      )}
      {saveError && (
        <p className="error" role="alert">
          {saveError}
        </p>
      )}
      {isGraph && traits && <Traits t={traits} />}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
