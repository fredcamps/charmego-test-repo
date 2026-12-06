/** A node's box on the canvas; x, y are its centre. */
export type Box = { x: number; y: number; w: number; h: number };

/** Above this many nodes the first load gets a grid instead of a force layout. */
export const FULL_LAYOUT_MAX = 1000;

const DEFAULT_GAP = 12;

/**
 * Positions for `fresh` nodes only; `placed` never moves. Each fresh node starts at the centre
 * of its placed neighbours (fresh nodes placed earlier count), else at the next cell of a grid
 * to the right of the placed bounding box, then moves outward along a square spiral in steps of
 * its size + gap until it is at least `gap` clear of every other box.
 */
export function placeNew(
  placed: Map<string, Box>,
  fresh: { id: string; neighbours: string[]; w: number; h: number }[],
  gap = DEFAULT_GAP,
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (fresh.length === 0) return out;

  let largest = 0;
  let right = -Infinity;
  let top = Infinity;
  for (const b of placed.values()) {
    largest = Math.max(largest, b.w, b.h);
    right = Math.max(right, b.x + b.w / 2);
    top = Math.min(top, b.y - b.h / 2);
  }
  for (const f of fresh) largest = Math.max(largest, f.w, f.h);
  if (placed.size === 0) right = top = 0;

  const cell = largest + gap;
  const hash = new SpatialHash(cell);
  for (const b of placed.values()) hash.insert(b);
  const at = new Map<string, Box>(placed);

  const rows = Math.max(1, Math.ceil(Math.sqrt(fresh.length)));
  let gridNext = 0;
  const gridStart = right + gap;

  for (const f of fresh) {
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const n of f.neighbours) {
      const b = at.get(n);
      if (b && n !== f.id) {
        sx += b.x;
        sy += b.y;
        count++;
      }
    }
    let x: number;
    let y: number;
    if (count > 0) {
      x = sx / count;
      y = sy / count;
    } else {
      const col = Math.floor(gridNext / rows);
      const row = gridNext % rows;
      gridNext++;
      x = gridStart + col * cell + cell / 2;
      y = top + row * cell + cell / 2;
    }
    const box = nudge(hash, { x, y, w: f.w, h: f.h }, gap);
    hash.insert(box);
    at.set(f.id, box);
    out.set(f.id, { x: box.x, y: box.y });
  }
  return out;
}

/**
 * Removes overlaps from a finished layout. Boxes are taken from the centre outward; each keeps
 * its spot when it is `gap` clear of those already kept, else moves along the same spiral as
 * placeNew. Returns a centre for every box.
 */
export function separate(boxes: Map<string, Box>, gap = DEFAULT_GAP): Map<string, { x: number; y: number }> {
  let largest = 0;
  let cx = 0;
  let cy = 0;
  for (const b of boxes.values()) {
    largest = Math.max(largest, b.w, b.h);
    cx += b.x / boxes.size;
    cy += b.y / boxes.size;
  }
  const hash = new SpatialHash(largest + gap);
  const order = [...boxes].sort(([, a], [, b]) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
  const out = new Map<string, { x: number; y: number }>();
  for (const [id, b] of order) {
    const at = nudge(hash, b, gap);
    hash.insert(at);
    out.set(id, { x: at.x, y: at.y });
  }
  return out;
}

/** The first free spot on a square spiral around `b`, ring by ring. */
function nudge(hash: SpatialHash, b: Box, gap: number): Box {
  const { x, y, w, h } = b;
  if (!hash.hits(x, y, w, h, gap)) return b;
  const step = Math.max(w, h) + gap;
  for (let r = 1; ; r++) {
    // The four sides of ring r, walked together; corners are checked twice, which is harmless.
    for (let i = -r; i <= r; i++) {
      if (!hash.hits(x + i * step, y - r * step, w, h, gap)) return { x: x + i * step, y: y - r * step, w, h };
      if (!hash.hits(x + r * step, y + i * step, w, h, gap)) return { x: x + r * step, y: y + i * step, w, h };
      if (!hash.hits(x - i * step, y + r * step, w, h, gap)) return { x: x - i * step, y: y + r * step, w, h };
      if (!hash.hits(x - r * step, y - i * step, w, h, gap)) return { x: x - r * step, y: y - i * step, w, h };
    }
  }
}

// Cell (i, j) is keyed i * KEY + j; unique while |j| < KEY / 2, far beyond any canvas.
const KEY = 4194304;

/** A uniform grid of buckets; each box is stored in every cell it covers. */
class SpatialHash {
  private cells = new Map<number, Box[]>();
  constructor(private size: number) {}

  insert(b: Box) {
    const s = this.size;
    const i1 = Math.floor((b.x + b.w / 2) / s);
    const j1 = Math.floor((b.y + b.h / 2) / s);
    for (let i = Math.floor((b.x - b.w / 2) / s); i <= i1; i++)
      for (let j = Math.floor((b.y - b.h / 2) / s); j <= j1; j++) {
        const list = this.cells.get(i * KEY + j);
        if (list) list.push(b);
        else this.cells.set(i * KEY + j, [b]);
      }
  }

  /** Whether any stored box comes closer than `gap` to the box at (x, y) sized w × h. */
  hits(x: number, y: number, w: number, h: number, gap: number): boolean {
    const s = this.size;
    const i1 = Math.floor((x + w / 2 + gap) / s);
    const j1 = Math.floor((y + h / 2 + gap) / s);
    for (let i = Math.floor((x - w / 2 - gap) / s); i <= i1; i++)
      for (let j = Math.floor((y - h / 2 - gap) / s); j <= j1; j++) {
        const list = this.cells.get(i * KEY + j);
        if (!list) continue;
        for (const o of list) if (Math.abs(o.x - x) < (o.w + w) / 2 + gap && Math.abs(o.y - y) < (o.h + h) / 2 + gap) return true;
      }
    return false;
  }
}

const MIN_EDGE_WIDTH = 1;
const MAX_EDGE_WIDTH = 6;

/** Edge width in px: linear from MIN_EDGE_WIDTH at the lowest weight to MAX_EDGE_WIDTH at the highest. */
export function edgeWidth(weight: number, min: number, max: number): number {
  if (!(max > min)) return (MIN_EDGE_WIDTH + MAX_EDGE_WIDTH) / 2;
  return MIN_EDGE_WIDTH + ((weight - min) / (max - min)) * (MAX_EDGE_WIDTH - MIN_EDGE_WIDTH);
}
