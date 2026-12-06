import { expect, test } from "vitest";
import { Privilege, type User } from "../gen/charmego/v1/charmego_pb";
import { accessSummary, privilegeOn } from "./access";

const user = (username: string, grants: { database: string; privilege: Privilege }[], superuser = false) =>
  ({ username, superuser, grants }) as unknown as User;

const users = [
  user("bob", [{ database: "shop", privilege: Privilege.READ }]),
  user("alice", [{ database: "shop", privilege: Privilege.ADMIN }]),
  user("carol", [{ database: "*", privilege: Privilege.WRITE }]),
  user("root", [], true),
];

test("lists direct grants sorted by username", () => {
  expect(accessSummary(users, "shop")).toBe("alice (admin), bob (read)");
});

test("is a dash when nobody has a direct grant", () => {
  expect(accessSummary(users, "other")).toBe("—");
});

test("privilegeOn separates direct and * grants", () => {
  const both = user("x", [
    { database: "shop", privilege: Privilege.READ },
    { database: "*", privilege: Privilege.WRITE },
  ]);
  expect(privilegeOn(both, "shop")).toEqual({ direct: Privilege.READ, viaAll: Privilege.WRITE });
  expect(privilegeOn(user("y", [{ database: "*", privilege: Privilege.ADMIN }]), "shop")).toEqual({ viaAll: Privilege.ADMIN });
  expect(privilegeOn(user("z", []), "shop")).toEqual({});
});
