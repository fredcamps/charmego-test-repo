import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, DefinitionService, type StoreInfo } from "../gen/charmego/v1/charmego_pb";
import { useLiveEvents } from "../live/live";

type Catalog = { databases: string[]; stores: Record<string, StoreInfo[]> };

const RELOAD_ON = new Set([
  CatalogKind.DATABASE_CREATED,
  CatalogKind.DATABASE_DROPPED,
  CatalogKind.DATABASE_RENAMED,
  CatalogKind.STORE_CREATED,
  CatalogKind.STORE_DROPPED,
  CatalogKind.ACCESS_CHANGED,
]);

export function DatabaseList() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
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

  return (
    <section className="databases">
      <h2>
        <NavLink to="/databases">Databases</NavLink>
      </h2>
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
            </div>
            <ul className="store-list">
              {catalog.stores[db]?.map((s) => (
                <li key={s.name}>
                  <NavLink to={`/db/${encodeURIComponent(db)}/${encodeURIComponent(s.name)}`}>{s.name}</NavLink>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}
