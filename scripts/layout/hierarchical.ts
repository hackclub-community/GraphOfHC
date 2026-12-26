import { resolveCollisions } from "./collision";
import {
  computeFittingScale,
  maxExtentFromOrigin,
} from "./compose";
import { extractInducedCSR } from "./induced-csr";
import { createSeededRandom, runForceAtlas2 } from "./forceatlas2";
import { computeCommunityRadii, validateGeometryConfig } from "./geometry";
import type { ForceAtlas2Config } from "./types";
import { buildCommunitySupergraph, validateSupergraph } from "./supergraph";
import type {
  CommunityHierarchy,
  CommunityRadiusConfig,
  CSRView,
  TypedCSR,
} from "./types";

export interface HierarchicalLayoutOptions {
  forceAtlas2: ForceAtlas2Config;
  geometry: CommunityRadiusConfig;
  /** Optional per-node project radii; falls back to geometry.projectRadius. */
  projectRadii?: ArrayLike<number>;
  undirected?: boolean;
  seed?: number;
  maxLeafUpscale?: number;
  onProgress?: (event: LayoutProgressEvent) => void;
}

export interface LayoutProgressEvent {
  stage: "internal" | "leaf" | "complete";
  communityId?: number;
  depth?: number;
  memberCount?: number;
  childCount?: number;
  completedLeaves?: number;
  totalLeaves?: number;
  iterations?: number;
  elapsedMs?: number;
}

export interface HierarchicalLayoutResult {
  x: Float64Array;
  y: Float64Array;
  radius: Float64Array;
  communityCentersX: Float64Array;
  communityCentersY: Float64Array;
  stats: {
    internalCommunities: number;
    leafCommunities: number;
    forceAtlas2Runs: number;
    forceAtlas2Iterations: number;
    collisionSweeps: number;
    maxDepth: number;
    elapsedMs: number;
  };
}

function collectSubtreeNodes(
  hierarchy: CommunityHierarchy,
  communityId: number,
  childIndex: number,
  childOfNode: Int32Array,
  outNodes: number[]
): void {
  const childStart = hierarchy.childOffsets[communityId];
  const childEnd = hierarchy.childOffsets[communityId + 1];
  if (childStart === childEnd) {
    const slot = hierarchy.leafSlotOfCommunity[communityId];
    const memberStart = hierarchy.leafMemberOffsets[slot];
    const memberEnd = hierarchy.leafMemberOffsets[slot + 1];
    for (let i = memberStart; i < memberEnd; i++) {
      const node = hierarchy.leafMembers[i];
      childOfNode[node] = childIndex;
      outNodes.push(node);
    }
    return;
  }
  for (let k = childStart; k < childEnd; k++) {
    collectSubtreeNodes(
      hierarchy,
      hierarchy.children[k],
      childIndex,
      childOfNode,
      outNodes
    );
  }
}

function initializeChildPositions(
  radii: Float64Array,
  padding: number,
  seed: number
): { x: Float64Array; y: Float64Array } {
  const n = radii.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  if (n <= 1) return { x, y };

  let maxRadius = 0;
  let sumRadius = 0;
  for (let i = 0; i < n; i++) {
    if (radii[i] > maxRadius) maxRadius = radii[i];
    sumRadius += radii[i];
  }
  const averageSpacingCircle =
    (sumRadius + padding * n) / n / Math.sin(Math.PI / n);
  const radius = Math.max(maxRadius * 1.1, averageSpacingCircle * 1.05);

  const rng = createSeededRandom(seed);
  const phase = rng() * Math.PI * 2;
  for (let i = 0; i < n; i++) {
    const angle = phase + (i / n) * Math.PI * 2 + (rng() - 0.5) * 0.25;
    const radial = radius * (0.92 + rng() * 0.16);
    x[i] = Math.cos(angle) * radial;
    y[i] = Math.sin(angle) * radial;
  }
  return { x, y };
}

