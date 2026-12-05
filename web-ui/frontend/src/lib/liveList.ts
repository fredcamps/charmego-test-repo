import { ChangeKind, type Change, type Record as Rec } from "../gen/charmego/v1/charmego_pb";

export type Page = { records: Rec[]; isLast: boolean };

/**
 * Applies live changes (already filtered to the shown store) to the shown page:
 * updates in place, removes deletes, inserts new records in order when their ID is
 * within [first, last], or after last on the last page. Everything else is ignored.
 */
export function applyToPage(page: Page, changes: Change[], cmp: (a: string, b: string) => number): Page {
  let records = page.records;
  for (const c of changes) {
    if (c.kind === ChangeKind.DELETE) {
      if (records.some((r) => r.id === c.id)) records = records.filter((r) => r.id !== c.id);
      continue;
    }
    const rec = c.record;
    if (!rec) continue;
    const at = records.findIndex((r) => r.id === rec.id);
    if (at >= 0) {
      records = records.map((r, i) => (i === at ? rec : r));
      continue;
    }
    if (c.kind === ChangeKind.UPDATE) continue;
    const first = records[0];
    const last = records[records.length - 1];
    const inRange = first !== undefined && cmp(rec.id, first.id) > 0 && cmp(rec.id, last.id) < 0;
    const afterLast = page.isLast && (last === undefined || cmp(rec.id, last.id) > 0);
    if (!inRange && !afterLast) continue;
    const next = [...records];
    let i = next.findIndex((r) => cmp(r.id, rec.id) > 0);
    if (i < 0) i = next.length;
    next.splice(i, 0, rec);
    records = next;
  }
  return records === page.records ? page : { ...page, records };
}
