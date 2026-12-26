import * as fs from "fs";
import * as path from "path";
import { DEFAULT_COLOR_CONFIG } from "./config";
import { isValidHexColor } from "./coloring/color-utils";
import { createEdgeColorResolver } from "./coloring/edge-colors";
import { assignHierarchyColors } from "./coloring/hierarchy-colors";
import { resolveNodeColors } from "./coloring/node-colors";
import { validateColorConfig } from "./coloring/validate-colors";
import { buildHierarchyFromPartition } from "./hierarchy";
import { computeProjectRadius, DEFAULT_PROJECT_RADIUS_SCALE } from "./projectRadius";
import type {
  ColorConfig,
  CommunityHierarchy,
  CSRView,
  RenderEdge,
  RenderNode,
  RenderPayload,
  YswsEntry,
} from "./types";

export interface BuildRenderPayloadInput {
  nodeIndexToId: readonly string[];
  entriesById: ReadonlyMap<string, YswsEntry>;
  csr: CSRView;
  x: Float64Array;
  y: Float64Array;
  radius: Float64Array;
  /** Recursive Leiden hierarchy used for hierarchical coloring. */
  hierarchy?: CommunityHierarchy;
  /** Optional leaf community id per node (used if hierarchy is omitted). */
  communityOf?: ArrayLike<number>;
  colorConfig?: ColorConfig;
  nodeRadiusScale?: number;
  undirected: boolean;
  deduplicateUndirectedEdges: boolean;
  minEdgeWeight?: number;
  generatedAt?: string;
}