function initializeSmallGrid(
  n: number,
  spacing: number
): { x: Float64Array; y: Float64Array } {
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  if (n === 0) return { x, y };
  if (n === 1) return { x, y };

  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  for (let i = 0; i < n; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const rowStart = row * cols;
    const rowCount = Math.min(cols, n - rowStart);
    x[i] = (col - (rowCount - 1) * 0.5) * spacing;
    y[i] = (row - (rows - 1) * 0.5) * spacing;
  }
  return { x, y };
}

function enforceNoOverlap(
  x: Float64Array,
  y: Float64Array,
  radii: Float64Array,
  padding: number
): { sweeps: number; overlappingPairs: number } {
  let totalSweeps = 0;
  let overlappingPairs = 0;
  for (let round = 0; round < 12; round++) {
    const result = resolveCollisions(x, y, radii, padding, 150, 1e-3);
    totalSweeps += result.iterations;
    overlappingPairs = result.overlappingPairs;
    if (overlappingPairs === 0) break;
  }
  return { sweeps: totalSweeps, overlappingPairs };
}

interface MutableStats {
  internalCommunities: number;
  leafCommunities: number;
  forceAtlas2Runs: number;
  forceAtlas2Iterations: number;
  collisionSweeps: number;
  maxDepth: number;
}

