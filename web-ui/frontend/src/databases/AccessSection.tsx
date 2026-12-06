import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import {
  CatalogKind,
  ControlService,
  Privilege,
  type User,
} from "../gen/charmego/v1/charmego_pb";
import { privilegeOn } from "../lib/access";
import { useLiveEvents } from "../live/live";

const LEVELS = ["none", "read", "write", "admin"] as const;
type Level = (typeof LEVELS)[number];

const levelOf = (p?: Privilege): Level =>
  p === undefined ? "none" : ((Privilege[p] ?? "").toLowerCase() as Level);
const PRIVILEGES: Record<Exclude<Level, "none">, Privilege> = {
  read: Privilege.READ,
  write: Privilege.WRITE,
  admin: Privilege.ADMIN,
};

export function AccessSection({ database }: { database: string }) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Record<string, Level>>({});
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    try {
      const r = await rpc(ControlService.method.listUsers, {});
      if (id !== latest.current) return;
      setUsers(r.users);
    } catch (err) {
      if (id === latest.current) setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      latest.current++;
    };
  }, [load]);

  useLiveEvents((batch) => {
    if (
      batch.some(
        (e) =>
          e.type === "ready" ||
          (e.type === "catalog" &&
            e.catalog.kind === CatalogKind.ACCESS_CHANGED),
      )
    )
      void load();
  });

  async function choose(username: string, level: Level) {
    setError("");
    setPending((p) => ({ ...p, [username]: level }));
    let failure = "";
    try {
      if (level === "none")
        await rpc(ControlService.method.revoke, { username, database });
      else
        await rpc(ControlService.method.grant, {
          username,
          grant: { database, privilege: PRIVILEGES[level] },
        });
    } catch (err) {
      failure = errorText(err);
    }
    await load();
    setPending(({ [username]: _done, ...rest }) => rest);
    if (failure) setError(failure);
  }

  const rows = (users ?? []).filter((u) => !u.superuser);
  return (
    <>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {users && rows.length === 0 && <p className="muted">No users</p>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th>Privilege</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => {
              const { direct, viaAll } = privilegeOn(u, database);
              return (
                <tr key={u.username}>
                  <td>{u.username}</td>
                  <td>
                    {direct === undefined && viaAll !== undefined ? (
                      <span>{levelOf(viaAll)} via all databases</span>
                    ) : (
                      <>
                        <select
                          aria-label={`Privilege for ${u.username}`}
                          value={pending[u.username] ?? levelOf(direct)}
                          disabled={u.username in pending}
                          onChange={(e) =>
                            void choose(u.username, e.target.value as Level)
                          }
                        >
                          {LEVELS.map((l) => (
                            <option key={l} value={l}>
                              {l}
                            </option>
                          ))}
                        </select>
                        {viaAll !== undefined && (
                          <span className="muted">
                            {" "}
                            {levelOf(viaAll)} via all databases
                          </span>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
