import cytoscape from "cytoscape";
import { type KeyboardEvent, useEffect, useRef } from "react";
import type { GraphEdge, GraphNode } from "../lib/graph";
import { attachEdgeHandles, isDrawing } from "../lib/cyEdgeHandles";
import { boxOf, firstLayout, forceLayout, LAYING_OUT, moveTo } from "../lib/cyLayout";
import { type Box, edgeWidth, placeNew } from "../lib/graphLayout";

// Graph colours (Global Constraints). Cytoscape styles need literal values, not CSS variables.
const NODE = "#00ADD8";
const SELECTED = "#007D9C";
const NEW = "#00A29C";
const CHANGED = "#FDDD00";
const DELETED = "#CE3262";
const HIGHLIGHT = "#5DC9E2";
const EDGE = "#9ca3af";
const FLASH_MS = 800;

export type EditStatus = "new" | "changed" | "deleted";

export type GraphViewProps = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  highlight?: { nodes: string[]; edges: string[] };
  flash?: string[];
  /** Pending-edit state per node or edge ID, shown as the `new`, `changed` or `deleted` class. */
  status?: Map<string, EditStatus>;
  /** Each change runs a full force layout over all nodes; the caller confirms large graphs first. */
  relayout?: number;
  /** Layout notices for display near the canvas; null clears. */
  onLayoutNotice?: (notice: string | null) => void;
  /** Display only: node taps still select, but there are no edge handles, Delete key, or background and edge taps. */
  readOnly?: boolean;
  onSelect: (id: string) => void;
  /** A tap on empty canvas, in model coordinates. */
  onTapBackground?: (pos: { x: number; y: number }) => void;
  onTapEdge?: (id: string) => void;
  /** A drag from a node's border (its edge handle) dropped on another node. */
  onConnect?: (from: string, to: string) => void;
  /** Each change drops an edge drag in progress. */
  cancel?: number;
  /** Delete or Backspace pressed while the canvas has the focus. */
  onDeleteKey?: () => void;
  /** Positions for nodes added by a click; they are put there instead of being placed. */
  pending?: Map<string, { x: number; y: number }>;
};

/** Positions `added` nodes clear of the others, which stay where they are (dragged ones included). */
function placeAdded(cy: cytoscape.Core, added: string[], edges: GraphEdge[]) {
  const fresh = new Set(added);
  const placed = new Map<string, Box>();
  cy.nodes().forEach((n) => {
    if (!fresh.has(n.id())) placed.set(n.id(), boxOf(n));
  });
  const neighbours = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    if (!fresh.has(a)) return;
    const list = neighbours.get(a);
    if (list) list.push(b);
    else neighbours.set(a, [b]);
  };
  for (const e of edges) {
    link(e.source, e.target);
    link(e.target, e.source);
  }
  const boxes = new Map(added.map((id) => [id, boxOf(cy.getElementById(id))]));
  const pos = placeNew(
    placed,
    added.map((id) => ({ id, neighbours: neighbours.get(id) ?? [], w: boxes.get(id)!.w, h: boxes.get(id)!.h })),
  );
  moveTo(cy, boxes, pos);
}

