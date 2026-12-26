import type { CommunityHierarchy } from "../types";
import { assertValidHexColor } from "./color-utils";

/**
 * Resolves each project node to its leaf community color.
 * Returns an array indexed by node index.
 */
export function resolveNodeColors(
  hierarchy: CommunityHierarchy,
  colorByCommunity: readonly string[]
): string[] {
  const nodeCount = hierarchy.nodeCount;
  const colors = new Array<string>(nodeCount);

  for (let node = 0; node < nodeCount; node++) {
    const leafId = hierarchy.leafCommunityOfNode[node];
    if (leafId < 0 || leafId >= colorByCommunity.length) {
      throw new Error(`Node ${node} references invalid leaf community ${leafId}.`);
    }
    if (hierarchy.leafSlotOfCommunity[leafId] < 0) {
      throw new Error(`Node ${node} is not assigned to a leaf community (${leafId}).`);
    }
    const color = colorByCommunity[leafId];
    colors[node] = assertValidHexColor(
      color,
      `Color for leaf community ${leafId} (node ${node})`
    );
  }

  return colors;
}
