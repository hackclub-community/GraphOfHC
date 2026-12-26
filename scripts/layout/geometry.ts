import type {
  CommunityHierarchy,
  CommunityRadiusConfig,
  CSRView,
  TypedCSR,
} from "./types";

export const DEFAULT_COMMUNITY_RADIUS_CONFIG: CommunityRadiusConfig = {
  communityRadiusScale: 10,
  projectRadius: 1,
  padding: 1,
  minCommunityRadius: 0,
};

/**
 * Allocates a circular region to every community using R_c = k * sqrt(|C_c|).
 */
export function computeCommunityRadii(
  hierarchy: CommunityHierarchy,
  config: CommunityRadiusConfig = DEFAULT_COMMUNITY_RADIUS_CONFIG
): Float64Array {
  const radii = new Float64Array(hierarchy.communityCount);
  const scale = config.communityRadiusScale;
  const minimum = Math.max(0, config.minCommunityRadius ?? 0);
  if (!(scale > 0) || !Number.isFinite(scale)) {
    throw new Error("communityRadiusScale must be a positive finite number.");
  }
  for (let c = 0; c < hierarchy.communityCount; c++) {
    const size = hierarchy.subtreeSize[c];
    const radius = scale * Math.sqrt(size);
    radii[c] = Math.max(minimum, radius);
  }
  return radii;
}

export function validateGeometryConfig(config: CommunityRadiusConfig): void {
  if (!(config.communityRadiusScale > 0) || !Number.isFinite(config.communityRadiusScale)) {
    throw new Error("Invalid communityRadiusScale.");
  }
  if (!(config.projectRadius > 0) || !Number.isFinite(config.projectRadius)) {
    throw new Error("Invalid projectRadius.");
  }
  if (!(config.padding >= 0) || !Number.isFinite(config.padding)) {
    throw new Error("Invalid geometry padding.");
  }
}