const STYLE: cytoscape.StylesheetJson = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-size": 10,
      "background-color": NODE,
      "border-width": 1,
      "border-color": NODE,
      "transition-property": "background-color, border-color",
      "transition-duration": 200,
    },
  },
  {
    selector: "node.placeholder",
    style: { "background-color": "#ffffff", "border-style": "dashed", "border-width": 2, "border-color": NODE },
  },
  {
    selector: "edge",
    style: {
      width: "data(width)",
      label: "data(weight)",
      "font-size": 8,
      "line-color": EDGE,
      "curve-style": "bezier",
      "target-arrow-shape": "none",
      "target-arrow-color": EDGE,
    },
  },
  { selector: "edge[?directed]", style: { "target-arrow-shape": "triangle" } },
  { selector: "node.hl", style: { "background-color": HIGHLIGHT, "border-color": HIGHLIGHT } },
  { selector: "edge.hl", style: { "line-color": HIGHLIGHT, "target-arrow-color": HIGHLIGHT } },
  { selector: "node.new", style: { "background-color": NEW, "border-color": NEW } },
  { selector: "edge.new", style: { "line-color": NEW, "target-arrow-color": NEW } },
  { selector: "node.changed", style: { "border-color": CHANGED, "border-width": 4 } },
  { selector: "edge.changed", style: { "line-color": CHANGED, "target-arrow-color": CHANGED } },
  { selector: "node.deleted", style: { "background-color": DELETED, "border-color": DELETED, opacity: 0.4 } },
  { selector: "edge.deleted", style: { "line-color": DELETED, "target-arrow-color": DELETED, opacity: 0.4 } },
  { selector: "node:selected", style: { "border-color": SELECTED, "border-width": 4 } },
  { selector: "edge:selected", style: { "line-color": SELECTED, "target-arrow-color": SELECTED } },
  // Edge handles: a halo on the hovered node, stronger while the pointer is on its border.
  { selector: "node.eh-hover", style: { "underlay-color": HIGHLIGHT, "underlay-padding": 6, "underlay-opacity": 0.3 } },
  { selector: "node.eh-grip, node.eh-source", style: { "underlay-color": HIGHLIGHT, "underlay-padding": 6, "underlay-opacity": 0.7 } },
  { selector: "node.eh-ghost-node", style: { width: 1, height: 1, opacity: 0, label: "" } },
  { selector: "edge.eh-ghost-edge, edge.eh-preview", style: { width: 2, label: "", "line-color": HIGHLIGHT, "target-arrow-color": HIGHLIGHT } },
  { selector: ".flash", style: { "background-color": SELECTED, "border-color": SELECTED, "border-width": 4 } },
];

