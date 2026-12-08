import cytoscape from "cytoscape";
import edgehandles from "cytoscape-edgehandles";

cytoscape.use(edgehandles);

/** The outer share of a node's radius that is its edge handle; a drag inside it moves the node. */
const RIM = 0.4;

/** The parts of the extension's instance used here; it ships no types. */
type Instance = {
  start: (node: cytoscape.NodeSingular) => void;
  stop: () => void;
  unpreview: (node: cytoscape.NodeSingular) => void;
  targetNode: cytoscape.NodeCollection;
};

/** Elements the extension adds while an edge is drawn; they are not the graph's. */
export const isDrawing = (el: cytoscape.SingularElementArgument) => el.hasClass("eh-ghost") || el.hasClass("eh-preview");

/** Whether p (model coordinates) is on n's border, the edge handle. */
function onRim(n: cytoscape.NodeSingular, p: cytoscape.Position) {
  const c = n.position();
  const r = Math.max(n.outerWidth(), n.outerHeight()) / 2;
  return Math.hypot(p.x - c.x, p.y - c.y) >= r * (1 - RIM);
}

/**
 * Edge drawing on cy: hovering a node shows its handle (class `eh-hover`; `eh-grip` on the node,
 * and on the container, while the pointer is on its border). A drag from the border to another
 * node calls onConnect; the extension's own edge is removed, as the real one comes back through
 * the graph data. A drag from the centre still moves the node. cancel() drops a drag in progress,
 * as Esc does.
 */
export function attachEdgeHandles(cy: cytoscape.Core, onConnect: (from: string, to: string) => void) {
  const eh = (cy as unknown as { edgehandles: (o: object) => Instance }).edgehandles({
    snap: true,
    canConnect: (s: cytoscape.NodeSingular, t: cytoscape.NodeSingular) => !s.same(t),
    edgeParams: () => ({}),
  });
  let drawing = false;
  // The node whose border is under the pointer: it does not move while the pointer is there.
  let grip: cytoscape.NodeSingular | null = null;
  const setGrip = (n: cytoscape.NodeSingular | null) => {
    if (grip === n || (grip && n && grip.same(n))) return;
    if (grip) {
      grip.removeClass("eh-grip");
      grip.grabify();
    }
    grip = n;
    if (n) {
      n.addClass("eh-grip");
      n.ungrabify();
    }
    cy.container()?.classList.toggle("eh-grip", n !== null);
  };
  const cancel = () => {
    if (!drawing) return;
    // Stop completes on a previewed target, so the preview goes first.
    if (eh.targetNode.nonempty()) eh.unpreview(eh.targetNode.first());
    eh.stop();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") cancel();
  };

  cy.on("mouseover", "node", (ev) => ev.target.addClass("eh-hover"));
  cy.on("mouseout", "node", (ev) => {
    ev.target.removeClass("eh-hover");
    if (!drawing) setGrip(null);
  });
  cy.on("mousemove", "node", (ev) => {
    if (!drawing) setGrip(onRim(ev.target, ev.position) ? ev.target : null);
  });
  cy.on("tapstart", "node", (ev) => {
    if (grip?.same(ev.target)) eh.start(ev.target);
  });
  cy.on("ehstart", () => {
    drawing = true;
    window.addEventListener("keydown", onKey);
  });
  cy.on("ehstop", () => {
    drawing = false;
    window.removeEventListener("keydown", onKey);
    setGrip(null);
  });
  cy.on("destroy", () => window.removeEventListener("keydown", onKey));
  cy.on("ehcomplete", (ev, source: cytoscape.NodeSingular, target: cytoscape.NodeSingular, added: cytoscape.EdgeCollection) => {
    added.remove();
    // Snapping reaches past the source to a node nearby; dropped on the source, nothing is made.
    const b = source.boundingBox();
    const p = ev.position;
    if (p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2) return;
    onConnect(source.id(), target.id());
  });
  return { cancel };
}
