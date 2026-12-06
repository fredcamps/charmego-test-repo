import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { NavLink } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, DefinitionService, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { useLiveEvents } from "../live/live";
import { useSession } from "../session/session";
import { StoreCreateForm } from "./StoreCreateForm";

type Catalog = { databases: string[]; stores: Record<string, StoreInfo[]> };
type Pending = { kind: "database"; database: string } | { kind: "store"; database: string; store: string };

const RELOAD_ON = new Set([
  CatalogKind.DATABASE_CREATED,
  CatalogKind.DATABASE_DROPPED,
  CatalogKind.DATABASE_RENAMED,
  CatalogKind.STORE_CREATED,
  CatalogKind.STORE_DROPPED,
  CatalogKind.ACCESS_CHANGED,
]);

export function DatabaseList() {
  const { session } = useSession();
  const superuser = session?.superuser ?? false;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newDb, setNewDb] = useState("");
  const [formFor, setFormFor] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [typed, setTyped] = useState("");
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    try {
      const { names } = await rpc(DefinitionService.method.listDatabases, {});
      let storesError: string | null = null;
      const lists = await Promise.all(
        names.map(async (database) => {
          try {
            return (await rpc(DefinitionService.method.listStores, { database })).stores;
          } catch (err) {
            storesError ??= errorText(err);
            return [];
          }
        }),
      );
      if (id !== latest.current) return;
      setCatalog({ databases: names, stores: Object.fromEntries(names.map((n, i) => [n, lists[i]])) });
      setError(storesError);
    } catch (err) {
      if (id === latest.current) setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useLiveEvents((batch) => {
    if (batch.some((e) => e.type === "ready" || (e.type === "catalog" && RELOAD_ON.has(e.catalog.kind)))) void load();
  });

  async function run(action: () => Promise<unknown>) {
    try {
      await action();
      setError(null);
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  function createDatabase(e: FormEvent) {
    e.preventDefault();
    const name = newDb.trim();
    if (name === "") return;
    void run(async () => {
      await rpc(DefinitionService.method.createDatabase, { name });
      setNewDb("");
    });
  }

  function confirmDrop() {
    if (!pending) return;
    const p = pending;
    setPending(null);
    setTyped("");
    void run(() =>
      p.kind === "database"
        ? rpc(DefinitionService.method.dropDatabase, { name: p.database })
        : rpc(DefinitionService.method.dropStore, { store: { database: p.database, store: p.store } }),
    );
  }

  const cancelDrop = () => {
    setPending(null);
    setTyped("");
  };

  return (
    <section className="databases">
      <h2>Databases</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!catalog && !error && <p className="muted">Loading databases…</p>}
      {catalog?.databases.length === 0 && <p className="muted">No databases</p>}
      <ul className="db-list">
        {catalog?.databases.map((db) => (
          <li key={db}>
            <div className="db-row">
              <span className="db-name">{db}</span>
              <button type="button" aria-label={`New store in ${db}`} onClick={() => setFormFor(formFor === db ? null : db)}>
                New store
              </button>
              {superuser && (
                <button
                  type="button"
                  aria-label={`Drop database ${db}`}
                  onClick={() => setPending({ kind: "database", database: db })}
                >
                  Drop
                </button>
              )}
            </div>
            {pending?.kind === "database" && pending.database === db && (
              <div className="confirm">
                <label>
                  Type the database name to confirm
                  <input value={typed} onChange={(e) => setTyped(e.target.value)} />
                </label>
                <button type="button" disabled={typed !== db} onClick={confirmDrop}>
                  Confirm drop
                </button>
                <button type="button" onClick={cancelDrop}>
                  Cancel
                </button>
              </div>
            )}
            <ul className="store-list">
              {catalog.stores[db]?.map((s) => (
                <li key={s.name}>
                  <NavLink to={`/db/${encodeURIComponent(db)}/${encodeURIComponent(s.name)}`}>{s.name}</NavLink>
                  <button
                    type="button"
                    aria-label={`Drop store ${s.name}`}
                    onClick={() => setPending({ kind: "store", database: db, store: s.name })}
                  >
                    Drop
                  </button>
                  {pending?.kind === "store" && pending.database === db && pending.store === s.name && (
                    <span className="confirm">
                      Drop {s.name}?{" "}
                      <button type="button" onClick={confirmDrop}>
                        Confirm drop
                      </button>
                      <button type="button" onClick={cancelDrop}>
                        Cancel
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {formFor === db && (
              <StoreCreateForm
                database={db}
                onCancel={() => setFormFor(null)}
                onCreated={() => {
                  setFormFor(null);
                  void load();
                }}
              />
            )}
          </li>
        ))}
      </ul>
      {superuser && (
        <form onSubmit={createDatabase} className="db-create">
          <input aria-label="New database name" value={newDb} onChange={(e) => setNewDb(e.target.value)} />
          <button type="submit">Create database</button>
        </form>
      )}
    </section>
  );
}