/** A Cytoscape instance mounted in a div and updated in place; no wrapper package. */
export function GraphView({
  nodes,
  edges,
  highlight,
  flash,
  status,
  relayout,
  onLayoutNotice,
  readOnly = false,
  onSelect,
  onTapBackground,
  onTapEdge,
  onConnect,
  cancel,
  onDeleteKey,
  pending,
}: GraphViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);
  // Cytoscape handlers are bound once; they read the latest callbacks through this ref.
  const handlers = useRef({ onSelect, onTapBackground, onTapEdge, onConnect });
  handlers.current = { onSelect, onTapBackground, onTapEdge, onConnect };
  const edgeHandles = useRef<{ cancel: () => void } | null>(null);
  const lastCancel = useRef(cancel);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const notice = useRef(onLayoutNotice);
  notice.current = onLayoutNotice;
  const lastRelayout = useRef(relayout);

  useEffect(() => {
    const cy = cytoscape({ container: box.current, elements: [], style: STYLE, wheelSensitivity: 0.3 });
    // Cytoscape stops the mousedown default, so a tap focuses the canvas for the Delete key.
    const focus = () => box.current?.focus();
    if (!readOnly) {
      cy.on("tap", (ev) => {
        if (ev.target !== cy) return;
        focus();
        handlers.current.onTapBackground?.({ x: ev.position.x, y: ev.position.y });
      });
      cy.on("tap", "edge", (ev) => {
        focus();
        handlers.current.onTapEdge?.(ev.target.id());
      });
      edgeHandles.current = attachEdgeHandles(cy, (from, to) => handlers.current.onConnect?.(from, to));
    }
    cy.on("tap", "node", (ev) => {
      focus();
      handlers.current.onSelect(ev.target.id());
    });
    cyRef.current = cy;
    return () => {
      cyRef.current = null;
      edgeHandles.current = null;
      cy.destroy();
    };
  }, []);

  useEffect(() => {
    if (cancel === lastCancel.current) return;
    lastCancel.current = cancel;
    edgeHandles.current?.cancel();
  }, [cancel]);

  // Sync data. An empty canvas filling up gets the first-load layout; later additions are
  // placed beside their neighbours without moving anything; updates never run a layout.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const wanted = new Set(nodes.map((n) => n.id));
    const wantedEdges = new Set(edges.map((e) => e.id));
    let min = Infinity;
    let max = -Infinity;
    for (const e of edges) {
      min = Math.min(min, e.weight);
      max = Math.max(max, e.weight);
    }
    let added: string[] = [];
    cy.batch(() => {
      // An edge being drawn keeps the extension's elements until the drag ends.
      cy.edges().forEach((e) => {
        if (!wantedEdges.has(e.id()) && !isDrawing(e)) e.remove();
      });
      cy.nodes().forEach((n) => {
        if (!wanted.has(n.id()) && !isDrawing(n)) n.remove();
      });
      for (const n of nodes) {
        const data = { id: n.id, label: n.label, directed: n.directed };
        if (cy.getElementById(n.id).empty()) {
          cy.add({ group: "nodes", data });
          added.push(n.id);
        } else {
          cy.getElementById(n.id).data(data);
        }
        // A referenced but unloaded record is drawn as a placeholder.
        if (n.loaded) cy.getElementById(n.id).removeClass("placeholder");
        else cy.getElementById(n.id).addClass("placeholder");
      }
      for (const e of edges) {
        const data = {
          id: e.id,
          source: e.source,
          target: e.target,
          weight: e.weight,
          directed: e.directed,
          width: edgeWidth(e.weight, min, max),
        };
        const el = cy.getElementById(e.id);
        if (el.empty()) cy.add({ group: "edges", data });
        else el.data(data);
      }
    });
    // Nodes added by a click go where the user clicked; the rest are laid out or placed.
    const at = pendingRef.current;
    const clicked = added.filter((id) => at?.has(id));
    for (const id of clicked) cy.getElementById(id).position({ ...at!.get(id)! });
    if (clicked.length > 0) added = added.filter((id) => !at!.has(id));
    if (added.length === 0) return;
    if (added.length === cy.nodes().length) {
      const text = firstLayout(cy);
      notice.current?.(text);
    } else placeAdded(cy, added, edges);
  }, [nodes, edges]);

  // Re-layout: a full fcose over all nodes, after the "Laying out…" notice has painted.
  useEffect(() => {
    if (relayout === lastRelayout.current) return;
    lastRelayout.current = relayout;
    const cy = cyRef.current;
    if (!cy || cy.nodes().length === 0) return;
    notice.current?.(LAYING_OUT);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        forceLayout(cy);
        notice.current?.(null);
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [relayout]);

  // Pending-edit status classes.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass("new changed deleted");
    for (const [id, s] of status ?? []) cy.getElementById(id).addClass(s);
  }, [status, nodes, edges]);

  // Highlight.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.elements().removeClass("hl");
    for (const id of [...(highlight?.nodes ?? []), ...(highlight?.edges ?? [])]) cy.getElementById(id).addClass("hl");
  }, [highlight, nodes, edges]);

  // Flash: an 800 ms accent pulse.
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !flash || flash.length === 0) return;
    for (const id of flash) cy.getElementById(id).addClass("flash");
    const t = setTimeout(() => {
      for (const id of flash) cy.getElementById(id).removeClass("flash");
    }, FLASH_MS);
    return () => {
      clearTimeout(t);
      // A newer batch must not leave this batch's nodes stuck in the flash color.
      const live = cyRef.current;
      if (live) for (const id of flash) live.getElementById(id).removeClass("flash");
    };
  }, [flash]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (readOnly || (e.key !== "Delete" && e.key !== "Backspace")) return;
    e.preventDefault();
    onDeleteKey?.();
  };

  return (
    <div
      ref={box}
      className="graph-canvas"
      role="img"
      aria-label="Graph"
      tabIndex={0}
      onKeyDown={onKeyDown}
      style={{ height: 480, border: "1px solid var(--border)", background: "var(--panel)" }}
    />
  );
}
