import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { ChangeKind, ChangeSchema, Engine, RecordSchema, type Change, type Record as Rec } from "../gen/charmego/v1/charmego_pb";
import { compareIds } from "./record";
import { applyToPage, type Page } from "./liveList";

const cmp = compareIds(Engine.HNSW);
const rec = (id: string, m: Record<string, string> = {}): Rec => create(RecordSchema, { id, metadata: m });
const ch = (kind: ChangeKind, id: string, r?: Rec): Change =>
  create(ChangeSchema, { store: "s", kind, id, record: r });
const ids = (p: Page) => p.records.map((r) => r.id);
const page = (isLast: boolean): Page => ({ records: [rec("10"), rec("20"), rec("30")], isLast });

test("update replaces in place", () => {
  const p = applyToPage(page(false), [ch(ChangeKind.UPDATE, "20", rec("20", { a: "1" }))], cmp);
  expect(ids(p)).toEqual(["10", "20", "30"]);
  expect(p.records[1].metadata).toEqual({ a: "1" });
});

test("delete removes; unknown delete is a no-op", () => {
  expect(ids(applyToPage(page(false), [ch(ChangeKind.DELETE, "20")], cmp))).toEqual(["10", "30"]);
  const same = page(false);
  expect(applyToPage(same, [ch(ChangeKind.DELETE, "99")], cmp)).toEqual(same);
});

test("insert inside the range keeps order (numeric)", () => {
  const p = applyToPage(page(false), [ch(ChangeKind.INSERT, "25", rec("25")), ch(ChangeKind.UPSERT, "15", rec("15"))], cmp);
  expect(ids(p)).toEqual(["10", "15", "20", "25", "30"]);
});

test("insert after last: appended on the last page, ignored on a middle page", () => {
  expect(ids(applyToPage(page(true), [ch(ChangeKind.INSERT, "100", rec("100"))], cmp))).toEqual(["10", "20", "30", "100"]);
  expect(ids(applyToPage(page(false), [ch(ChangeKind.INSERT, "100", rec("100"))], cmp))).toEqual(["10", "20", "30"]);
});

test("insert before first is ignored", () => {
  expect(ids(applyToPage(page(true), [ch(ChangeKind.INSERT, "5", rec("5"))], cmp))).toEqual(["10", "20", "30"]);
});

test("update of an unshown record is ignored; upsert of a shown one replaces", () => {
  expect(ids(applyToPage(page(true), [ch(ChangeKind.UPDATE, "99", rec("99"))], cmp))).toEqual(["10", "20", "30"]);
  const p = applyToPage(page(false), [ch(ChangeKind.UPSERT, "10", rec("10", { x: "y" }))], cmp);
  expect(ids(p)).toEqual(["10", "20", "30"]);
  expect(p.records[0].metadata).toEqual({ x: "y" });
});

test("empty last page accepts inserts; empty middle page does not", () => {
  expect(ids(applyToPage({ records: [], isLast: true }, [ch(ChangeKind.INSERT, "1", rec("1"))], cmp))).toEqual(["1"]);
  expect(ids(applyToPage({ records: [], isLast: false }, [ch(ChangeKind.INSERT, "1", rec("1"))], cmp))).toEqual([]);
});
