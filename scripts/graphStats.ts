declare const require: (moduleName: "fs") => {
    readFileSync(path: string, encoding: "utf-8"): string;
};
const fs = require("fs");

export interface Metadata {
    edgeCount: number;
    nodeCount: number;
    maxEdge: number;
    minEdge: number;
    maxEdgeCount: number;
    minEdgeCount: number;
    avgEdge: number;
    avgLinkStrength: number
}

export interface Graph {
    nodeIdToIndex: Record<string, number>;
    nodeIndexToId: string[];
    Metadata: Metadata;
}

type GraphJSON = Record<string, {
    id: string;
    weight: number;
}[]>;

function loadGraph(graphPath: string): GraphJSON {
    const graphData = fs.readFileSync(graphPath, "utf-8");
    return JSON.parse(graphData) as GraphJSON;
}

function appendAll(target: number[], source: readonly number[]): void {
    for (let i = 0; i < source.length; i++) {
        target.push(source[i]);
    }
}


function transformGraph(graphData: GraphJSON): Graph {
    const entries = Object.entries(graphData);
    const nodeCount = entries.length;

    const nodeIndexToId: string[] = new Array(nodeCount);
    const nodeIdToIndex: Record<string, number> = {};

    for (let i = 0; i < nodeCount; i++) {
        const nodeId = entries[i][0];
        nodeIndexToId[i] = nodeId;
        nodeIdToIndex[nodeId] = i;
    }

    const adjList: number[][] = Array.from({ length: nodeCount }, () => []);
    const weightList: number[][] = Array.from({ length: nodeCount }, () => []);

    for (let i = 0; i < nodeCount; i++) {
        const [nodeId, edges] = entries[i];
        const nodeIdx = nodeIdToIndex[nodeId];

        
        const uniqueEdges = new Map<number, number>();

        for (const edge of edges) {
            const targetIdx = nodeIdToIndex[edge.id];

            if (targetIdx === undefined) {
                throw new Error(
                    `Unknown neighbor id "${edge.id}" referenced by node "${nodeId}".`
                );
            }


            if (targetIdx === nodeIdx) continue;

            const previousWeight = uniqueEdges.get(targetIdx);

            if (
                previousWeight === undefined ||
                edge.weight > previousWeight
            ) {
                uniqueEdges.set(targetIdx, edge.weight);
            }
        }

        for (const [targetIdx, weight] of uniqueEdges) {
            adjList[nodeIdx].push(targetIdx);
            weightList[nodeIdx].push(weight);
        }
    }
    const Metadata: Metadata = {
        edgeCount: 0,
        nodeCount: nodeCount,
        maxEdge: 0,
        minEdge: 0,
        maxEdgeCount: 0,
        minEdgeCount: Number.MAX_SAFE_INTEGER,
        avgEdge: 0,
        avgLinkStrength: 0
    };
    let avgLinkStrengthSum = 0;
    let avgEdgeSum = 0;
    for (let i = 0; i < nodeCount; i++) {
        const edgeCount = adjList[i].length;
        Metadata.edgeCount += edgeCount;
        Metadata.maxEdgeCount = Math.max(Metadata.maxEdgeCount, edgeCount);
        Metadata.minEdgeCount = Math.min(Metadata.minEdgeCount, edgeCount);
        if (edgeCount === Metadata.maxEdgeCount) {
            Metadata.maxEdge++;
        }
        if (edgeCount === Metadata.minEdgeCount) {
            Metadata.minEdge++;
        }
        for (let j = 0; j < edgeCount; j++) {
            const weight = weightList[i][j];
            avgLinkStrengthSum += weight;
            avgEdgeSum++;
            Metadata.maxEdge = Math.max(Metadata.maxEdge, weight);
            Metadata.minEdge = Math.min(Metadata.minEdge, weight);
        }
        

    }
    Metadata.avgEdge = avgEdgeSum / nodeCount;
    Metadata.avgLinkStrength = avgLinkStrengthSum / Metadata.edgeCount;
    return {
        nodeIdToIndex,
        nodeIndexToId,
        Metadata,
    };
}

export const main = (graphPath: string): Graph => {
    const graphData = loadGraph(graphPath);
    return transformGraph(graphData);
};
const data = main("../generated/trimmed_graph_top_30.json");
console.log("Graph Metadata:")
console.log(data.Metadata)