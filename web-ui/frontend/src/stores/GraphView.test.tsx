import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GraphEdge, GraphNode } from "../lib/graph";
import { GraphView } from "./GraphView";

const state = vi.hoisted(() => ({
  classes: new Map<string, Set<string>>(),
  nodes: new Map<string, { x: number; y: number }>(),
  edges: new Set<string>(),
  layouts: [] as { name: string; ids: string[] }[],
}));

vi.mock("cytoscape", () => {
  const el = (id: string) => ({
    id: () => id,
    empty: () => !state.nodes.has(id) && !state.edges.has(id),
    data: () => undefined,
    remove: () => {
      state.nodes.delete(id);
      state.edges.delete(id);
    },
    addClass: (c: string) => {
      if (!state.classes.has(id)) state.classes.set(id, new Set());
      state.classes.get(id)!.add(c);
    },
    removeClass: (c: string) => state.classes.get(id)?.delete(c),
    position: (p?: { x: number; y: number }) => {
      if (p) state.nodes.set(id, p);
      return state.nodes.get(id);
    },
    boundingBox: () => {
      const { x, y } = state.nodes.get(id)!;
      return { x1: x - 15, x2: x + 15, y1: y - 15, y2: y + 15, w: 30, h: 30 };
    },
  });
  const coll = (ids: string[]) =>
    Object.assign(ids.map(el), {
      removeClass: (cs: string) => ids.forEach((i) => cs.split(" ").forEach((c) => state.classes.get(i)?.delete(c))),
      layout: (o: { name: string }) => ({ run: () => state.layouts.push({ name: o.name, ids }) }),
    });
  const core = () => ({
    batch: (fn: () => void) => fn(),
    nodes: () => coll([...state.nodes.keys()]),
    edges: () => coll([...state.edges]),
    elements: () => coll([...state.nodes.keys(), ...state.edges]),
    getElementById: el,
    add: (d: { group: string; data: { id: string } }) => {
      if (d.group === "nodes") state.nodes.set(d.data.id, { x: 0, y: 0 });
      else state.edges.add(d.data.id);
    },
    layout: (o: { name: string }) => ({ run: () => state.layouts.push({ name: o.name, ids: [...state.nodes.keys()] }) }),
    on: () => undefined,
    fit: () => undefined,
    destroy: () => undefined,
  });
  return { default: Object.assign(core, { use: () => undefined }) };
});

beforeEach(() => {
  vi.useFakeTimers();
  state.classes.clear();
  state.nodes.clear();
  state.edges.clear();
  state.layouts = [];
});
afterEach(() => vi.useRealTimers());

const has = (id: string, c = "flash") => state.classes.get(id)?.has(c) ?? false;
const node = (id: string): GraphNode => ({ id, label: id, loaded: true, directed: false });
const edge = (s: string, t: string): GraphEdge => ({ id: `${s}-${t}`, source: s, target: t, weight: 1, directed: false });
const base = { onSelect: () => undefined };
const status = (e: [string, "new" | "changed" | "deleted"][]) => new Map(e);

test("a second flash batch within 800 ms clears the first batch's flash class", () => {
  const props = { nodes: [], edges: [], onSelect: () => undefined };
  const { rerender } = render(<GraphView {...props} flash={["a"]} />);
  expect(has("a")).toBe(true);
  act(() => vi.advanceTimersByTime(300));
  rerender(<GraphView {...props} flash={["b"]} />);
  expect(has("a")).toBe(false);
  expect(has("b")).toBe(true);
  act(() => vi.advanceTimersByTime(800));
  expect(has("b")).toBe(false);
});

test("a second data update does not run a layout", () => {
  const { rerender } = render(<GraphView {...base} nodes={[node("a"), node("b")]} edges={[edge("a", "b")]} />);
  expect(state.layouts.map((l) => l.name)).toEqual(["fcose"]);
  state.nodes.set("a", { x: 100, y: 100 });
  state.nodes.set("b", { x: 200, y: 100 });
  rerender(<GraphView {...base} nodes={[node("a"), node("b"), node("c")]} edges={[edge("a", "b"), edge("c", "a")]} />);
  expect(state.layouts).toHaveLength(1);
  // c is placed beside its neighbour a, clear of a and b
  const c = state.nodes.get("c")!;
  expect(Math.abs(c.x - 100) >= 30 || Math.abs(c.y - 100) >= 30).toBe(true);
  expect(Math.abs(c.x - 200) >= 30 || Math.abs(c.y - 100) >= 30).toBe(true);
  expect(Math.hypot(c.x - 100, c.y - 100)).toBeLessThan(150);
});

test("relayout increments run fcose over all nodes", () => {
  const notice = vi.fn();
  const props = { ...base, nodes: [node("a"), node("b"), node("c")], edges: [edge("a", "b")], onLayoutNotice: notice };
  const { rerender } = render(<GraphView {...props} relayout={0} />);
  expect(state.layouts).toHaveLength(1);
  notice.mockClear();
  rerender(<GraphView {...props} relayout={1} />);
  expect(notice).toHaveBeenLastCalledWith("Laying out…");
  act(() => vi.advanceTimersByTime(100));
  expect(state.layouts).toHaveLength(2);
  expect(state.layouts[1]).toEqual({ name: "fcose", ids: ["a", "b", "c"] });
  expect(notice).toHaveBeenLastCalledWith(null);
  // same value again: nothing runs
  rerender(<GraphView {...props} relayout={1} />);
  act(() => vi.advanceTimersByTime(100));
  expect(state.layouts).toHaveLength(2);
});

test("status classes are applied and removed", () => {
  const props = { ...base, nodes: [node("a"), node("b"), node("c")], edges: [edge("a", "b")] };
  const { rerender } = render(
    <GraphView
      {...props}
      status={status([
        ["a", "new"],
        ["b", "changed"],
        ["a-b", "deleted"],
      ])}
    />,
  );
  expect(has("a", "new")).toBe(true);
  expect(has("b", "changed")).toBe(true);
  expect(has("a-b", "deleted")).toBe(true);
  rerender(<GraphView {...props} status={status([["c", "deleted"]])} />);
  expect(has("a", "new")).toBe(false);
  expect(has("b", "changed")).toBe(false);
  expect(has("a-b", "deleted")).toBe(false);
  expect(has("c", "deleted")).toBe(true);
  rerender(<GraphView {...props} />);
  expect(has("c", "deleted")).toBe(false);
});
