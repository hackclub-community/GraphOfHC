import type { CSRView } from "./types";
import { Graph, leiden } from "leiden-ts";

export interface LeidenConfig {
  resolution?: number;
  seed?: number;
}

export interface LeidenResult {
  communityOf: number[];
  communityCount: number;
  modularity: number;
}

export function detectCommunities(
  csr: CSRView,
  config: LeidenConfig = {}
): LeidenResult {
  const { offsets, neighbors: targets, weights } = csr;
  const nodeCount = offsets.length - 1;

  // Leiden expects an undirected edge list. Canonicalize pairs and keep the
  // strongest weight so reciprocal CSR entries are not double-counted, while
  // directed/asymmetric entries are still included once.
  const pairWeights = new Map<number, number>();
  for (let u = 0; u < nodeCount; u++) {
    for (let i = offsets[u]; i < offsets[u + 1]; i++) {
      const v = targets[i];
      if (v === u || v < 0 || v >= nodeCount) continue;
      const rawWeight = weights[i];
      if (!(rawWeight > 0) || !Number.isFinite(rawWeight)) continue;
      const a = u < v ? u : v;
      const b = u < v ? v : u;
      const key = a * nodeCount + b;
      const previous = pairWeights.get(key);
      if (previous === undefined || rawWeight > previous) {
        pairWeights.set(key, rawWeight);
      }
    }
  }

  const edges: [number, number, number][] = [];
  for (const [key, weight] of pairWeights) {
    const a = Math.floor(key / nodeCount);
    const b = key - a * nodeCount;
    edges.push([a, b, weight]);
  }

  const graph = Graph.fromEdgeList(nodeCount, edges);

  const result = leiden(graph, {
    seed: config.seed ?? 42,
    resolution: config.resolution ?? 1.0,
  });

  return {
    communityOf: Array.from(result.partition.assignments),
    communityCount: result.partition.numCommunities,
    modularity: result.modularity,
  };
}
