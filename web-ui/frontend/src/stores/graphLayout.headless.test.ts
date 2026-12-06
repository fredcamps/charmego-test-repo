// @vitest-environment node
import cytoscape from "cytoscape";
import { expect, test } from "vitest";
import { type Box, placeNew } from "../lib/graphLayout";
import { firstLayout } from "./GraphView";

const LARGE = "Large graph: arranged in a grid. Use Re-layout for a force layout (may take a while).";

/** A seeded generator, so a failing graph can be reproduced. */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

function graph(nodes: number, edges: number, seed = 7) {
  const rand = rng(seed);
  const cy = cytoscape({ headless: true, styleEnabled: true });
  cy.add(Array.from({ length: nodes }, (_, i) => ({ group: "nodes" as const, data: { id: `n${i}` } })));
  const els = [];
  for (let i = 0; i < edges; i++) {
    const s = Math.floor(rand() * nodes);
    const t = Math.floor(rand() * nodes);
    if (s !== t) els.push({ group: "edges" as const, data: { id: `e${i}`, source: `n${s}`, target: `n${t}` } });
  }
  cy.add(els);
  return cy;
}

function boxOf(n: cytoscape.NodeSingular): Box {
  const b = n.boundingBox();
  return { x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2, w: b.w, h: b.h };
}

/** Pairs of nodes whose bounding boxes overlap (sweep over x). */
function overlaps(cy: cytoscape.Core): [string, string][] {
  const bs = cy.nodes().map((n) => ({ id: n.id(), ...boxOf(n) }));
  bs.sort((a, b) => a.x - a.w / 2 - (b.x - b.w / 2));
  const out: [string, string][] = [];
  for (let i = 0; i < bs.length; i++)
    for (let j = i + 1; j < bs.length && bs[j].x - bs[j].w / 2 < bs[i].x + bs[i].w / 2; j++)
      if (Math.abs(bs[i].y - bs[j].y) < (bs[i].h + bs[j].h) / 2) out.push([bs[i].id, bs[j].id]);
  return out;
}

test("first load of 300 nodes / 600 edges has no overlaps; 50 nodes added by placeNew keep it so", () => {
  const cy = graph(300, 600);
  expect(firstLayout(cy)).toBeNull();
  expect(overlaps(cy)).toEqual([]);

  const placed = new Map(cy.nodes().map((n) => [n.id(), boxOf(n)]));
  const rand = rng(11);
  const added = Array.from({ length: 50 }, (_, i) => `m${i}`);
  cy.add(added.map((id) => ({ group: "nodes" as const, data: { id } })));
  const links: [string, string][] = added.flatMap((id, i) => (i % 5 === 4 ? [] : [[id, `n${Math.floor(rand() * 300)}`] as [string, string]]));
  cy.add(links.map(([s, t], i) => ({ group: "edges" as const, data: { id: `x${i}`, source: s, target: t } })));
  const fresh = added.map((id) => {
    const b = boxOf(cy.getElementById(id));
    return { id, neighbours: links.filter(([s]) => s === id).map(([, t]) => t), w: b.w, h: b.h };
  });
  const pos = placeNew(placed, fresh);
  for (const [id, p] of pos) cy.getElementById(id).position(p);
  expect(overlaps(cy)).toEqual([]);
});

test("a 1,200-node graph gets a grid layout and the large-graph notice", () => {
  const cy = graph(1200, 1500);
  expect(firstLayout(cy)).toBe(LARGE);
  expect(overlaps(cy)).toEqual([]);
  // a grid: few distinct x and y values
  expect(new Set(cy.nodes().map((n) => Math.round(n.position("x")))).size).toBeLessThan(100);
});
