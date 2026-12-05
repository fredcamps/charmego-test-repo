import cytoscape from "cytoscape";
import { useEffect, useRef } from "react";
import type { GraphEdge, GraphNode } from "../lib/graph";

const ACCENT = "#2563eb";
const FLASH_MS = 800;
const MIN_WIDTH = 1;
const MAX_WIDTH = 6;

export type GraphViewProps = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  highlight?: { nodes: string[]; edges: string[] };
  flash?: string[];
  onSelect: (id: string) => void;
};

/** Edge width in px: linear from MIN_WIDTH at the lowest weight to MAX_WIDTH at the highest. */
export function edgeWidth(weight: number, min: number, max: number): number {
  if (!(max > min)) return (MIN_WIDTH + MAX_WIDTH) / 2;
  return MIN_WIDTH + ((weight - min) / (max - min)) * (MAX_WIDTH - MIN_WIDTH);
}

const STYLE: cytoscape.StylesheetJson = [
  {
    selector: "node",
    style: {
      label: "data(label)",
      "font-size": 10,
      "background-color": "#6b7280",
      "border-width": 1,
      "border-color": "#6b7280",
      "transition-property": "background-color, border-color",
      "transition-duration": 200,
    },
  },
  {
    selector: "node[?placeholder]",
    style: { "background-color": "#ffffff", "border-style": "dashed", "border-color": "#6b7280" },
  },
  {
    selector: "edge",
    style: {
      width: "data(width)",
      label: "data(weight)",
      "font-size": 8,
      "line-color": "#9ca3af",
      "curve-style": "bezier",
      "target-arrow-shape": "none",
      "target-arrow-color": "#9ca3af",
    },
  },
  { selector: "edge[?directed]", style: { "target-arrow-shape": "triangle" } },
  { selector: ".hl", style: { "background-color": ACCENT, "border-color": ACCENT, "line-color": ACCENT, "target-arrow-color": ACCENT } },
  { selector: ".flash", style: { "background-color": ACCENT, "border-color": ACCENT, "border-width": 4 } },
];

/** A Cytoscape instance mounted in a div and updated in place; no wrapper package. */
export function GraphView({ nodes, edges, highlight, flash, onSelect }: GraphViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => {
    const cy = cytoscape({ container: box.current, elements: [], style: STYLE, wheelSensitivity: 0.3 });
    cy.on("tap", "node", (ev) => select.current(ev.target.id()));
    cyRef.current = cy;
    return () => {
      cyRef.current = null;
      cy.destroy();
    };
  }, []);

  // Sync data. Layout runs for nodes that are new only; existing positions stay.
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
    const added: string[] = [];
    cy.batch(() => {
      cy.edges().forEach((e) => {
        if (!wantedEdges.has(e.id())) e.remove();
      });
      cy.nodes().forEach((n) => {
        if (!wanted.has(n.id())) n.remove();
      });
      for (const n of nodes) {
        const data = { id: n.id, label: n.label, placeholder: !n.loaded, directed: n.directed };
        const el = cy.getElementById(n.id);
        if (el.empty()) {
          cy.add({ group: "nodes", data });
          added.push(n.id);
        } else {
          el.data(data);
        }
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
    if (added.length > 0) {
      const fresh = new Set(added);
      cy.nodes()
        .filter((n) => fresh.has(n.id()))
        .layout({ name: "cose", animate: false, fit: added.length === wanted.size })
        .run();
    }
  }, [nodes, edges]);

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

  return <div ref={box} className="graph-canvas" role="img" aria-label="Graph" style={{ height: 480, border: "1px solid var(--border)", background: "var(--panel)" }} />;
}
