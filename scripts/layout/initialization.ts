declare const require: (moduleName: "fs") => {
    readFileSync(path: string, encoding: "utf-8"): string;
};
const fs = require("fs");

export interface CSR {
    neighbors: number[];
    offsets: number[];
    weights: number[];
}

export interface Graph {
    nodeIdToIndex: Record<string, number>;
    nodeIndexToId: string[];
    CSR: CSR;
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

export function adjListToCSR(adjList: number[][], weightList: number[][]): CSR {
    const nodeCount = adjList.length;
    const neighbors: number[] = [];
    const weights: number[] = [];
    const offsets: number[] = new Array(nodeCount + 1);

    let offset = 0;
    for (let i = 0; i < nodeCount; i++) {
        offsets[i] = offset;
        const edges = adjList[i];
        const edgeWeights = weightList[i];
        appendAll(neighbors, edges);
        appendAll(weights, edgeWeights);
        offset += edges.length;
    }
    offsets[nodeCount] = offset;

    return { neighbors, offsets, weights };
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

    return {
        nodeIdToIndex,
        nodeIndexToId,
        CSR: adjListToCSR(adjList, weightList),
    };
}

export const main = (graphPath: string): Graph => {
    const graphData = loadGraph(graphPath);
    return transformGraph(graphData);
};