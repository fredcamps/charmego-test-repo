import { afterEach, expect, test, vi } from "vitest";
import { DefinitionService } from "../gen/charmego/v1/charmego_pb";
import { apiError, installFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { errorText, onUnauthorized, rpc } from "./rpc";

let fake: FakeBackend;
afterEach(() => fake?.restore());

test("posts protobuf JSON with the UI header", async () => {
  fake = installFakeBackend({ "DefinitionService/CreateDatabase": () => ({}) });
  await rpc(DefinitionService.method.createDatabase, { name: "shop" });
  const c = fake.calls[0];
  expect(c.url).toBe("/api/v1/rpc/DefinitionService/CreateDatabase");
  expect(c.method).toBe("POST");
  expect(c.headers["x-charmego-ui"]).toBe("1");
  expect(c.credentials).toBe("same-origin");
  expect(c.rawBody).toBe('{"name":"shop"}');
});

test("parses the response message", async () => {
  fake = installFakeBackend({ "DefinitionService/ListDatabases": () => ({ names: ["default"] }) });
  const res = await rpc(DefinitionService.method.listDatabases, {});
  expect(res.names).toEqual(["default"]);
});

test("ApiError from error body", async () => {
  fake = installFakeBackend({
    "DefinitionService/CreateDatabase": () => apiError(409, "ALREADY_EXISTS", "x"),
  });
  const err = await rpc(DefinitionService.method.createDatabase, { name: "a" }).catch((e) => e);
  expect(err.status).toBe(409);
  expect(err.code).toBe("ALREADY_EXISTS");
  expect(errorText(err)).toBe("ALREADY_EXISTS: x");
});

test("401 calls the unauthorized handler", async () => {
  fake = installFakeBackend({
    "DefinitionService/ListDatabases": () => apiError(401, "UNAUTHENTICATED", "expired"),
  });
  const handler = vi.fn();
  const off = onUnauthorized(handler);
  await expect(rpc(DefinitionService.method.listDatabases, {})).rejects.toThrow("expired");
  expect(handler).toHaveBeenCalledTimes(1);
  off();
  await rpc(DefinitionService.method.listDatabases, {}).catch(() => {});
  expect(handler).toHaveBeenCalledTimes(1);
});

test("network failure text", async () => {
  fake = installFakeBackend({
    "DefinitionService/ListDatabases": () => {
      throw new TypeError("Failed to fetch");
    },
  });
  const err = await rpc(DefinitionService.method.listDatabases, {}).catch((e) => e);
  expect(errorText(err)).toBe("Cannot reach the web backend");
});
