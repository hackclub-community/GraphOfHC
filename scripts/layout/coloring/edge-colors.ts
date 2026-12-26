import type { ColorConfig, CommunityHierarchy } from "../types";
import { assertValidHexColor } from "./color-utils";
import type { CommunityColorAssignment } from "./hierarchy-colors";

export type EdgeColorResolver = (sourceNode: number, targetNode: number) => string;

/**
 * Builds an O(1)-per-edge color resolver from cached community mappings.
 */
export function createEdgeColorResolver(
  hierarchy: CommunityHierarchy,
  assignment: CommunityColorAssignment,
  config: ColorConfig
): EdgeColorResolver {
  const interCommunity = assertValidHexColor(
    config.edges.interCommunity,
    "edges.interCommunity"
  );
  const { colorByCommunity, siblingEdgeColorByCommunity } = assignment;
  const { parent, rootCommunityId, leafCommunityOfNode } = hierarchy;
  const { intraCommunity, siblingCommunity } = config.edges;

  // Validate cached colors once before processing edges.
  for (let c = 0; c < colorByCommunity.length; c++) {
    assertValidHexColor(colorByCommunity[c], `Community ${c} color`);
    assertValidHexColor(
      siblingEdgeColorByCommunity[c],
      `Sibling edge color for community ${c}`
    );
  }

  return (sourceNode: number, targetNode: number): string => {
    const sourceCommunity = leafCommunityOfNode[sourceNode];
    const targetCommunity = leafCommunityOfNode[targetNode];

    if (sourceCommunity === targetCommunity) {
      return intraCommunity
        ? colorByCommunity[sourceCommunity]
        : interCommunity;
    }

    if (siblingCommunity) {
      const sourceParent = parent[sourceCommunity];
      const targetParent = parent[targetCommunity];
      if (
        sourceParent >= 0 &&
        sourceParent === targetParent &&
        sourceParent !== rootCommunityId
      ) {
        return siblingEdgeColorByCommunity[sourceParent];
      }
    }

    return interCommunity;
  };
}
