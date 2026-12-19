import type * as init from "./initialization";
import { Graph, leiden, modularity } from 'leiden-ts';

interface LeidenConfig {
  resolution?: number;
  seed?: number;
}

export function detectCommunities(
  csr: init.CSR,
  config: LeidenConfig = {}
) {
  const {
    offsets,
    neighbors: targets,
    weights,
  } = csr;


  const edges: [number, number, number][] = [];
  const nodeCount = offsets.length - 1;
  for (let u = 0; u < nodeCount; u++) {
    for (let i = offsets[u]; i < offsets[u + 1]; i++) {
      const v = targets[i];

      
      if (u >= v) continue;

      edges.push([u, v, weights[i]]);
    }
  }

  const graph = Graph.fromEdgeList(
    nodeCount,
    edges
  );

  const result = leiden(graph, {
    seed: config.seed ?? 42,
    resolution: config.resolution ?? 1.0,
  });

  return {
    communityOf: result.partition.assignments,
    communityCount: result.partition.numCommunities,
    modularity: result.modularity,
  };
}
