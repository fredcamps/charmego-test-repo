import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GraphEdge, GraphNode } from "../lib/graph";
import { GraphView } from "./GraphView";

const state = vi.hoisted(() => ({
  classes: new Map<string, Set<string>>(),
  nodes: new Map<string, { x: number; y: number }>(),
  edges: new Set<string>(),
  layouts: [] as { name: string; ids: string[] }[],
  core: null as unknown,
  handlers: new Map<string, (...args: unknown[]) => void>(),
  ungrabbed: new Set<string>(),
  // The edgehandles instance: its options and the calls made on it.
  eh: null as null | { options: Record<string, unknown>; calls: string[]; active: boolean },
}));

vi.mock("cytoscape", () => {
  const el = (id: string) => ({
    id: () => id,
    same: (o: { id: () => string }) => o.id() === id,
    outerWidth: () => 30,
    outerHeight: () => 30,
    grabify: () => state.ungrabbed.delete(id),
    ungrabify: () => state.ungrabbed.add(id),
    hasClass: (c: string) => state.classes.get(id)?.has(c) ?? false,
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
    // on(event, handler) or on(event, selector, handler)
    on: (...args: unknown[]) => {
      state.handlers.set(args.slice(0, -1).join(" "), args[args.length - 1] as (...a: unknown[]) => void);
    },
    container: () => null,
    edgehandles: (options: Record<string, unknown>) => {
      const eh = { options, calls: [] as string[], active: false };
      state.eh = eh;
      return {
        start: (n: { id: () => string }) => {
          eh.calls.push(`start ${n.id()}`);
          eh.active = true;
        },
        stop: () => {
          eh.calls.push("stop");
          eh.active = false;
        },
        targetNode: { nonempty: () => false },
        unpreview: () => undefined,
        destroy: () => eh.calls.push("destroy"),
      };
    },
    fit: () => undefined,
    destroy: () => undefined,
  });
  const make = () => {
    state.core = core();
    return state.core;
  };
  return { default: Object.assign(make, { use: () => undefined }) };
});

