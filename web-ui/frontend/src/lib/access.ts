import { Privilege, type User } from "../gen/charmego/v1/charmego_pb";

/** Direct grants on a database as "alice (admin), bob (read)"; "*" grants are left out; "—" when there are none. */
export function accessSummary(users: User[], database: string): string {
  const parts = users
    .flatMap((u) => u.grants.filter((g) => g.database === database).map((g) => ({ username: u.username, privilege: g.privilege })))
    .sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0))
    .map((g) => `${g.username} (${(Privilege[g.privilege] ?? String(g.privilege)).toLowerCase()})`);
  return parts.length === 0 ? "—" : parts.join(", ");
}
