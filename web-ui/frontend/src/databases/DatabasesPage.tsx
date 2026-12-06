import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, ControlService, DefinitionService, type User } from "../gen/charmego/v1/charmego_pb";
import { accessSummary } from "../lib/access";
import { useLiveEvents, useLiveScope } from "../live/live";
import { useSession } from "../session/session";
import { ConfirmByName } from "./ConfirmByName";

const RELOAD_ON = new Set([
  CatalogKind.DATABASE_CREATED,
  CatalogKind.DATABASE_DROPPED,
  CatalogKind.DATABASE_RENAMED,
  CatalogKind.STORE_CREATED,
  CatalogKind.STORE_DROPPED,
  CatalogKind.ACCESS_CHANGED,
]);

type Data = { databases: string[]; counts: Record<string, number>; users: User[] | null };

export function DatabasesPage() {
  const { session } = useSession();
  const superuser = !!session?.superuser;
  useLiveScope({});
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    try {
      const { names } = await rpc(DefinitionService.method.listDatabases, {});
      let failure = "";
      const [lists, users] = await Promise.all([
        Promise.all(
          names.map(async (database) => {
            try {
              return (await rpc(DefinitionService.method.listStores, { database })).stores.length;
            } catch (err) {
              failure ||= errorText(err);
              return 0;
            }
          }),
        ),
        superuser
          ? rpc(ControlService.method.listUsers, {}).then(
              (r) => r.users,
              (err) => {
                failure ||= errorText(err);
                return null;
              },
            )
          : Promise.resolve([] as User[]),
      ]);
      if (id !== latest.current) return;
      setData({ databases: names, counts: Object.fromEntries(names.map((n, i) => [n, lists[i]])), users });
      setError(failure);
    } catch (err) {
      if (id === latest.current) setError(errorText(err));
    }
  }, [superuser]);

  useEffect(() => {
    void load();
    return () => {
      latest.current++;
    };
  }, [load]);

  useLiveEvents((batch) => {
    if (batch.some((e) => e.type === "ready" || (e.type === "catalog" && RELOAD_ON.has(e.catalog.kind)))) void load();
  });

  async function run(action: () => Promise<unknown>) {
    try {
      await action();
      setError("");
      await load();
    } catch (err) {
      setError(errorText(err));
    }
  }

  function create(e: FormEvent) {
    e.preventDefault();
    const name = newName.trim();
    if (name === "") return;
    void run(async () => {
      await rpc(DefinitionService.method.createDatabase, { name });
      setNewName("");
      setCreating(false);
    });
  }

  function confirmDelete(name: string) {
    setDeleting(null);
    void run(() => rpc(DefinitionService.method.dropDatabase, { name }));
  }

  return (
    <div>
      <h1>Databases</h1>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {superuser &&
        (creating ? (
          <form onSubmit={create} className="inline-form">
            <input aria-label="New database name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <button type="submit">Create database</button>
            <button type="button" onClick={() => setCreating(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button type="button" onClick={() => setCreating(true)}>
            + New database
          </button>
        ))}
      {!data && !error && <p className="muted">Loading databases…</p>}
      {data?.databases.length === 0 && <p className="muted">No databases</p>}
      {data && data.databases.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Stores</th>
              {superuser && <th>Access</th>}
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {data.databases.map((db) => (
              <tr key={db}>
                <td>{db}</td>
                <td>{data.counts[db]}</td>
                {superuser && <td>{data.users ? accessSummary(data.users, db) : "—"}</td>}
                <td>
                  <Link to={`/databases/${encodeURIComponent(db)}`}>Edit</Link>
                  {superuser && (
                    <>
                      {" "}
                      <button type="button" onClick={() => setDeleting(db)}>
                        Delete
                      </button>
                      {deleting === db && (
                        <ConfirmByName name={db} action="Delete database" onConfirm={() => confirmDelete(db)} onCancel={() => setDeleting(null)} />
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
