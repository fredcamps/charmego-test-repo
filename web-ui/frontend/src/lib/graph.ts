import type { Record as Rec } from "../gen/charmego/v1/charmego_pb";

export type GraphEdge = { id: string; source: string; target: string; weight: number; directed: boolean };

export type GraphTraits = {
  nodes: number;
  directedNodes: number;
  undirectedNodes: number;
  directedEdges: number;
  undirectedEdges: number;
  minWeight: number | null;
  maxWeight: number | null;
  meanWeight: number | null;
  sampled: boolean;
  total: number;
};

/**
 * The edges among loaded records. Both ends loaded: one undirected edge when both nodes are
 * undirected, else directed source to target. Target not loaded: undirected when the source is
 * undirected, else directed.
 */
export function edgesOf(records: Rec[]): GraphEdge[] {
  const byId = new Map(records.map((r) => [r.id, r]));
  const out = new Map<string, GraphEdge>();
  for (const r of records) {
    for (const e of r.edges) {
      const target = byId.get(e.to);
      const undirected = !r.directed && (target === undefined || !target.directed);
      let id: string;
      if (undirected) {
        const [a, b] = r.id <= e.to ? [r.id, e.to] : [e.to, r.id];
        id = `u\u0000${a}\u0000${b}`;
      } else {
        id = `d\u0000${r.id}\u0000${e.to}`;
      }
      if (!out.has(id)) out.set(id, { id, source: r.id, target: e.to, weight: e.weight, directed: !undirected });
    }
  }
  return [...out.values()];
}

/** Summary of the loaded records of a graph store; total is the store's record count. */
export function graphTraits(records: Rec[], total: number): GraphTraits {
  const edges = edgesOf(records);
  const directedNodes = records.filter((r) => r.directed).length;
  const directedEdges = edges.filter((e) => e.directed).length;
  let min: number | null = null;
  let max: number | null = null;
  let sum = 0;
  for (const e of edges) {
    if (min === null || e.weight < min) min = e.weight;
    if (max === null || e.weight > max) max = e.weight;
    sum += e.weight;
  }
  return {
    nodes: records.length,
    directedNodes,
    undirectedNodes: records.length - directedNodes,
    directedEdges,
    undirectedEdges: edges.length - directedEdges,
    minWeight: min,
    maxWeight: max,
    meanWeight: edges.length > 0 ? sum / edges.length : null,
    sampled: total > records.length,
    total,
  };
}
