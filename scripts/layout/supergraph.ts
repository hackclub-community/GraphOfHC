import * as types from "./types";
import { adjListToCSR } from "./initialization";

export interface SupergraphOptions {
  undirected?: boolean;
  /** Optional subset of original node indices to scan. */
  nodes?: ArrayLike<number>;
}

/**
 * Aggregates inter-community edges between immediate child communities.
 *
 * `childOfNode[u]` is the local child community index of original node `u`,
 * or -1 when `u` does not belong to the parent community currently being laid
 * out. Internal edges are excluded. For an undirected graph represented by a
 * symmetric CSR, canonical node/community pairs ensure every original
 * undirected edge is counted exactly once.
 */
export function buildCommunitySupergraph(
  csr: types.CSRView,
  childOfNode: Int32Array,
  childCount: number,
  childSizes: ArrayLike<number>,
  options: SupergraphOptions = {}
): types.Supergraph {
  const nodeCount = csr.offsets.length - 1;
  if (childOfNode.length !== nodeCount) {
    throw new Error(
      `childOfNode length (${childOfNode.length}) does not match node count (${nodeCount}).`
    );
  }
  if (childCount <= 0) {
    return {
      nodeCount: 0,
      offsets: new Uint32Array(1),
      neighbors: new Uint32Array(0),
      weights: new Float64Array(0),
      rawWeights: new Float64Array(0),
    };
  }

  const undirected = options.undirected ?? true;
  const pairWeights = new Map<number, number>();

  const scanNode = (u: number): void => {
    const cu = childOfNode[u];
    if (cu < 0) return;

    for (let e = csr.offsets[u]; e < csr.offsets[u + 1]; e++) {
      const v = csr.neighbors[e];
      if (v === u) continue;

      const cv = childOfNode[v];
      if (cv < 0 || cv === cu) continue;
      if (undirected && u > v) continue;

      const weight = csr.weights[e];
      if (!Number.isFinite(weight)) continue;

      // Aggregate undirected community pairs regardless of whether the input
      // graph is directed; supergraph adjacency is always symmetric.
      const a = Math.min(cu, cv);
      const b = Math.max(cu, cv);

      const key = a * childCount + b;
      pairWeights.set(key, (pairWeights.get(key) ?? 0) + weight);
    }
  };

  if (options.nodes !== undefined) {
    const nodes = options.nodes;
    for (let i = 0; i < nodes.length; i++) scanNode(nodes[i]);
  } else {
    for (let u = 0; u < nodeCount; u++) scanNode(u);
  }

  const adjNeighbors: number[][] = Array.from({ length: childCount }, () => []);
  const adjWeights: number[][] = Array.from({ length: childCount }, () => []);
  const adjRawWeights: number[][] = Array.from({ length: childCount }, () => []);

  const addEdge = (
    from: number,
    to: number,
    rawWeight: number,
    normalizedWeight: number
  ): void => {
    adjNeighbors[from].push(to);
    adjWeights[from].push(normalizedWeight);
    adjRawWeights[from].push(rawWeight);
  };

  for (const [key, rawWeight] of pairWeights) {
    const a = Math.floor(key / childCount);
    const b = key - a * childCount;
    if (a === b) continue;

    const sizeA = childSizes[a];
    const sizeB = childSizes[b];
    if (!(sizeA > 0) || !(sizeB > 0)) {
      throw new Error("Child community sizes must be positive for supergraph weights.");
    }

    // W_ab = sum(w_uv) / sqrt(|C_a| |C_b|)
    const normalizedWeight = rawWeight / Math.sqrt(sizeA * sizeB);
    addEdge(a, b, rawWeight, normalizedWeight);
    addEdge(b, a, rawWeight, normalizedWeight);
  }

  let edgeCount = 0;
  for (let i = 0; i < childCount; i++) edgeCount += adjNeighbors[i].length;

  const offsets = new Uint32Array(childCount + 1);
  const neighbors = new Uint32Array(edgeCount);
  const weights = new Float64Array(edgeCount);
  const rawWeights = new Float64Array(edgeCount);

  let pos = 0;
  for (let i = 0; i < childCount; i++) {
    offsets[i] = pos;
    const rowNeighbors = adjNeighbors[i];
    const rowWeights = adjWeights[i];
    const rowRaw = adjRawWeights[i];
    for (let k = 0; k < rowNeighbors.length; k++) {
      neighbors[pos] = rowNeighbors[k];
      weights[pos] = rowWeights[k];
      rawWeights[pos] = rowRaw[k];
      pos++;
    }
  }
  offsets[childCount] = pos;

  return {
    nodeCount: childCount,
    offsets,
    neighbors,
    weights,
    rawWeights,
  };
}

