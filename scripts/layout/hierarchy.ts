import { extractInducedCSR } from "./induced-csr";
import { detectCommunities } from "./leiden";
import type { CommunityHierarchy, CSRView } from "./types";

export interface HierarchyConfig {
  resolution?: number;
  seed?: number;
  minCommunitySize?: number;
  maxDepth?: number;
  onSplit?: (info: {
    communityId: number;
    depth: number;
    memberCount: number;
    childCount: number;
  }) => void;
}

interface MutableHierarchy {
  parent: number[];
  depth: number[];
  childLists: number[][];
  subtreeSize: number[];
}

function createCommunity(
  mutable: MutableHierarchy,
  parent: number,
  depth: number,
  size: number
): number {
  const id = mutable.parent.length;
  mutable.parent.push(parent);
  mutable.depth.push(depth);
  mutable.childLists.push([]);
  mutable.subtreeSize.push(size);
  return id;
}

function finalizeHierarchy(
  nodeCount: number,
  mutable: MutableHierarchy,
  leafCommunityOfNode: Uint32Array
): CommunityHierarchy {
  const communityCount = mutable.parent.length;
  const parent = new Int32Array(communityCount);
  const depth = new Uint32Array(communityCount);
  const subtreeSize = new Uint32Array(communityCount);
  const childOffsets = new Uint32Array(communityCount + 1);

  let childTotal = 0;
  for (let c = 0; c < communityCount; c++) {
    parent[c] = mutable.parent[c];
    depth[c] = mutable.depth[c];
    subtreeSize[c] = mutable.subtreeSize[c];
    childOffsets[c] = childTotal;
    childTotal += mutable.childLists[c].length;
  }
  childOffsets[communityCount] = childTotal;

  const children = new Uint32Array(childTotal);
  let childPos = 0;
  for (let c = 0; c < communityCount; c++) {
    const list = mutable.childLists[c];
    for (let i = 0; i < list.length; i++) children[childPos++] = list[i];
  }

  const leafIdsList: number[] = [];
  const leafSlotOfCommunity = new Int32Array(communityCount);
  leafSlotOfCommunity.fill(-1);
  for (let c = 0; c < communityCount; c++) {
    if (mutable.childLists[c].length === 0) {
      leafSlotOfCommunity[c] = leafIdsList.length;
      leafIdsList.push(c);
    }
  }
  const leafCommunityIds = Uint32Array.from(leafIdsList);
  const leafCount = leafCommunityIds.length;

  const counts = new Uint32Array(leafCount);
  for (let node = 0; node < nodeCount; node++) {
    const leaf = leafCommunityOfNode[node];
    const slot = leafSlotOfCommunity[leaf];
    if (slot < 0) {
      throw new Error(`Node ${node} is assigned to non-leaf community ${leaf}.`);
    }
    counts[slot]++;
  }

  const leafMemberOffsets = new Uint32Array(leafCount + 1);
  let offset = 0;
  for (let slot = 0; slot < leafCount; slot++) {
    leafMemberOffsets[slot] = offset;
    offset += counts[slot];
  }
  leafMemberOffsets[leafCount] = offset;

  const cursor = new Uint32Array(leafMemberOffsets.subarray(0, leafCount));
  const leafMembers = new Uint32Array(nodeCount);
  for (let node = 0; node < nodeCount; node++) {
    const leaf = leafCommunityOfNode[node];
    const slot = leafSlotOfCommunity[leaf];
    leafMembers[cursor[slot]++] = node;
  }

  return {
    nodeCount,
    communityCount,
    rootCommunityId: 0,
    parent,
    depth,
    childOffsets,
    children,
    subtreeSize,
    leafCommunityOfNode,
    leafCommunityIds,
    leafSlotOfCommunity,
    leafMemberOffsets,
    leafMembers,
  };
}

/**
 * Builds a multi-level Leiden hierarchy by recursively running Leiden on every
 * community larger than `minCommunitySize`, up to `maxDepth` levels.
 */
