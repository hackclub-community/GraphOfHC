import * as types from "./types"
import { adjListToCSR } from "./initialization";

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