export function validateSupergraph(
  supergraph: types.Supergraph,
  expectedNodeCount?: number
): void {
  const nodeCount = supergraph.nodeCount;
  if (expectedNodeCount !== undefined && nodeCount !== expectedNodeCount) {
    throw new Error(`Supergraph node count mismatch: ${nodeCount} vs ${expectedNodeCount}.`);
  }
  if (supergraph.offsets.length !== nodeCount + 1) {
    throw new Error("Supergraph offsets length is invalid.");
  }
  const edgeCount = supergraph.offsets[nodeCount];
  if (
    supergraph.neighbors.length !== edgeCount ||
    supergraph.weights.length !== edgeCount ||
    supergraph.rawWeights.length !== edgeCount
  ) {
    throw new Error("Supergraph edge arrays are inconsistent with offsets.");
  }

  let previous = 0;
  for (let i = 0; i <= nodeCount; i++) {
    const offset = supergraph.offsets[i];
    if (offset < previous) {
      throw new Error("Supergraph offsets are not monotonic.");
    }
    previous = offset;
  }

  for (let u = 0; u < nodeCount; u++) {
    for (let e = supergraph.offsets[u]; e < supergraph.offsets[u + 1]; e++) {
      const v = supergraph.neighbors[e];
      if (v < 0 || v >= nodeCount) {
        throw new Error(`Supergraph neighbor ${v} out of range.`);
      }
      if (v === u) {
        throw new Error("Supergraph contains an internal/self edge.");
      }
      if (!Number.isFinite(supergraph.weights[e]) || supergraph.weights[e] < 0) {
        throw new Error("Supergraph contains an invalid normalized weight.");
      }
      if (!Number.isFinite(supergraph.rawWeights[e]) || supergraph.rawWeights[e] < 0) {
        throw new Error("Supergraph contains an invalid raw weight.");
      }
    }
  }
}

// Backwards-compatible helper using a community assignment over original nodes.
export function supercluster(Graph: types.CommunalGraph): types.Graph {
  // Merge nodes in the same community into a supernode. Preserve only
  // inter-community edges and aggregate their weights.
  const { CSR } = Graph;
  const nodeCount = CSR.offsets.length - 1;
  const communityOf = CSR.communityOf;

  if (communityOf.length !== nodeCount) {
    throw new Error(
      `Community assignment count (${communityOf.length}) does not match graph node count (${nodeCount}).`
    );
  }
  if (
    CSR.offsets.length !== nodeCount + 1 ||
    CSR.neighbors.length !== CSR.weights.length
  ) {
    throw new Error("CSR neighbors and weights are inconsistent.");
  }

  const communityIds = [...new Set(communityOf)].sort((a, b) => a - b);
  const communityIndex = new Map<number, number>();
  const nodeIndexToId: string[] = new Array(communityIds.length);
  const nodeIdToIndex: Record<string, number> = {};

  for (let i = 0; i < communityIds.length; i++) {
    const communityId = communityIds[i];
    communityIndex.set(communityId, i);
    const supernodeId = `community:${communityId}`;
    nodeIndexToId[i] = supernodeId;
    nodeIdToIndex[supernodeId] = i;
  }

  const communityPairWeights = new Map<string, number>();
  const originalPairWeights = new Map<string, number>();

  for (let nodeId = 0; nodeId < nodeCount; nodeId++) {
    for (let edgeIndex = CSR.offsets[nodeId]; edgeIndex < CSR.offsets[nodeId + 1]; edgeIndex++) {
      const neighborId = CSR.neighbors[edgeIndex];
      if (neighborId < 0 || neighborId >= nodeCount) {
        throw new Error(`Invalid neighbor index ${neighborId} at node ${nodeId}.`);
      }
      if (neighborId === nodeId) continue;

      // For symmetric CSR graphs, count each original undirected edge once.
      const lowNodeId = Math.min(nodeId, neighborId);
      const highNodeId = Math.max(nodeId, neighborId);
      const originalPair = `${lowNodeId}:${highNodeId}`;
      const edgeWeight = CSR.weights[edgeIndex];
      const previousOriginalWeight = originalPairWeights.get(originalPair);

      if (previousOriginalWeight === undefined) {
        originalPairWeights.set(originalPair, edgeWeight);
      } else if (edgeWeight > previousOriginalWeight) {
        originalPairWeights.set(originalPair, edgeWeight);
      }
    }
  }

  for (const [originalPair, edgeWeight] of originalPairWeights) {
    const [lowNodeText, highNodeText] = originalPair.split(":");
    const lowNodeId = Number(lowNodeText);
    const highNodeId = Number(highNodeText);
    const lowCommunity = communityOf[lowNodeId];
    const highCommunity = communityOf[highNodeId];

    if (lowCommunity === highCommunity) continue;

    const lowSupernodeId = communityIndex.get(lowCommunity);
    const highSupernodeId = communityIndex.get(highCommunity);
    if (lowSupernodeId === undefined || highSupernodeId === undefined) {
      throw new Error("Community assignment index could not be resolved.");
    }

    const lowIndex = Math.min(lowSupernodeId, highSupernodeId);
    const highIndex = Math.max(lowSupernodeId, highSupernodeId);
    const communityPair = `${lowIndex}:${highIndex}`;
    communityPairWeights.set(
      communityPair,
      (communityPairWeights.get(communityPair) ?? 0) + edgeWeight
    );
  }

  const superAdjList: types.AdjList = Array.from(
    { length: communityIds.length },
    () => []
  );
  const weightList: types.AdjList = Array.from(
    { length: communityIds.length },
    () => []
  );

  for (const [communityPair, edgeWeight] of communityPairWeights) {
    const [lowText, highText] = communityPair.split(":");
    const lowIndex = Number(lowText);
    const highIndex = Number(highText);

    superAdjList[lowIndex].push(highIndex);
    weightList[lowIndex].push(edgeWeight);
    superAdjList[highIndex].push(lowIndex);
    weightList[highIndex].push(edgeWeight);
  }

  return {
    nodeIdToIndex,
    nodeIndexToId,
    CSR: adjListToCSR(superAdjList, weightList),
  };
}