export function buildCommunityHierarchy(
  csr: CSRView,
  config: HierarchyConfig = {}
): CommunityHierarchy {
  const nodeCount = csr.offsets.length - 1;
  const resolution = config.resolution ?? 0.7;
  const seed = config.seed ?? 2702;
  const minCommunitySize = config.minCommunitySize ?? 1000;
  const maxDepth = config.maxDepth ?? 4;

  const mutable: MutableHierarchy = {
    parent: [],
    depth: [],
    childLists: [],
    subtreeSize: [],
  };
  const leafCommunityOfNode = new Uint32Array(nodeCount);

  const allMembers = new Uint32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) allMembers[i] = i;

  const markLeaf = (communityId: number, members: ArrayLike<number>): void => {
    for (let i = 0; i < members.length; i++) {
      leafCommunityOfNode[members[i]] = communityId;
    }
  };

  const refine = (
    communityId: number,
    members: ArrayLike<number>,
    currentDepth: number
  ): void => {
    if (
      members.length <= minCommunitySize ||
      currentDepth >= maxDepth ||
      members.length <= 1
    ) {
      markLeaf(communityId, members);
      return;
    }

    const induced = extractInducedCSR(csr, members);
    const result = detectCommunities(induced, { resolution, seed });

    if (result.communityCount <= 1) {
      markLeaf(communityId, members);
      return;
    }

    const groups: number[][] = Array.from(
      { length: result.communityCount },
      () => []
    );
    for (let local = 0; local < members.length; local++) {
      const assignment = result.communityOf[local];
      if (assignment < 0 || assignment >= groups.length) {
        throw new Error(`Leiden returned out-of-range community ${assignment}.`);
      }
      groups[assignment].push(members[local]);
    }

    const nonEmpty = groups.filter((group) => group.length > 0);
    if (nonEmpty.length <= 1) {
      markLeaf(communityId, members);
      return;
    }

    config.onSplit?.({
      communityId,
      depth: currentDepth,
      memberCount: members.length,
      childCount: nonEmpty.length,
    });

    for (let i = 0; i < nonEmpty.length; i++) {
      const group = nonEmpty[i];
      const childId = createCommunity(
        mutable,
        communityId,
        currentDepth + 1,
        group.length
      );
      mutable.childLists[communityId].push(childId);
      refine(childId, group, currentDepth + 1);
    }
  };

  const rootId = createCommunity(mutable, -1, 0, nodeCount);
  refine(rootId, allMembers, 0);

  const hierarchy = finalizeHierarchy(nodeCount, mutable, leafCommunityOfNode);
  validateHierarchy(hierarchy);
  return hierarchy;
}

/**
 * Builds a two-level hierarchy directly from a flat community partition such
 * as the output of `detectCommunitiesRecursive`.
 */
export function buildHierarchyFromPartition(
  nodeCount: number,
  communityOf: ArrayLike<number>
): CommunityHierarchy {
  if (communityOf.length !== nodeCount) {
    throw new Error(
      `Community assignment count (${communityOf.length}) does not match node count (${nodeCount}).`
    );
  }

  const communityIds = [...new Set(Array.from(communityOf))].sort((a, b) => a - b);
  const idToIndex = new Map<number, number>();
  const mutable: MutableHierarchy = {
    parent: [],
    depth: [],
    childLists: [],
    subtreeSize: [],
  };
  const leafCommunityOfNode = new Uint32Array(nodeCount);

  const rootId = createCommunity(mutable, -1, 0, nodeCount);

  if (communityIds.length <= 1) {
    for (let i = 0; i < nodeCount; i++) leafCommunityOfNode[i] = rootId;
    return finalizeHierarchy(nodeCount, mutable, leafCommunityOfNode);
  }

  const membersByCommunity: number[][] = Array.from(
    { length: communityIds.length },
    () => []
  );
  for (let i = 0; i < communityIds.length; i++) idToIndex.set(communityIds[i], i);
  for (let node = 0; node < nodeCount; node++) {
    const index = idToIndex.get(communityOf[node]);
    if (index === undefined) throw new Error("Failed to map community id.");
    membersByCommunity[index].push(node);
  }

  for (let i = 0; i < communityIds.length; i++) {
    const members = membersByCommunity[i];
    if (members.length === 0) continue;
    const leafId = createCommunity(mutable, rootId, 1, members.length);
    mutable.childLists[rootId].push(leafId);
    for (const node of members) leafCommunityOfNode[node] = leafId;
  }

  const hierarchy = finalizeHierarchy(nodeCount, mutable, leafCommunityOfNode);
  validateHierarchy(hierarchy);
  return hierarchy;
}