export function runHierarchicalLayout(
  csr: TypedCSR | CSRView,
  hierarchy: CommunityHierarchy,
  options: HierarchicalLayoutOptions
): HierarchicalLayoutResult {
  const startedAt = Date.now();
  const nodeCount = hierarchy.nodeCount;
  if (csr.offsets.length - 1 !== nodeCount) {
    throw new Error("CSR node count does not match hierarchy node count.");
  }
  validateGeometryConfig(options.geometry);

  const baseSeed = options.seed ?? options.forceAtlas2.seed ?? 2702;
  const undirected = options.undirected ?? true;
  const maxLeafUpscale = options.maxLeafUpscale ?? 2;
  const padding = options.geometry.padding;
  const baseProjectRadius = options.geometry.projectRadius;
  const projectRadii = options.projectRadii;
  if (projectRadii !== undefined && projectRadii.length !== nodeCount) {
    throw new Error("projectRadii length does not match node count.");
  }
  const radiusOfNode = (node: number): number => {
    if (projectRadii !== undefined) {
      const radius = projectRadii[node];
      if (!(radius > 0) || !Number.isFinite(radius)) {
        throw new Error(`Invalid project radius for node ${node}.`);
      }
      return radius;
    }
    return baseProjectRadius;
  };

  const intrinsicRadii = computeCommunityRadii(hierarchy, options.geometry);
  const intrinsicRadiusByCommunity = intrinsicRadii;

  const x = new Float64Array(nodeCount);
  const y = new Float64Array(nodeCount);
  const radius = new Float64Array(nodeCount);
  const communityCentersX = new Float64Array(hierarchy.communityCount);
  const communityCentersY = new Float64Array(hierarchy.communityCount);

  const childOfNode = new Int32Array(nodeCount);
  childOfNode.fill(-1);

  const stats: MutableStats = {
    internalCommunities: 0,
    leafCommunities: 0,
    forceAtlas2Runs: 0,
    forceAtlas2Iterations: 0,
    collisionSweeps: 0,
    maxDepth: 0,
  };
  const totalLeaves = hierarchy.leafCommunityIds.length;
  let completedLeaves = 0;

  const layoutLeaf = (
    leafId: number,
    centerX: number,
    centerY: number,
    frameScale: number
  ): void => {
    const slot = hierarchy.leafSlotOfCommunity[leafId];
    const memberStart = hierarchy.leafMemberOffsets[slot];
    const memberEnd = hierarchy.leafMemberOffsets[slot + 1];
    const n = memberEnd - memberStart;
    if (n === 0) {
      completedLeaves++;
      return;
    }

    const members = hierarchy.leafMembers.subarray(memberStart, memberEnd);
    const localRadii = new Float64Array(n);
    let maxLocalRadius = 0;
    for (let i = 0; i < n; i++) {
      const r = radiusOfNode(members[i]);
      localRadii[i] = r;
      if (r > maxLocalRadius) maxLocalRadius = r;
    }

    let localX: Float64Array;
    let localY: Float64Array;
    let iterations = 0;

    if (n === 1) {
      localX = new Float64Array(1);
      localY = new Float64Array(1);
      x[members[0]] = centerX;
      y[members[0]] = centerY;
      radius[members[0]] = frameScale * localRadii[0];
      completedLeaves++;
      stats.leafCommunities++;
      stats.maxDepth = Math.max(stats.maxDepth, hierarchy.depth[leafId]);
      options.onProgress?.({
        stage: "leaf",
        communityId: leafId,
        depth: hierarchy.depth[leafId],
        memberCount: n,
        completedLeaves,
        totalLeaves,
        iterations,
        elapsedMs: Date.now() - startedAt,
      });
      return;
    }

    if (n <= 12) {
      const spacing = 2 * maxLocalRadius + padding;
      const grid = initializeSmallGrid(n, spacing);
      localX = grid.x;
      localY = grid.y;
      if (n <= 2) {
        iterations = 0;
      } else {
        iterations = Math.min(options.forceAtlas2.iterations, 15);
      }
    } else if (n <= 50) {
      iterations = Math.min(options.forceAtlas2.iterations, 50);
      localX = new Float64Array(0);
      localY = new Float64Array(0);
    } else {
      iterations = options.forceAtlas2.iterations;
      localX = new Float64Array(0);
      localY = new Float64Array(0);
    }

    if (iterations > 0) {
      const induced = extractInducedCSR(csr, members);
      const leafSeed = (baseSeed + leafId * 7919 + 17) >>> 0;
      const leafConfig: ForceAtlas2Config = {
        ...options.forceAtlas2,
        iterations,
        collisionPadding: padding,
        seed: leafSeed,
      };
      const initial =
        n <= 12 ? { x: localX, y: localY } : undefined;
      const result = runForceAtlas2(
        induced,
        undefined,
        localRadii,
        leafConfig,
        initial
      );
      localX = result.x;
      localY = result.y;
      iterations = result.iterations;
      stats.forceAtlas2Runs++;
      stats.forceAtlas2Iterations += result.iterations;
    }

    const overlap = enforceNoOverlap(localX, localY, localRadii, padding);
    stats.collisionSweeps += overlap.sweeps;
    if (overlap.overlappingPairs > 0) {
      throw new Error(
        `Leaf community ${leafId} could not resolve ${overlap.overlappingPairs} overlapping project pairs.`
      );
    }

    const available =
      Math.max(
        intrinsicRadiusByCommunity[leafId] - padding,
        intrinsicRadiusByCommunity[leafId] * 0.25,
        1e-6
      );
    let fit = computeFittingScale(localX, localY, localRadii, available);
    if (fit > maxLeafUpscale) fit = maxLeafUpscale;

    for (let i = 0; i < n; i++) {
      const node = members[i];
      const lx = localX[i] * fit;
      const ly = localY[i] * fit;
      const lr = localRadii[i] * fit;
      x[node] = centerX + frameScale * lx;
      y[node] = centerY + frameScale * ly;
      radius[node] = frameScale * lr;
    }

    completedLeaves++;
    stats.leafCommunities++;
    stats.maxDepth = Math.max(stats.maxDepth, hierarchy.depth[leafId]);
    options.onProgress?.({
      stage: "leaf",
      communityId: leafId,
      depth: hierarchy.depth[leafId],
      memberCount: n,
      completedLeaves,
      totalLeaves,
      iterations,
      elapsedMs: Date.now() - startedAt,
    });
  };

  const layoutCommunity = (
    communityId: number,
    centerX: number,
    centerY: number,
    frameScale: number
  ): void => {
    communityCentersX[communityId] = centerX;
    communityCentersY[communityId] = centerY;
    stats.maxDepth = Math.max(stats.maxDepth, hierarchy.depth[communityId]);

    const childStart = hierarchy.childOffsets[communityId];
    const childEnd = hierarchy.childOffsets[communityId + 1];
    const childCount = childEnd - childStart;

    if (childCount === 0) {
      layoutLeaf(communityId, centerX, centerY, frameScale);
      return;
    }

    stats.internalCommunities++;

    const childIds = new Uint32Array(childCount);
    const childSizes = new Uint32Array(childCount);
    const childRadii = new Float64Array(childCount);
    const childMasses = new Float64Array(childCount);
    const memberNodes: number[] = [];

    for (let i = 0; i < childCount; i++) {
      const childId = hierarchy.children[childStart + i];
      childIds[i] = childId;
      childSizes[i] = hierarchy.subtreeSize[childId];
      childRadii[i] = intrinsicRadiusByCommunity[childId];
      childMasses[i] = Math.sqrt(hierarchy.subtreeSize[childId]);
      collectSubtreeNodes(hierarchy, childId, i, childOfNode, memberNodes);
    }

    const supergraph = buildCommunitySupergraph(
      csr,
      childOfNode,
      childCount,
      childSizes,
      { undirected, nodes: memberNodes }
    );
    validateSupergraph(supergraph, childCount);

    for (let i = 0; i < memberNodes.length; i++) {
      childOfNode[memberNodes[i]] = -1;
    }

    const seed = (baseSeed + communityId * 104729) >>> 0;
    const initial = initializeChildPositions(childRadii, padding, seed);
    const initialExtent = maxExtentFromOrigin(initial.x, initial.y, childRadii);
    if (!Number.isFinite(initialExtent)) {
      throw new Error(`Invalid initial child layout for community ${communityId}.`);
    }

    const internalConfig: ForceAtlas2Config = {
      ...options.forceAtlas2,
      collisionPadding: padding,
      seed,
    };
    const result = runForceAtlas2(
      supergraph,
      childMasses,
      childRadii,
      internalConfig,
      initial
    );
    stats.forceAtlas2Runs++;
    stats.forceAtlas2Iterations += result.iterations;

    const overlap = enforceNoOverlap(result.x, result.y, childRadii, padding);
    stats.collisionSweeps += overlap.sweeps;
    if (overlap.overlappingPairs > 0) {
      throw new Error(
        `Community ${communityId} could not resolve ${overlap.overlappingPairs} overlapping child regions.`
      );
    }

    const available = Math.max(
      intrinsicRadiusByCommunity[communityId] - padding,
      intrinsicRadiusByCommunity[communityId] * 0.25,
      1e-6
    );
    const fit = computeFittingScale(result.x, result.y, childRadii, available);
    const childFrameScale = frameScale * fit;

    for (let i = 0; i < childCount; i++) {
      const childId = childIds[i];
      const globalCenterX = centerX + childFrameScale * result.x[i];
      const globalCenterY = centerY + childFrameScale * result.y[i];
      layoutCommunity(childId, globalCenterX, globalCenterY, childFrameScale);
    }

    options.onProgress?.({
      stage: "internal",
      communityId,
      depth: hierarchy.depth[communityId],
      memberCount: hierarchy.subtreeSize[communityId],
      childCount,
      completedLeaves,
      totalLeaves,
      iterations: result.iterations,
      elapsedMs: Date.now() - startedAt,
    });
  };

  layoutCommunity(hierarchy.rootCommunityId, 0, 0, 1);

  const elapsedMs = Date.now() - startedAt;
  options.onProgress?.({
    stage: "complete",
    completedLeaves,
    totalLeaves,
    elapsedMs,
  });

  return {
    x,
    y,
    radius,
    communityCentersX,
    communityCentersY,
    stats: {
      internalCommunities: stats.internalCommunities,
      leafCommunities: stats.leafCommunities,
      forceAtlas2Runs: stats.forceAtlas2Runs,
      forceAtlas2Iterations: stats.forceAtlas2Iterations,
      collisionSweeps: stats.collisionSweeps,
      maxDepth: stats.maxDepth,
      elapsedMs,
    },
  };
}