export function buildRenderPayload(input: BuildRenderPayloadInput): RenderPayload {
  const nodeCount = input.nodeIndexToId.length;
  const nodeRadiusScale = input.nodeRadiusScale ?? DEFAULT_PROJECT_RADIUS_SCALE;
  if (!Number.isFinite(nodeRadiusScale) || !(nodeRadiusScale > 0)) {
    throw new Error("nodeRadiusScale must be a positive finite number.");
  }
  if (input.x.length !== nodeCount || input.y.length !== nodeCount || input.radius.length !== nodeCount) {
    throw new Error("Coordinate arrays do not match node id count.");
  }
  if (input.communityOf !== undefined && input.communityOf.length !== nodeCount) {
    throw new Error("communityOf length does not match node id count.");
  }
  if (input.csr.offsets.length - 1 !== nodeCount) {
    throw new Error("CSR node count does not match node id count.");
  }

  const colorConfig = input.colorConfig ?? DEFAULT_COLOR_CONFIG;
  validateColorConfig(colorConfig);
  const hierarchy: CommunityHierarchy =
    input.hierarchy ??
    buildHierarchyFromPartition(
      nodeCount,
      input.communityOf ?? new Uint32Array(nodeCount)
    );
  if (hierarchy.nodeCount !== nodeCount) {
    throw new Error(
      `Hierarchy node count ${hierarchy.nodeCount} does not match node id count ${nodeCount}.`
    );
  }
  if (input.communityOf !== undefined) {
    for (let i = 0; i < nodeCount; i++) {
      if (input.communityOf[i] !== hierarchy.leafCommunityOfNode[i]) {
        throw new Error(
          `communityOf[${i}] (${input.communityOf[i]}) does not match hierarchy leaf community (${hierarchy.leafCommunityOfNode[i]}).`
        );
      }
    }
  }

  // Compute community colors once, then resolve per-node and per-edge colors.
  const colorAssignment = assignHierarchyColors(
    hierarchy,
    input.nodeIndexToId,
    colorConfig
  );
  const nodeColors = resolveNodeColors(
    hierarchy,
    colorAssignment.colorByCommunity
  );
  const edgeColorFor = createEdgeColorResolver(
    hierarchy,
    colorAssignment,
    colorConfig
  );
  const nodeCommunityOf = hierarchy.leafCommunityOfNode;

  const nodes: RenderNode[] = new Array(nodeCount);
  const nodeX = new Float64Array(nodeCount);
  const nodeY = new Float64Array(nodeCount);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < nodeCount; i++) {
    const id = input.nodeIndexToId[i];
    const entry = input.entriesById.get(id);
    if (entry === undefined) {
      throw new Error(`Missing project metadata for node id "${id}".`);
    }
    const xi = input.x[i];
    const yi = input.y[i];
    const ri = input.radius[i];
    if (
      !Number.isFinite(xi) ||
      !Number.isFinite(yi) ||
      !Number.isFinite(ri) ||
      !(ri > 0)
    ) {
      throw new Error(`Invalid final layout coordinate/radius for node "${id}".`);
    }
    nodeX[i] = xi;
    nodeY[i] = yi;
    if (xi < minX) minX = xi;
    if (xi > maxX) maxX = xi;
    if (yi < minY) minY = yi;
    if (yi > maxY) maxY = yi;

    const communityId = nodeCommunityOf[i];
    if (!Number.isInteger(communityId) || communityId < 0) {
      throw new Error(`Invalid community id for node "${id}": ${communityId}.`);
    }
    const color = nodeColors[i];
    if (!isValidHexColor(color)) {
      throw new Error(`Invalid color for node "${id}": ${String(color)}.`);
    }

    nodes[i] = {
      id: entry.id,
      ysws: entry.ysws,
      code_url: entry.code_url,
      description: entry.description,
      demo_url: entry.demo_url,
      hours: entry.hours,
      name: entry.name,
      x: xi,
      y: yi,
      radius: computeProjectRadius(
        entry.hours as number | "null",
        nodeRadiusScale
      ),
      communityId,
      color,
    };
  }

  const edges: RenderEdge[] = [];
  const edgeCount = input.csr.offsets[nodeCount];
  if (input.csr.neighbors.length < edgeCount || input.csr.weights.length < edgeCount) {
    throw new Error("CSR edge arrays are shorter than offsets imply.");
  }

  for (let u = 0; u < nodeCount; u++) {
    for (let e = input.csr.offsets[u]; e < input.csr.offsets[u + 1]; e++) {
      const v = input.csr.neighbors[e];
      if (v < 0 || v >= nodeCount) {
        throw new Error(`Invalid CSR neighbor index ${v}.`);
      }
      if (v === u) continue;
      if (input.undirected && input.deduplicateUndirectedEdges && u > v) continue;

      const weight = input.csr.weights[e];
      if (!Number.isFinite(weight)) continue;
      if (input.minEdgeWeight !== undefined && weight < input.minEdgeWeight) continue;

      const sourceId = input.nodeIndexToId[u];
      const targetId = input.nodeIndexToId[v];
      const color = edgeColorFor(u, v);
      if (!isValidHexColor(color)) {
        throw new Error(`Invalid color for edge "${sourceId}" -> "${targetId}".`);
      }
      edges.push({
        source: sourceId,
        target: targetId,
        weight,
        startxy: [nodeX[u], nodeY[u]],
        endxy: [nodeX[v], nodeY[v]],
        color,
      });
    }
  }

  const length = nodeCount === 0 ? 0 : maxX - minX;
  const breadth = nodeCount === 0 ? 0 : maxY - minY;
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  return {
    metadata: {
      length,
      breadth,
      generatedAt,
      nodeCount: nodes.length,
      edgeCount: edges.length,
    },
    nodes,
    edges,
  };
}