export function validateHierarchy(hierarchy: CommunityHierarchy): void {
  const { nodeCount, communityCount } = hierarchy;
  if (communityCount <= 0) throw new Error("Hierarchy has no communities.");
  if (hierarchy.parent.length !== communityCount) {
    throw new Error("Hierarchy parent array has wrong length.");
  }
  if (hierarchy.depth.length !== communityCount) {
    throw new Error("Hierarchy depth array has wrong length.");
  }
  if (hierarchy.childOffsets.length !== communityCount + 1) {
    throw new Error("Hierarchy child offsets have wrong length.");
  }
  if (hierarchy.children.length !== hierarchy.childOffsets[communityCount]) {
    throw new Error("Hierarchy children array is inconsistent with offsets.");
  }

  if (hierarchy.rootCommunityId !== 0 || hierarchy.parent[0] !== -1) {
    throw new Error("Hierarchy root must be community 0 with parent -1.");
  }

  const seenParent = new Uint8Array(communityCount);
  const seenChild = new Uint8Array(communityCount);
  const childCountByCommunity = new Uint32Array(communityCount);

  for (let c = 1; c < communityCount; c++) {
    const parent = hierarchy.parent[c];
    if (parent < 0 || parent >= communityCount) {
      throw new Error(`Community ${c} has invalid parent ${parent}.`);
    }
    if (seenParent[c]) throw new Error(`Community ${c} has multiple parents.`);
    seenParent[c] = 1;
    if (hierarchy.depth[c] !== hierarchy.depth[parent] + 1) {
      throw new Error(`Community ${c} has invalid depth.`);
    }
    childCountByCommunity[parent]++;
  }

  for (let c = 0; c < communityCount; c++) {
    let sum = 0;
    for (let k = hierarchy.childOffsets[c]; k < hierarchy.childOffsets[c + 1]; k++) {
      const child = hierarchy.children[k];
      if (child <= 0 || child >= communityCount) {
        throw new Error(`Invalid child community index ${child}.`);
      }
      if (seenChild[child]) throw new Error(`Duplicate child community ${child}.`);
      seenChild[child] = 1;
      if (hierarchy.parent[child] !== c) {
        throw new Error(`Child ${child} parent mismatch.`);
      }
      sum += hierarchy.subtreeSize[child];
    }
    if (childCountByCommunity[c] > 0 && sum !== hierarchy.subtreeSize[c]) {
      throw new Error(`Community ${c} child sizes do not sum to subtree size.`);
    }
  }

  const leafCount = hierarchy.leafCommunityIds.length;
  if (leafCount <= 0) throw new Error("Hierarchy has no leaf communities.");
  if (hierarchy.leafSlotOfCommunity.length !== communityCount) {
    throw new Error("leafSlotOfCommunity has wrong length.");
  }
  if (hierarchy.leafMemberOffsets.length !== leafCount + 1) {
    throw new Error("leafMemberOffsets has wrong length.");
  }
  if (hierarchy.leafMembers.length !== nodeCount) {
    throw new Error("leafMembers length does not match node count.");
  }
  if (hierarchy.leafCommunityOfNode.length !== nodeCount) {
    throw new Error("leafCommunityOfNode length does not match node count.");
  }

  for (let slot = 0; slot < leafCount; slot++) {
    const leafId = hierarchy.leafCommunityIds[slot];
    if (hierarchy.leafSlotOfCommunity[leafId] !== slot) {
      throw new Error("Leaf community slot mapping is inconsistent.");
    }
    const start = hierarchy.leafMemberOffsets[slot];
    const end = hierarchy.leafMemberOffsets[slot + 1];
    if (end - start !== hierarchy.subtreeSize[leafId]) {
      throw new Error(`Leaf community ${leafId} member count mismatch.`);
    }
  }

  const seenNode = new Uint8Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const node = hierarchy.leafMembers[i];
    if (node < 0 || node >= nodeCount) throw new Error("Invalid node in leafMembers.");
    if (seenNode[node]) throw new Error(`Node ${node} appears in multiple leaves.`);
    seenNode[node] = 1;
    if (hierarchy.leafCommunityOfNode[node] !== hierarchy.leafCommunityOfNode[node]) {
      throw new Error("Leaf assignment mismatch.");
    }
  }
  for (let node = 0; node < nodeCount; node++) {
    const leaf = hierarchy.leafCommunityOfNode[node];
    const slot = hierarchy.leafSlotOfCommunity[leaf];
    if (slot < 0) throw new Error(`Node ${node} is not assigned to a leaf.`);
  }
}
