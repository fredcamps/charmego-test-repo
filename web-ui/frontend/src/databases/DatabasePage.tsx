import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, DefinitionService, Engine, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { describeSchema } from "../lib/schema";
import { useLiveEvents, useLiveScope } from "../live/live";
import { useSession } from "../session/session";
import { StoreCreateForm } from "../stores/StoreCreateForm";
import { AccessSection } from "./AccessSection";
import { useDatabaseFollow } from "../live/useDatabaseFollow";
import { ConfirmByName } from "./ConfirmByName";
import { DeletedNotice } from "./DeletedNotice";

const RELOAD_ON = new Set([CatalogKind.STORE_CREATED, CatalogKind.STORE_DROPPED, CatalogKind.STORE_ALTERED]);

const engineName = (e: Engine) => (Engine[e] ?? "unknown").toLowerCase().replace(/_/g, "-");

/** Keyed on the name, so local state (open forms, confirmations) never carries over to another database. */
export function DatabasePage() {
  const { name = "" } = useParams();
  return <DatabasePageInner key={name} name={name} />;
}

function DatabasePageInner({ name }: { name: string }) {
  const { session } = useSession();
  const superuser = !!session?.superuser;
  const navigate = useNavigate();
  useLiveScope({ database: name });
  const { deleted } = useDatabaseFollow(name, (n) => `/databases/${encodeURIComponent(n)}`);
  const [stores, setStores] = useState<StoreInfo[] | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [dropping, setDropping] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    try {
      const r = await rpc(DefinitionService.method.listStores, { database: name });
      if (id !== latest.current) return;
      setStores(r.stores);
    } catch (err) {
      if (id === latest.current) setError(errorText(err));
    }
  }, [name]);

  useEffect(() => {
    setStores(null);
    void load();
    return () => {
      latest.current++;
    };
  }, [load]);

  useLiveEvents((batch) => {
    const hit = (e: (typeof batch)[number]) =>
      e.type === "ready" || (e.type === "catalog" && RELOAD_ON.has(e.catalog.kind) && e.catalog.database === name);
    if (batch.some(hit)) void load();
  });

  async function rename(e: FormEvent) {
    e.preventDefault();
    const target = newName.trim();
    if (target === "") return;
    setError("");
    try {
      await rpc(DefinitionService.method.renameDatabase, { name, newName: target });
      navigate(`/databases/${encodeURIComponent(target)}`, { replace: true });
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function drop(store: string) {
    setDropping(null);
    setError("");
    try {
      await rpc(DefinitionService.method.dropStore, { store: { database: name, store } });
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  if (deleted) {
    return (
      <div>
        <h1>{name}</h1>
        <DeletedNotice />
      </div>
    );
  }
  return (
    <div>
      <h1>{name}</h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {superuser && (
        <section aria-label="Name">
          <h2>Name</h2>
          <form onSubmit={(e) => void rename(e)} className="inline-form">
            <label>
              New name
              <input value={newName} onChange={(e) => setNewName(e.target.value)} />
            </label>
            <button type="submit">Rename</button>
          </form>
        </section>
      )}
      <section aria-label="Stores">
        <h2>Stores</h2>
        {creating ? (
          <StoreCreateForm
            database={name}
            onCreated={() => {
              setCreating(false);
              void load();
            }}
            onCancel={() => setCreating(false)}
          />
        ) : (
          <button type="button" onClick={() => setCreating(true)}>
            New store
          </button>
        )}
        {stores?.length === 0 && <p className="muted">No stores</p>}
        {stores && stores.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Engine</th>
                <th>Schema</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {stores.map((s) => (
                <tr key={s.name}>
                  <td>{s.name}</td>
                  <td>{engineName(s.engine)}</td>
                  <td>{describeSchema(s.schema).join("; ") || "—"}</td>
                  <td>
                    <Link to={`/db/${encodeURIComponent(name)}/${encodeURIComponent(s.name)}`}>Open</Link>{" "}
                    <button type="button" onClick={() => setDropping(s.name)}>
                      Drop
                    </button>
                    {dropping === s.name && (
                      <ConfirmByName name={s.name} action="Drop store" onConfirm={() => void drop(s.name)} onCancel={() => setDropping(null)} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {superuser && (
        <section aria-label="Access">
          <h2>Access</h2>
          <AccessSection database={name} />
        </section>
      )}
    </div>
  );
}