beforeEach(() => {
  vi.useFakeTimers();
  state.classes.clear();
  state.nodes.clear();
  state.edges.clear();
  state.layouts = [];
  state.handlers.clear();
  state.ungrabbed.clear();
  state.eh = null;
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

test("a node added by a click goes to its pending position without a layout", () => {
  const { rerender } = render(<GraphView {...base} nodes={[node("a")]} edges={[]} />);
  expect(state.layouts).toHaveLength(1);
  const pending = new Map([["n", { x: 40, y: 50 }]]);
  rerender(<GraphView {...base} nodes={[node("a"), node("n")]} edges={[]} pending={pending} />);
  expect(state.nodes.get("n")).toEqual({ x: 40, y: 50 });
  expect(state.layouts).toHaveLength(1);
});

test("the first node of an empty canvas added by a click gets no layout", () => {
  render(<GraphView {...base} nodes={[node("n")]} edges={[]} pending={new Map([["n", { x: 5, y: 6 }]])} />);
  expect(state.nodes.get("n")).toEqual({ x: 5, y: 6 });
  expect(state.layouts).toHaveLength(0);
});

test("taps go to the node, edge and background callbacks", () => {
  const onSelect = vi.fn();
  const onTapEdge = vi.fn();
  const onTapBackground = vi.fn();
  render(<GraphView nodes={[]} edges={[]} onSelect={onSelect} onTapEdge={onTapEdge} onTapBackground={onTapBackground} />);
  const target = (id: string) => ({ id: () => id });
  state.handlers.get("tap node")!({ target: target("a") });
  state.handlers.get("tap edge")!({ target: target("e") });
  state.handlers.get("tap")!({ target: target("a"), position: { x: 1, y: 2 } });
  expect(onTapBackground).not.toHaveBeenCalled();
  state.handlers.get("tap")!({ target: state.core, position: { x: 1, y: 2 } });
  expect(onSelect).toHaveBeenCalledWith("a");
  expect(onTapEdge).toHaveBeenCalledWith("e");
  expect(onTapBackground).toHaveBeenCalledWith({ x: 1, y: 2 });
});

test("Delete and Backspace on the canvas delete, except read-only", () => {
  const onDeleteKey = vi.fn();
  const { unmount } = render(<GraphView {...base} nodes={[]} edges={[]} onDeleteKey={onDeleteKey} />);
  const canvas = screen.getByRole("img", { name: "Graph" });
  fireEvent.keyDown(canvas, { key: "Delete" });
  fireEvent.keyDown(canvas, { key: "Backspace" });
  fireEvent.keyDown(canvas, { key: "a" });
  expect(onDeleteKey).toHaveBeenCalledTimes(2);
  unmount();
  render(<GraphView {...base} nodes={[]} edges={[]} onDeleteKey={onDeleteKey} readOnly />);
  fireEvent.keyDown(screen.getByRole("img", { name: "Graph" }), { key: "Delete" });
  expect(onDeleteKey).toHaveBeenCalledTimes(2);
});

const at = (id: string) => ({ id: () => id });
/** The fake core's element for id, as handlers receive it. */
const elOf = (id: string) => (state.core as { getElementById: (i: string) => unknown }).getElementById(id);
const fire = (key: string, ...args: unknown[]) => act(() => state.handlers.get(key)!(...args));

test("edgehandles complete calls onConnect", () => {
  const onConnect = vi.fn();
  render(<GraphView {...base} nodes={[node("a"), node("b")]} edges={[]} onConnect={onConnect} />);
  const o = state.eh!.options as {
    snap: boolean;
    canConnect: (s: unknown, t: unknown) => boolean;
    edgeParams: (s: unknown, t: unknown) => unknown;
  };
  expect(o.snap).toBe(true);
  expect(o.canConnect(elOf("a"), at("a"))).toBe(false);
  expect(o.canConnect(elOf("a"), at("b"))).toBe(true);
  expect(o.edgeParams(at("a"), at("b"))).toEqual({});
  // The extension's temporary edge is removed; the real edge comes back through props.
  state.nodes.set("a", { x: 0, y: 0 });
  const temp = { remove: vi.fn() };
  fire("ehcomplete", { position: { x: 100, y: 0 } }, elOf("a"), at("b"), temp);
  expect(temp.remove).toHaveBeenCalled();
  expect(onConnect).toHaveBeenCalledWith("a", "b");
  // Released over the source, snapping found a neighbour: no edge.
  onConnect.mockClear();
  fire("ehcomplete", { position: { x: 5, y: 0 } }, elOf("a"), at("b"), { remove: vi.fn() });
  expect(onConnect).not.toHaveBeenCalled();
});

test("readOnly disables edgehandles", () => {
  render(<GraphView {...base} nodes={[node("a"), node("b")]} edges={[]} onConnect={vi.fn()} readOnly />);
  expect(state.eh).toBeNull();
  expect(state.handlers.has("ehcomplete")).toBe(false);
  expect(state.handlers.has("tapstart node")).toBe(false);
});

test("a node drag without the handle does not call onConnect", () => {
  const onConnect = vi.fn();
  render(<GraphView {...base} nodes={[node("a"), node("b")]} edges={[]} onConnect={onConnect} />);
  state.nodes.set("a", { x: 100, y: 100 });
  const a = elOf("a");
  // Hovering a node shows its handle.
  fire("mouseover node", { target: a, position: { x: 100, y: 100 } });
  expect(has("a", "eh-hover")).toBe(true);
  // The centre moves the node: no edge gesture starts.
  fire("mousemove node", { target: a, position: { x: 101, y: 100 } });
  fire("tapstart node", { target: a, position: { x: 101, y: 100 } });
  expect(state.eh!.calls).toEqual([]);
  expect(state.ungrabbed.has("a")).toBe(false);
  // The border is the handle: the node does not move and the edge gesture starts.
  fire("mousemove node", { target: a, position: { x: 114, y: 100 } });
  expect(state.ungrabbed.has("a")).toBe(true);
  expect(has("a", "eh-grip")).toBe(true);
  fire("tapstart node", { target: a, position: { x: 114, y: 100 } });
  expect(state.eh!.calls).toEqual(["start a"]);
  // Leaving the border lets the node move again.
  fire("ehstop", {}, a);
  fire("mousemove node", { target: a, position: { x: 100, y: 100 } });
  expect(state.ungrabbed.has("a")).toBe(false);
  fire("mouseout node", { target: a, position: { x: 200, y: 200 } });
  expect(has("a", "eh-hover")).toBe(false);
  expect(onConnect).not.toHaveBeenCalled();
});

test("cancel and Esc stop an edge drag", () => {
  const props = { ...base, nodes: [node("a"), node("b")], edges: [], onConnect: vi.fn() };
  const { rerender } = render(<GraphView {...props} cancel={0} />);
  state.nodes.set("a", { x: 100, y: 100 });
  const a = elOf("a");
  const start = () => {
    fire("mousemove node", { target: a, position: { x: 114, y: 100 } });
    fire("tapstart node", { target: a, position: { x: 114, y: 100 } });
    fire("ehstart", {}, a);
  };
  start();
  rerender(<GraphView {...props} cancel={1} />);
  expect(state.eh!.calls).toEqual(["start a", "stop"]);
  fire("ehstop", {}, a);
  start();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(state.eh!.calls).toEqual(["start a", "stop", "start a", "stop"]);
  expect(props.onConnect).not.toHaveBeenCalled();
});
