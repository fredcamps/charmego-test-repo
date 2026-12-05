import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GraphView } from "./GraphView";

const state = vi.hoisted(() => ({ classes: new Map<string, Set<string>>() }));

vi.mock("cytoscape", () => {
  const el = (id: string) => ({
    id: () => id,
    empty: () => false,
    data: () => undefined,
    remove: () => undefined,
    addClass: (c: string) => {
      if (!state.classes.has(id)) state.classes.set(id, new Set());
      state.classes.get(id)!.add(c);
    },
    removeClass: (c: string) => state.classes.get(id)?.delete(c),
  });
  const coll = () => Object.assign([], { forEach: () => undefined, removeClass: () => undefined, filter: () => coll() });
  return {
    default: () => ({
      batch: (fn: () => void) => fn(),
      nodes: coll,
      edges: coll,
      elements: coll,
      getElementById: el,
      add: () => undefined,
      on: () => undefined,
      destroy: () => undefined,
    }),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  state.classes.clear();
});
afterEach(() => vi.useRealTimers());

const has = (id: string) => state.classes.get(id)?.has("flash") ?? false;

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
