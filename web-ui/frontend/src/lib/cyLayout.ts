import cytoscape from "cytoscape";
import fcose from "cytoscape-fcose";
import { type Box, FULL_LAYOUT_MAX, separate } from "./graphLayout";

cytoscape.use(fcose);

export const LARGE_GRAPH_NOTICE = "Large graph: arranged in a grid. Use Re-layout for a force layout (may take a while).";
export const LAYING_OUT = "Laying out…";

// fcose ships no types and is not in cytoscape's LayoutOptions union.
const FCOSE = { name: "fcose", randomize: true, nodeSeparation: 75, animate: false, fit: true } as unknown as cytoscape.LayoutOptions;

/**
 * The first-load layout: fcose, fitted, up to FULL_LAYOUT_MAX nodes; a grid above that.
 * Returns the notice to show, or null.
 */
export function firstLayout(cy: cytoscape.Core): string | null {
  if (cy.nodes().length > FULL_LAYOUT_MAX) {
    cy.layout({ name: "grid", fit: true, avoidOverlap: true, animate: false }).run();
    return LARGE_GRAPH_NOTICE;
  }
  forceLayout(cy);
  return null;
}

/** fcose over all nodes, then any overlaps it left are pushed apart, and the view refitted. */
export function forceLayout(cy: cytoscape.Core) {
  cy.layout(FCOSE).run();
  const boxes = new Map<string, Box>();
  cy.nodes().forEach((n) => {
    boxes.set(n.id(), boxOf(n));
  });
  moveTo(cy, boxes, separate(boxes));
  cy.fit();
}

export function boxOf(n: cytoscape.NodeSingular): Box {
  const b = n.boundingBox();
  return { x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2, w: b.w, h: b.h };
}

/** Moves nodes so their boxes (measured as `boxes`) centre on `centres`; a box centre can sit off the node position (labels). */
export function moveTo(cy: cytoscape.Core, boxes: Map<string, Box>, centres: Map<string, { x: number; y: number }>) {
  cy.batch(() => {
    for (const [id, p] of centres) {
      const b = boxes.get(id)!;
      if (p.x === b.x && p.y === b.y) continue;
      const n = cy.getElementById(id);
      const at = n.position();
      n.position({ x: p.x - (b.x - at.x), y: p.y - (b.y - at.y) });
    }
  });
}
