import { expect, test } from "vitest";
import { type Box, placeNew, separate } from "./graphLayout";

const overlaps = (a: Box, b: Box) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;

/** Every pair of boxes, placed and fresh, that overlap. */
function overlapping(placed: Map<string, Box>, fresh: Map<string, Box>): [string, string][] {
  const out: [string, string][] = [];
  const all = [...placed, ...fresh];
  for (const [id, b] of fresh)
    for (const [other, o] of all) if (other !== id && overlaps(b, o) && !(fresh.has(other) && other < id)) out.push([id, other]);
  return out;
}

const boxes = (pos: Map<string, { x: number; y: number }>, w = 30, h = 30) =>
  new Map([...pos].map(([id, p]) => [id, { ...p, w, h }]));

test("places a node next to its placed neighbour without overlap", () => {
  const placed = new Map<string, Box>([["a", { x: 100, y: 100, w: 30, h: 30 }]]);
  const pos = placeNew(placed, [{ id: "n", neighbours: ["a"], w: 30, h: 30 }]);
  const n = { ...pos.get("n")!, w: 30, h: 30 };
  expect(overlaps(n, placed.get("a")!)).toBe(false);
  // next to it: within two steps of w + gap
  expect(Math.hypot(n.x - 100, n.y - 100)).toBeLessThanOrEqual(2 * (30 + 12) * Math.SQRT2);
});

test("nodes without placed neighbours go in a grid right of the placed box", () => {
  const placed = new Map<string, Box>([
    ["a", { x: 0, y: 0, w: 30, h: 30 }],
    ["b", { x: 200, y: 100, w: 30, h: 30 }],
  ]);
  const pos = placeNew(placed, [
    { id: "p", neighbours: [], w: 30, h: 30 },
    { id: "q", neighbours: ["zzz"], w: 30, h: 30 },
  ]);
  for (const id of ["p", "q"]) {
    const p = pos.get(id)!;
    expect(p.x - 15).toBeGreaterThan(215); // right of the placed bounding box
    expect(p.y).toBeGreaterThanOrEqual(-15);
  }
  expect(overlapping(placed, boxes(pos))).toEqual([]);
});

test("never moves placed nodes", () => {
  const placed = new Map<string, Box>([
    ["a", { x: 0, y: 0, w: 30, h: 30 }],
    ["b", { x: 40, y: 0, w: 30, h: 30 }],
  ]);
  const before = structuredClone([...placed]);
  const pos = placeNew(placed, [{ id: "n", neighbours: ["a", "b"], w: 30, h: 30 }]);
  expect([...placed]).toEqual(before);
  expect([...pos.keys()]).toEqual(["n"]);
});

test("fresh nodes do not overlap each other", () => {
  const placed = new Map<string, Box>([["a", { x: 0, y: 0, w: 30, h: 30 }]]);
  const fresh = Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, neighbours: ["a"], w: 20 + (i % 3) * 10, h: 30 }));
  const pos = placeNew(placed, fresh);
  const placedFresh = new Map(fresh.map((f) => [f.id, { ...pos.get(f.id)!, w: f.w, h: f.h }]));
  expect(placedFresh.size).toBe(40);
  expect(overlapping(placed, placedFresh)).toEqual([]);
});

test("500 new nodes on a 5,000-node canvas: no overlaps and under 100 ms", () => {
  const placed = new Map<string, Box>();
  for (let i = 0; i < 5000; i++) placed.set(`p${i}`, { x: (i % 70) * 45, y: Math.floor(i / 70) * 45, w: 30, h: 30 });
  const fresh = Array.from({ length: 500 }, (_, i) => ({
    id: `n${i}`,
    neighbours: i % 2 === 0 ? [`p${(i * 37) % 5000}`, `p${(i * 91) % 5000}`] : i % 3 === 0 ? [`n${i - 1}`] : [],
    w: 30,
    h: 30,
  }));
  const t0 = performance.now();
  const pos = placeNew(placed, fresh);
  const ms = performance.now() - t0;
  expect(pos.size).toBe(500);
  expect(overlapping(placed, boxes(pos))).toEqual([]);
  expect(ms).toBeLessThan(100);
});

test("separate removes overlaps and leaves boxes that are already clear in place", () => {
  const input = new Map<string, Box>([
    ["a", { x: 0, y: 0, w: 30, h: 30 }],
    ["b", { x: 5, y: 5, w: 30, h: 30 }],
    ["c", { x: 10, y: -5, w: 30, h: 30 }],
    ["far", { x: 500, y: 500, w: 30, h: 30 }],
  ]);
  const pos = separate(input);
  expect(pos.get("far")).toEqual({ x: 500, y: 500 });
  const out = boxes(pos);
  const ids = [...out.keys()];
  for (const i of ids) for (const j of ids) if (i < j) expect(overlaps(out.get(i)!, out.get(j)!)).toBe(false);
});
