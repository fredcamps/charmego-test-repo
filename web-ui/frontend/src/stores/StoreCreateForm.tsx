import { useState, type FormEvent } from "react";
import { DefinitionService, Engine, Metric } from "../gen/charmego/v1/charmego_pb";
import { errorText, rpc } from "../api/rpc";
import { buildSchema, emptyDraft, type SchemaDraft } from "../lib/schema";
import { SchemaEditor } from "./SchemaEditor";

const ENGINES: Record<string, Engine> = {
  "": Engine.UNSPECIFIED,
  graph: Engine.GRAPH,
  "graph-olap": Engine.GRAPH_OLAP,
  hnsw: Engine.HNSW,
  diskann: Engine.DISKANN,
};
const METRICS: Record<string, Metric> = {
  "": Metric.UNSPECIFIED,
  l2: Metric.L2,
  cosine: Metric.COSINE,
  "inner product": Metric.INNER_PRODUCT,
};

export function StoreCreateForm({
  database,
  onCreated,
  onCancel,
}: {
  database: string;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [engine, setEngine] = useState("");
  const [dimension, setDimension] = useState("");
  const [metric, setMetric] = useState("");
  const [draft, setDraft] = useState<SchemaDraft>(emptyDraft);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const vector = engine === "hnsw" || engine === "diskann";
  const graph = engine === "graph" || engine === "graph-olap";

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problems: string[] = [];
    if (name.trim() === "") problems.push("Store name is required");
    let dim = 0;
    if (vector && dimension.trim() !== "") {
      dim = Number(dimension);
      if (!Number.isInteger(dim) || dim <= 0) problems.push("Dimension must be a positive whole number");
    }
    // Weights only apply to graph stores; leave them out otherwise.
    const built = buildSchema(graph ? draft : { ...draft, minWeight: "", maxWeight: "", directed: "any" });
    problems.push(...built.errors);
    setErrors(problems);
    if (problems.length > 0) return;
    setBusy(true);
    try {
      await rpc(DefinitionService.method.createStore, {
        store: { database, store: name.trim() },
        engine: ENGINES[engine],
        vectorDimension: vector ? dim : 0,
        vectorMetric: vector ? METRICS[metric] : Metric.UNSPECIFIED,
        schema: built.schema,
      });
      onCreated();
    } catch (err) {
      setErrors([errorText(err)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="store-form" onSubmit={(e) => void submit(e)}>
      <h3>New store in {database}</h3>
      <label>
        Store name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Engine
        <select value={engine} onChange={(e) => setEngine(e.target.value)}>
          <option value="">server default</option>
          <option value="graph">graph</option>
          <option value="graph-olap">graph-olap</option>
          <option value="hnsw">hnsw</option>
          <option value="diskann">diskann</option>
        </select>
      </label>
      {vector && (
        <>
          <label>
            Dimension
            <input value={dimension} placeholder="server default" onChange={(e) => setDimension(e.target.value)} />
          </label>
          <label>
            Metric
            <select value={metric} onChange={(e) => setMetric(e.target.value)}>
              <option value="">server default</option>
              <option value="l2">l2</option>
              <option value="cosine">cosine</option>
              <option value="inner product">inner product</option>
            </select>
          </label>
        </>
      )}
      <SchemaEditor value={draft} onChange={setDraft} edges={graph} />
      {errors.length > 0 && (
        <div className="error" role="alert">
          {errors.map((m) => (
            <p key={m}>{m}</p>
          ))}
        </div>
      )}
      <button type="submit" disabled={busy}>
        Create store
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}
