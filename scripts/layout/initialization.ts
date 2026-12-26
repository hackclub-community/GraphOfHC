import * as fs from "fs";

import type { CSRView, TypedCSR } from "./types";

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

export function toTypedCSR(csr: CSRView): TypedCSR {
    const nodeCount = csr.offsets.length - 1;
    const offsets = new Uint32Array(nodeCount + 1);
    for (let i = 0; i <= nodeCount; i++) {
        offsets[i] = csr.offsets[i];
    }

    const edgeCount = offsets[nodeCount];
    if (csr.neighbors.length < edgeCount || csr.weights.length < edgeCount) {
        throw new Error("CSR neighbors/weights are shorter than offsets imply.");
    }

    const neighbors = new Uint32Array(edgeCount);
    const weights = new Float64Array(edgeCount);
    for (let i = 0; i < edgeCount; i++) {
        const neighbor = csr.neighbors[i];
        if (!Number.isInteger(neighbor) || neighbor < 0 || neighbor >= nodeCount) {
            throw new Error(`Invalid CSR neighbor index ${neighbor} at edge ${i}.`);
        }
        neighbors[i] = neighbor;
        weights[i] = csr.weights[i];
    }

    return { offsets, neighbors, weights };
}

function hasDirectedEdge(
    csr: CSRView,
    from: number,
    to: number,
    expectedWeight: number,
    tolerance: number
): boolean {
    for (let i = csr.offsets[from]; i < csr.offsets[from + 1]; i++) {
        if (csr.neighbors[i] !== to) continue;
        const reverseWeight = csr.weights[i];
        const scale = Math.max(1, Math.abs(expectedWeight), Math.abs(reverseWeight));
        return Math.abs(reverseWeight - expectedWeight) <= tolerance * scale;
    }
    return false;
}

/** Returns true when every edge has a matching reverse edge with the same weight. */
export function isUndirectedCSR(csr: CSRView, tolerance = 1e-6): boolean {
    const nodeCount = csr.offsets.length - 1;
    for (let u = 0; u < nodeCount; u++) {
        for (let i = csr.offsets[u]; i < csr.offsets[u + 1]; i++) {
            const v = csr.neighbors[i];
            if (v === u) continue;
            const weight = csr.weights[i];
            if (!Number.isFinite(weight)) return false;
            if (!hasDirectedEdge(csr, v, u, weight, tolerance)) return false;
        }
    }
    return true;
}

export const main = (graphPath: string): Graph => {
    const graphData = loadGraph(graphPath);
    return transformGraph(graphData);
};