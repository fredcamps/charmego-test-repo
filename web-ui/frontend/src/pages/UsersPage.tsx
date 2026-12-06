import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorText, rpc } from "../api/rpc";
import { CatalogKind, ControlService, DefinitionService, Privilege, type User } from "../gen/charmego/v1/charmego_pb";
import { useLiveEvents, useLiveScope } from "../live/live";
import { useSession } from "../session/session";

const PRIVILEGES = [Privilege.READ, Privilege.WRITE, Privilege.ADMIN];
const privilegeName = (p: Privilege) => (Privilege[p] ?? String(p));

function GrantForm({ user, databases, run }: { user: string; databases: string[]; run: (fn: () => Promise<unknown>) => void }) {
  const [database, setDatabase] = useState("*");
  const [privilege, setPrivilege] = useState<Privilege>(Privilege.READ);
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => rpc(ControlService.method.grant, { username: user, grant: { database, privilege } }));
      }}
    >
      <select aria-label="Database" value={database} onChange={(e) => setDatabase(e.target.value)}>
        <option value="*">*</option>
        {databases.map((d) => (
          <option key={d} value={d}>
            {d}
          </option>
        ))}
      </select>
      <select aria-label="Privilege" value={privilegeName(privilege)} onChange={(e) => setPrivilege(Privilege[e.target.value as keyof typeof Privilege])}>
        {PRIVILEGES.map((p) => (
          <option key={p} value={privilegeName(p)}>
            {privilegeName(p)}
          </option>
        ))}
      </select>
      <button type="submit">Grant</button>
    </form>
  );
}

function PasswordForm({ user, run }: { user: string; run: (fn: () => Promise<unknown>) => void }) {
  const [pw, setPw] = useState("");
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => rpc(ControlService.method.changePassword, { username: user, newPassword: pw }).then(() => setPw("")));
      }}
    >
      <input type="password" aria-label="New password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      <button type="submit" disabled={pw === ""}>
        Change password
      </button>
    </form>
  );
}

export function UsersPage() {
  const { session } = useSession();
  const superuser = !!session?.superuser;
  useLiveScope({});
  const [users, setUsers] = useState<User[]>([]);
  const [databases, setDatabases] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [dropping, setDropping] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [isSuper, setIsSuper] = useState(false);
  const gen = useRef(0);

  const load = useCallback(() => {
    const g = ++gen.current;
    Promise.all([rpc(ControlService.method.listUsers, {}), rpc(DefinitionService.method.listDatabases, {})]).then(
      ([u, d]) => {
        if (g !== gen.current) return;
        setUsers(u.users);
        setDatabases(d.names);
        setError("");
      },
      (err) => g === gen.current && setError(errorText(err)),
    );
  }, []);

  useEffect(() => {
    if (superuser) load();
    return () => {
      gen.current++;
    };
  }, [superuser, load]);

  useLiveEvents((batch) => {
    if (!superuser) return;
    if (batch.some((ev) => ev.type === "ready" || (ev.type === "catalog" && ev.catalog.kind === CatalogKind.ACCESS_CHANGED))) load();
  });

  const run = (fn: () => Promise<unknown>) => {
    setError("");
    fn().then(load, (err) => setError(errorText(err)));
  };

  if (!superuser) return <p>Only superusers can manage users</p>;

  const create = (e: FormEvent) => {
    e.preventDefault();
    run(() =>
      rpc(ControlService.method.createUser, { username: name, password, superuser: isSuper }).then(() => {
        setName("");
        setPassword("");
        setIsSuper(false);
      }),
    );
  };

  return (
    <div>
      <h1>Users</h1>
      {error && <p className="error">{error}</p>}
      <table>
        <thead>
          <tr>
            <th>Username</th>
            <th>Superuser</th>
            <th>Grants</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.username}>
              <td>{u.username}</td>
              <td>{u.superuser ? "yes" : "no"}</td>
              <td>
                {u.grants.map((g) => (
                  <div key={g.database}>
                    <span>{`${g.database}: ${privilegeName(g.privilege)}`}</span>{" "}
                    <button
                      type="button"
                      aria-label={`Revoke ${g.database}`}
                      onClick={() => run(() => rpc(ControlService.method.revoke, { username: u.username, database: g.database }))}
                    >
                      Revoke
                    </button>
                  </div>
                ))}
                <GrantForm user={u.username} databases={databases} run={run} />
              </td>
              <td>
                <PasswordForm user={u.username} run={run} />
                {dropping === u.username ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDropping(null);
                        run(() => rpc(ControlService.method.dropUser, { username: u.username }));
                      }}
                    >
                      Confirm drop
                    </button>
                    <button type="button" onClick={() => setDropping(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" disabled={u.username === session?.username} onClick={() => setDropping(u.username)}>
                    Drop
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Create user</h2>
      <form className="inline-form" onSubmit={create}>
        <label>
          Username
          <input value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <label>
          <input type="checkbox" checked={isSuper} onChange={(e) => setIsSuper(e.target.checked)} />
          Superuser
        </label>
        <button type="submit">Create user</button>
      </form>
    </div>
  );
}
