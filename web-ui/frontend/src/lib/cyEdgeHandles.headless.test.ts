// Headless Cytoscape; the default jsdom environment supplies the window the extension listens on.
import cytoscape from "cytoscape";
import { expect, test, vi } from "vitest";
import { firstLayout } from "./cyLayout";
import { attachEdgeHandles } from "./cyEdgeHandles";

function graph() {
  const cy = cytoscape({ headless: true, styleEnabled: true });
  cy.add([
    { group: "nodes", data: { id: "a" } },
    { group: "nodes", data: { id: "b" } },
    { group: "nodes", data: { id: "c" } },
  ]);
  return cy;
}

/** A drag from the border of from to the centre of to, as Cytoscape reports it. */
function drag(cy: cytoscape.Core, from: string, to: { x: number; y: number }) {
  const n = cy.getElementById(from);
  const rim = { x: n.position("x") + n.outerWidth() / 2 - 1, y: n.position("y") };
  n.emit({ type: "mousemove", position: rim } as unknown as string);
  n.emit({ type: "tapstart", position: rim } as unknown as string);
  cy.emit({ type: "tapdrag", position: to } as unknown as string);
  cy.emit({ type: "tapend", position: to } as unknown as string);
}

test("edge handles initialise next to fcose and a border drag connects two nodes", () => {
  const cy = graph();
  expect(firstLayout(cy)).toBeNull();
  const onConnect = vi.fn();
  attachEdgeHandles(cy, onConnect);
  const edges = cy.edges().length;
  drag(cy, "a", cy.getElementById("b").position());
  expect(onConnect).toHaveBeenCalledWith("a", "b");
  // The extension's own edge is gone; the real one comes back through props.
  expect(cy.edges().length).toBe(edges);
  expect(cy.nodes().map((n) => n.id())).toEqual(["a", "b", "c"]);
});

test("a drag dropped on blank canvas or on the source connects nothing", () => {
  const cy = graph();
  firstLayout(cy);
  const onConnect = vi.fn();
  attachEdgeHandles(cy, onConnect);
  drag(cy, "a", { x: 1e6, y: 1e6 });
  drag(cy, "a", cy.getElementById("a").position());
  expect(onConnect).not.toHaveBeenCalled();
  expect(cy.edges().length).toBe(0);
  expect(cy.nodes().length).toBe(3);
});

test("a drag from a node's centre moves it and connects nothing", () => {
  const cy = graph();
  firstLayout(cy);
  const onConnect = vi.fn();
  attachEdgeHandles(cy, onConnect);
  const a = cy.getElementById("a");
  a.emit({ type: "mousemove", position: a.position() } as unknown as string);
  a.emit({ type: "tapstart", position: a.position() } as unknown as string);
  cy.emit({ type: "tapdrag", position: cy.getElementById("b").position() } as unknown as string);
  cy.emit({ type: "tapend", position: cy.getElementById("b").position() } as unknown as string);
  expect(onConnect).not.toHaveBeenCalled();
  expect(a.grabbable()).toBe(true);
});
