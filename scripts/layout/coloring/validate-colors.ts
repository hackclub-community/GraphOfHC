import type { ColorConfig, CommunityHierarchy } from "../types";
import {
  assertValidHexColor,
  circularHueDistance,
  hexToOklch,
} from "./color-utils";
import type { CommunityColorAssignment } from "./hierarchy-colors";

export function validateColorConfig(config: ColorConfig): void {
  assertValidHexColor(config.background, "color.background");
  assertValidHexColor(config.edges.interCommunity, "color.edges.interCommunity");

  const {
    minimumLightness,
    maximumLightness,
    minimumChroma,
    maximumChroma,
  } = config.palette;
  if (
    !(minimumLightness >= 0 && minimumLightness <= 1) ||
    !(maximumLightness >= 0 && maximumLightness <= 1) ||
    maximumLightness < minimumLightness
  ) {
    throw new Error("Invalid color palette lightness range.");
  }
  if (
    !(minimumChroma >= 0) ||
    !(maximumChroma >= 0) ||
    maximumChroma < minimumChroma
  ) {
    throw new Error("Invalid color palette chroma range.");
  }
  if (
    !Number.isFinite(config.palette.baseHue ?? 0) ||
    !Number.isFinite(config.palette.hueStep ?? 0)
  ) {
    throw new Error("Invalid color palette hue parameters.");
  }

  const { lightnessVariation, chromaVariation, hueVariation } = config.hierarchy;
  if (
    !(lightnessVariation >= 0) ||
    !(chromaVariation >= 0) ||
    !(hueVariation >= 0) ||
    hueVariation > 180
  ) {
    throw new Error("Invalid hierarchy color variation parameters.");
  }

  const siblingChromaScale = config.edges.siblingChromaScale ?? 0.45;
  const siblingLightnessShift = config.edges.siblingLightnessShift ?? -0.02;
  if (
    !Number.isFinite(siblingChromaScale) ||
    siblingChromaScale < 0 ||
    !Number.isFinite(siblingLightnessShift)
  ) {
    throw new Error("Invalid sibling edge color parameters.");
  }
}

function familyHueByCommunity(
  hierarchy: CommunityHierarchy,
  colorByCommunity: readonly string[]
): Float64Array {
  const familyHue = new Float64Array(hierarchy.communityCount);
  for (let c = 0; c < hierarchy.communityCount; c++) {
    let top = c;
    while (
      hierarchy.parent[top] >= 0 &&
      hierarchy.parent[top] !== hierarchy.rootCommunityId
    ) {
      top = hierarchy.parent[top];
    }
    familyHue[c] = hexToOklch(colorByCommunity[top]).h;
  }
  return familyHue;
}

/**
 * Validates community-level color invariants before rendering:
 * - every community has a valid #RRGGBB color
 * - every sibling set has distinct colors
 * - child hues stay within the top-level family's configured hue variation
 */
export function validateCommunityColorAssignment(
  hierarchy: CommunityHierarchy,
  assignment: CommunityColorAssignment,
  config: ColorConfig
): void {
  validateColorConfig(config);
  const { communityCount } = hierarchy;
  const { colorByCommunity } = assignment;
  if (colorByCommunity.length !== communityCount) {
    throw new Error(
      `Community color count ${colorByCommunity.length} does not match communityCount ${communityCount}.`
    );
  }
  for (let c = 0; c < communityCount; c++) {
    assertValidHexColor(colorByCommunity[c], `Community ${c} color`);
  }

  for (let parent = 0; parent < communityCount; parent++) {
    const start = hierarchy.childOffsets[parent];
    const end = hierarchy.childOffsets[parent + 1];
    const seen = new Set<string>();
    for (let k = start; k < end; k++) {
      const child = hierarchy.children[k];
      const color = colorByCommunity[child];
      if (seen.has(color)) {
        throw new Error(
          `Sibling communities under ${parent} share the same color ${color}.`
        );
      }
      seen.add(color);
    }
  }

  const familyHue = familyHueByCommunity(hierarchy, colorByCommunity);
  const tolerance = 5;
  for (let c = 0; c < communityCount; c++) {
    const parent = hierarchy.parent[c];
    if (parent < 0 || parent === hierarchy.rootCommunityId) continue;
    const hue = hexToOklch(colorByCommunity[c]).h;
    const drift = circularHueDistance(hue, familyHue[c]);
    if (drift > config.hierarchy.hueVariation + tolerance) {
      throw new Error(
        `Community ${c} hue drifted ${drift.toFixed(2)}° from its family hue (limit ${config.hierarchy.hueVariation}°).`
      );
    }
  }

  // Sibling distinguishability is enforced by the unique-color checks above:
  // every sibling set has pairwise distinct #RRGGBB values.
}