export function validateRenderPayload(payload: RenderPayload): void {
  if (!payload || typeof payload !== "object") {
    throw new Error("Render payload must be an object.");
  }
  const { metadata, nodes, edges } = payload;
  if (!metadata || !Array.isArray(nodes) || !Array.isArray(edges)) {
    throw new Error("Render payload is missing metadata/nodes/edges.");
  }
  if (metadata.nodeCount !== nodes.length) {
    throw new Error(
      `metadata.nodeCount ${metadata.nodeCount} !== nodes.length ${nodes.length}.`
    );
  }
  if (metadata.edgeCount !== edges.length) {
    throw new Error(
      `metadata.edgeCount ${metadata.edgeCount} !== edges.length ${edges.length}.`
    );
  }
  if (!Number.isFinite(metadata.length) || metadata.length < 0) {
    throw new Error("metadata.length must be a finite non-negative number.");
  }
  if (!Number.isFinite(metadata.breadth) || metadata.breadth < 0) {
    throw new Error("metadata.breadth must be a finite non-negative number.");
  }
  const timestamp = Date.parse(metadata.generatedAt);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== metadata.generatedAt) {
    throw new Error("metadata.generatedAt must be an ISO 8601 timestamp.");
  }

  const nodeById = new Map<string, RenderNode>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (typeof node.id !== "string" || node.id.length === 0) {
      throw new Error(`Node at index ${i} has an invalid id.`);
    }
    if (nodeById.has(node.id)) {
      throw new Error(`Duplicate node id "${node.id}".`);
    }
    nodeById.set(node.id, node);
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) {
      throw new Error(`Node "${node.id}" has non-finite coordinates.`);
    }
    if (!Number.isFinite(node.radius) || node.radius < 0) {
      throw new Error(`Node "${node.id}" has an invalid radius.`);
    }
    if (!Number.isInteger(node.communityId) || node.communityId < 0) {
      throw new Error(`Node "${node.id}" has an invalid communityId.`);
    }
    if (!isValidHexColor(node.color)) {
      throw new Error(`Node "${node.id}" has an invalid color.`);
    }
    for (const field of [
      "ysws",
      "code_url",
      "description",
      "demo_url",
      "name",
    ] as const) {
      if (typeof node[field] !== "string") {
        throw new Error(`Node "${node.id}" is missing string field ${field}.`);
      }
    }
    if (typeof node.hours !== "number" || !Number.isFinite(node.hours)) {
      throw new Error(`Node "${node.id}" has invalid hours.`);
    }
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }

  if (nodes.length > 0) {
    const length = maxX - minX;
    const breadth = maxY - minY;
    if (Math.abs(length - metadata.length) > 1e-6) {
      throw new Error(
        `metadata.length ${metadata.length} does not match node bounding box ${length}.`
      );
    }
    if (Math.abs(breadth - metadata.breadth) > 1e-6) {
      throw new Error(
        `metadata.breadth ${metadata.breadth} does not match node bounding box ${breadth}.`
      );
    }
  }

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (edge.source === edge.target) {
      throw new Error(`Edge ${i} is an unintended self-loop on "${edge.source}".`);
    }
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (source === undefined || target === undefined) {
      throw new Error(`Edge ${i} references an unknown node id.`);
    }
    if (!Number.isFinite(edge.weight)) {
      throw new Error(`Edge ${i} has a non-finite weight.`);
    }
    if (!isValidHexColor(edge.color)) {
      throw new Error(`Edge ${i} has an invalid color.`);
    }
    if (
      !Array.isArray(edge.startxy) ||
      edge.startxy.length !== 2 ||
      edge.startxy[0] !== source.x ||
      edge.startxy[1] !== source.y
    ) {
      throw new Error(`Edge ${i} startxy does not match source coordinates.`);
    }
    if (
      !Array.isArray(edge.endxy) ||
      edge.endxy.length !== 2 ||
      edge.endxy[0] !== target.x ||
      edge.endxy[1] !== target.y
    ) {
      throw new Error(`Edge ${i} endxy does not match target coordinates.`);
    }
  }
}

export function writeRenderPayloadAtomic(
  payload: RenderPayload,
  outputPath: string
): { bytes: number; serialized: string } {
  const serialized = JSON.stringify(payload);
  const directory = path.dirname(outputPath);
  fs.mkdirSync(directory, { recursive: true });

  const tempPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, serialized, "utf-8");
    fs.renameSync(tempPath, outputPath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures so the original error is preserved.
    }
    throw error;
  }

  return {
    bytes: Buffer.byteLength(serialized, "utf-8"),
    serialized,
  };
}
