import type * as init from "./initialization";
import { detectCommunities } from "./leiden";

export interface RecursiveLeidenConfig {
  resolution?: number;
  seed?: number;
  minCommunitySize?: number;
}

export interface RecursiveLeidenResult {
  communityOf: number[];
  communityCount: number;
}

// Builds a symmetric CSR for the subgraph induced by `nodes`, using the
// weights from the original CSR (taking the max for duplicate/reciprocal edges).
function buildInducedCSR(csr: init.CSR, nodes: number[]): init.CSR {
  const { offsets, neighbors, weights } = csr;
  const nodeCount = nodes.length;

  const localIndex = new Map<number, number>();
  for (let i = 0; i < nodeCount; i++) {
    localIndex.set(nodes[i], i);
  }

  const edgeMaps: Map<number, number>[] = Array.from(
    { length: nodeCount },
    () => new Map<number, number>()
  );

  for (let localU = 0; localU < nodeCount; localU++) {
    const globalU = nodes[localU];
    for (let i = offsets[globalU]; i < offsets[globalU + 1]; i++) {
      const globalV = neighbors[i];
      if (globalV === globalU) continue;
      const localV = localIndex.get(globalV);
      if (localV === undefined) continue;

      const weight = weights[i];
      const mapU = edgeMaps[localU];
      const prevU = mapU.get(localV);
      if (prevU === undefined || weight > prevU) {
        mapU.set(localV, weight);
      }
      const mapV = edgeMaps[localV];
      const prevV = mapV.get(localU);
      if (prevV === undefined || weight > prevV) {
        mapV.set(localU, weight);
      }
    }
  }

  const outNeighbors: number[] = [];
  const outWeights: number[] = [];
  const outOffsets: number[] = new Array(nodeCount + 1);

  let offset = 0;
  for (let u = 0; u < nodeCount; u++) {
    outOffsets[u] = offset;
    for (const [v, w] of edgeMaps[u]) {
      outNeighbors.push(v);
      outWeights.push(w);
    }
    offset += edgeMaps[u].size;
  }
  outOffsets[nodeCount] = offset;

  return {
    neighbors: outNeighbors,
    offsets: outOffsets,
    weights: outWeights,
  };
}

/**
 * Runs Leiden once on the full graph, then runs Leiden one more time on the
 * induced subgraph of every community larger than `minCommunitySize` (2000 by
 * default). Sub-community ids are remapped to keep them globally unique.
 *
 * Returns an array where result.communityOf[nodeIndex] = communityId.
 */
export function detectCommunitiesRecursive(
  csr: init.CSR,
  config: RecursiveLeidenConfig = {}
): RecursiveLeidenResult {
  const minCommunitySize = config.minCommunitySize ?? 2000;
  const baseConfig = {
    resolution: config.resolution ?? 1.0,
    seed: config.seed ?? 42,
  };

  const firstPass = detectCommunities(csr, baseConfig);
  const communityOf: number[] = Array.from(firstPass.communityOf);

  // Gather member nodes per community.
  const membersByCommunity = new Map<number, number[]>();
  for (let nodeIndex = 0; nodeIndex < communityOf.length; nodeIndex++) {
    const communityId = communityOf[nodeIndex];
    let members = membersByCommunity.get(communityId);
    if (members === undefined) {
      members = [];
      membersByCommunity.set(communityId, members);
    }
    members.push(nodeIndex);
  }

  let nextCommunityId = firstPass.communityCount;

  for (const members of membersByCommunity.values()) {
    if (members.length <= minCommunitySize) continue;

    const subCSR = buildInducedCSR(csr, members);
    const subResult = detectCommunities(subCSR, {
      resolution: baseConfig.resolution,
      seed: baseConfig.seed,
    });

    const idOffset = nextCommunityId;
    for (let localNode = 0; localNode < members.length; localNode++) {
      communityOf[members[localNode]] =
        idOffset + subResult.communityOf[localNode];
    }
    nextCommunityId += subResult.communityCount;
  }

  return {
    communityOf,
    communityCount: nextCommunityId,
  };
}
