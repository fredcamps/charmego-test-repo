import { FieldType } from "../gen/charmego/v1/charmego_pb";
import type { FieldDraft, SchemaDraft } from "../lib/schema";

const TYPES = [FieldType.STRING, FieldType.INT, FieldType.FLOAT, FieldType.BOOL, FieldType.TIME, FieldType.ENUM];

/** Edits a schema draft. The edge rule is offered only when edges is true (graph engines). */
export function SchemaEditor({
  value,
  onChange,
  edges,
}: {
  value: SchemaDraft;
  onChange: (d: SchemaDraft) => void;
  edges: boolean;
}) {
  const setField = (i: number, patch: Partial<FieldDraft>) =>
    onChange({ ...value, fields: value.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });

  return (
    <fieldset className="schema-editor">
      <legend>Schema (optional)</legend>
      {value.fields.map((f, i) => (
        <div className="schema-field" key={i}>
          <input
            aria-label={`Field name ${i + 1}`}
            value={f.name}
            onChange={(e) => setField(i, { name: e.target.value })}
          />
          <select
            aria-label={`Field type ${i + 1}`}
            value={f.type}
            onChange={(e) => setField(i, { type: Number(e.target.value) as FieldType })}
          >
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {FieldType[t].toLowerCase()}
              </option>
            ))}
          </select>
          <label>
            <input
              type="checkbox"
              aria-label={`Field required ${i + 1}`}
              checked={f.required}
              onChange={(e) => setField(i, { required: e.target.checked })}
            />{" "}
            required
          </label>
          {f.type === FieldType.ENUM && (
            <input
              aria-label={`Field values ${i + 1}`}
              placeholder="comma separated values"
              value={f.values}
              onChange={(e) => setField(i, { values: e.target.value })}
            />
          )}
          <button type="button" onClick={() => onChange({ ...value, fields: value.fields.filter((_, j) => j !== i) })}>
            Remove field {i + 1}
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() =>
          onChange({ ...value, fields: [...value.fields, { name: "", type: FieldType.STRING, required: false, values: "" }] })
        }
      >
        Add field
      </button>
      <label>
        <input
          type="checkbox"
          checked={value.allowUnknown}
          onChange={(e) => onChange({ ...value, allowUnknown: e.target.checked })}
        />{" "}
        Allow unknown keys
      </label>
      {edges && (
        <div className="edge-rule">
          <label>
            Minimum weight
            <input value={value.minWeight} onChange={(e) => onChange({ ...value, minWeight: e.target.value })} />
          </label>
          <label>
            Maximum weight
            <input value={value.maxWeight} onChange={(e) => onChange({ ...value, maxWeight: e.target.value })} />
          </label>
          <label>
            Edge direction
            <select
              value={value.directed}
              onChange={(e) => onChange({ ...value, directed: e.target.value as SchemaDraft["directed"] })}
            >
              <option value="any">any</option>
              <option value="directed">directed only</option>
              <option value="undirected">undirected only</option>
            </select>
          </label>
        </div>
      )}
    </fieldset>
  );
}
