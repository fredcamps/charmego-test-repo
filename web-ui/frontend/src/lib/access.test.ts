import { expect, test } from "vitest";
import { Privilege, type User } from "../gen/charmego/v1/charmego_pb";
import { accessSummary } from "./access";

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
