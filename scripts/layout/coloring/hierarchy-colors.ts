import type { ColorConfig, CommunityHierarchy } from "../types";
import {
  clamp,
  circularHueDistance,
  hexToOklch,
  normalizeHue,
  oklchToHex,
  type OklchColor,
} from "./color-utils";
import { generateTopLevelPalette } from "./palette";
import { validateCommunityColorAssignment } from "./validate-colors";

export interface CommunityColorAssignment {
  colorByCommunity: string[];
  siblingEdgeColorByCommunity: string[];
  stableKeyByCommunity: string[];
  rootCommunityId: number;
}

function absorbString(state: { h1: number; h2: number }, value: string): void {
  let h1 = state.h1;
  let h2 = state.h2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ code, 2246822519) >>> 0;
  }
  // Separator so different part boundaries hash differently.
  h1 = Math.imul(h1 ^ 0xff, 16777619) >>> 0;
  h2 = Math.imul(h2 ^ 0xff, 2246822519) >>> 0;
  state.h1 = h1;
  state.h2 = h2;
}

function hashParts(prefix: string, parts: readonly string[]): string {
  const state = { h1: 2166136261 >>> 0, h2: 2654435769 >>> 0 };
  absorbString(state, prefix);
  absorbString(state, String(parts.length));
  for (let i = 0; i < parts.length; i++) absorbString(state, parts[i]);
  return (
    state.h1.toString(16).padStart(8, "0") +
    state.h2.toString(16).padStart(8, "0")
  );
}

/**
 * Derives deterministic stable identifiers for communities from the sorted
 * project ids they contain. Unaffected subtrees keep the same key when the
 * hierarchy changes elsewhere.
 */
export function computeCommunityStableKeys(
  hierarchy: CommunityHierarchy,
  nodeIndexToId: readonly string[]
): string[] {
  const { nodeCount, communityCount, parent, childOffsets, children } = hierarchy;
  if (nodeIndexToId.length !== nodeCount) {
    throw new Error(
      `nodeIndexToId length ${nodeIndexToId.length} does not match hierarchy nodeCount ${nodeCount}.`
    );
  }
  const keys = new Array<string>(communityCount);

  for (let slot = 0; slot < hierarchy.leafCommunityIds.length; slot++) {
    const leafId = hierarchy.leafCommunityIds[slot];
    const start = hierarchy.leafMemberOffsets[slot];
    const end = hierarchy.leafMemberOffsets[slot + 1];
    const ids: string[] = new Array(end - start);
    for (let i = start; i < end; i++) {
      const node = hierarchy.leafMembers[i];
      ids[i - start] = nodeIndexToId[node];
    }
    ids.sort();
    keys[leafId] = hashParts("L", ids);
  }

  // Parents are created before their descendants, so descending community id
  // guarantees all children have keys before their parent is processed.
  for (let c = communityCount - 1; c >= 0; c--) {
    if (keys[c] !== undefined) continue;
    const childKeys: string[] = [];
    for (let k = childOffsets[c]; k < childOffsets[c + 1]; k++) {
      const child = children[k];
      const key = keys[child];
      if (key === undefined) {
        throw new Error(`Hierarchy child ${child} of community ${c} has no stable key.`);
      }
      childKeys.push(key);
    }
    childKeys.sort();
    keys[c] = hashParts("I", childKeys);
  }

  for (let c = 0; c < communityCount; c++) {
    if (keys[c] === undefined) {
      throw new Error(`Community ${c} (parent ${parent[c]}) is disconnected from leaves.`);
    }
  }
  return keys;
}

function halton(index: number, base: number): number {
  let result = 0;
  let fraction = 1;
  let n = index;
  while (n > 0) {
    fraction /= base;
    result += fraction * (n % base);
    n = Math.floor(n / base);
  }
  return result;
}

function signedHalton(index: number, base: number): number {
  return halton(index, base) * 2 - 1;
}

function signedHueDifference(hue: number, referenceHue: number): number {
  const difference = normalizeHue(hue) - normalizeHue(referenceHue);
  if (difference > 180) return difference - 360;
  if (difference < -180) return difference + 360;
  return difference;
}

function sortedChildrenByCommunity(
  hierarchy: CommunityHierarchy,
  stableKeys: readonly string[]
): number[][] {
  const sorted: number[][] = new Array(hierarchy.communityCount);
  for (let c = 0; c < hierarchy.communityCount; c++) {
    const list: number[] = [];
    for (let k = hierarchy.childOffsets[c]; k < hierarchy.childOffsets[c + 1]; k++) {
      list.push(hierarchy.children[k]);
    }
    list.sort((a, b) => {
      const keyA = stableKeys[a];
      const keyB = stableKeys[b];
      if (keyA < keyB) return -1;
      if (keyA > keyB) return 1;
      return a - b;
    });
    sorted[c] = list;
  }
  return sorted;
}

function makeUniqueChildColor(
  initial: OklchColor,
  parentHex: string,
  familyHue: number,
  usedHex: ReadonlySet<string>,
  config: ColorConfig
): OklchColor {
  const minL = config.palette.minimumLightness;
  const maxL = config.palette.maximumLightness;
  const minC = config.palette.minimumChroma;
  const maxC = config.palette.maximumChroma;
  const hueVariation = config.hierarchy.hueVariation;

  const lightnessOffsets = [0, 0.015, -0.015, 0.03, -0.03, 0.045, -0.045];
  const hueOffsets = [0, 2, -2, 4, -4, 6, -6];
  const chromaOffsets = [0, 0.015, -0.015, 0.03, -0.03];

  for (const dL of lightnessOffsets) {
    for (const dH of hueOffsets) {
      for (const dC of chromaOffsets) {
        const familyOffset = signedHueDifference(initial.h, familyHue);
        const hueOffset = clamp(familyOffset + dH, -hueVariation, hueVariation);
        const candidate: OklchColor = {
          l: clamp(initial.l + dL, minL, maxL),
          c: clamp(initial.c + dC, minC, maxC),
          h: normalizeHue(familyHue + hueOffset),
        };
        const hex = oklchToHex(candidate);
        if (hex !== parentHex && !usedHex.has(hex)) {
          return candidate;
        }
      }
    }
  }

  throw new Error(
    `Unable to assign a distinguishable sibling color near hue ${familyHue.toFixed(2)}.`
  );
}

/**
 * Assigns a deterministic color to every community in the hierarchy.
 *
 * Top-level communities receive golden-angle-spaced palette hues. Descendants
 * derive their color from their parent using low-discrepancy sibling offsets,
 * while hue is clamped around the top-level family hue so repeated levels
 * cannot drift cumulatively.
 */
export function assignHierarchyColors(
  hierarchy: CommunityHierarchy,
  nodeIndexToId: readonly string[],
  config: ColorConfig
): CommunityColorAssignment {
  const { communityCount, parent, rootCommunityId } = hierarchy;
  const stableKeys = computeCommunityStableKeys(hierarchy, nodeIndexToId);
  const sortedChildren = sortedChildrenByCommunity(hierarchy, stableKeys);

  const colorByCommunity = new Array<string>(communityCount).fill("");
  const siblingEdgeColorByCommunity = new Array<string>(communityCount).fill("");
  const oklchByCommunity = new Array<OklchColor | undefined>(communityCount);
  const familyHueByCommunity = new Float64Array(communityCount);

  const rootChildren = sortedChildren[rootCommunityId] ?? [];
  const palette = generateTopLevelPalette(rootChildren.length, config);
  const usedHexGlobal = new Set<string>();

  if (rootChildren.length === 0) {
    const base = palette[0] ?? {
      l: (config.palette.minimumLightness + config.palette.maximumLightness) / 2,
      c: Math.min(config.palette.minimumChroma, 0.05),
      h: config.palette.baseHue ?? 25,
    };
    const hex = oklchToHex(base);
    oklchByCommunity[rootCommunityId] = base;
    colorByCommunity[rootCommunityId] = hex;
    familyHueByCommunity[rootCommunityId] = base.h;
    usedHexGlobal.add(hex);
  } else {
    const rootNeutral = hexToOklch(config.edges.interCommunity);
    oklchByCommunity[rootCommunityId] = rootNeutral;
    colorByCommunity[rootCommunityId] = config.edges.interCommunity.toUpperCase();
    familyHueByCommunity[rootCommunityId] = rootNeutral.h;
    usedHexGlobal.add(colorByCommunity[rootCommunityId]);

    for (let i = 0; i < rootChildren.length; i++) {
      const communityId = rootChildren[i];
      let base = palette[i];
      let hex = oklchToHex(base);
      // Extremely defensive: ensure top-level colors stay globally distinct.
      let attempt = 0;
      while (usedHexGlobal.has(hex) && attempt < 24) {
        attempt++;
        const shift = attempt % 2 === 0 ? 0.02 : -0.02;
        base = {
          ...base,
          l: clamp(
            base.l + shift * Math.ceil(attempt / 2),
            config.palette.minimumLightness,
            config.palette.maximumLightness
          ),
        };
        hex = oklchToHex(base);
      }
      if (usedHexGlobal.has(hex)) {
        throw new Error(`Unable to assign distinct top-level color to community ${communityId}.`);
      }
      usedHexGlobal.add(hex);
      oklchByCommunity[communityId] = base;
      colorByCommunity[communityId] = hex;
      familyHueByCommunity[communityId] = base.h;
    }
  }

  const stack: number[] = rootChildren.slice().reverse();
  const minL = config.palette.minimumLightness;
  const maxL = config.palette.maximumLightness;
  const minC = config.palette.minimumChroma;
  const maxC = config.palette.maximumChroma;
  const { lightnessVariation, chromaVariation, hueVariation } = config.hierarchy;

  while (stack.length > 0) {
    const communityId = stack.pop()!;
    const childList = sortedChildren[communityId];
    if (childList.length === 0) continue;

    const parentColor = oklchByCommunity[communityId];
    if (parentColor === undefined) {
      throw new Error(`Community ${communityId} has no assigned parent color.`);
    }
    const parentHex = colorByCommunity[communityId];
    const familyHue = familyHueByCommunity[communityId];

    for (let rank = 0; rank < childList.length; rank++) {
      const childId = childList[rank];
      const uL = signedHalton(rank + 1, 2);
      const uH = signedHalton(rank + 1, 3);
      const uC = signedHalton(rank + 1, 5);

      const parentHueOffset = clamp(
        signedHueDifference(parentColor.h, familyHue),
        -hueVariation,
        hueVariation
      );
      const hueOffset = clamp(
        parentHueOffset + uH * hueVariation * 0.5,
        -hueVariation,
        hueVariation
      );

      const initial: OklchColor = {
        l: clamp(parentColor.l + uL * lightnessVariation * 0.5, minL, maxL),
        c: clamp(parentColor.c + uC * chromaVariation * 0.5, minC, maxC),
        h: normalizeHue(familyHue + hueOffset),
      };

      const chosen = makeUniqueChildColor(
        initial,
        parentHex,
        familyHue,
        usedHexGlobal,
        config
      );
      const hex = oklchToHex(chosen);
      usedHexGlobal.add(hex);

      oklchByCommunity[childId] = chosen;
      colorByCommunity[childId] = hex;
      familyHueByCommunity[childId] = familyHue;
      stack.push(childId);
    }
    // Reverse push so traversal order is stable, though assignment is keyed by rank.
    const start = stack.length - childList.length;
    if (start >= 0) {
      const segment = stack.splice(start, childList.length).reverse();
      stack.push(...segment);
    }
  }

  const siblingChromaScale = config.edges.siblingChromaScale ?? 0.45;
  const siblingLightnessShift = config.edges.siblingLightnessShift ?? -0.02;
  for (let c = 0; c < communityCount; c++) {
    const base = oklchByCommunity[c];
    if (base === undefined || colorByCommunity[c] === "") {
      throw new Error(`Community ${c} was not assigned a color.`);
    }
    siblingEdgeColorByCommunity[c] = oklchToHex({
      l: clamp(base.l + siblingLightnessShift, 0, 1),
      c: Math.max(0, base.c * siblingChromaScale),
      h: base.h,
    });
  }

  const assignment: CommunityColorAssignment = {
    colorByCommunity,
    siblingEdgeColorByCommunity,
    stableKeyByCommunity: stableKeys,
    rootCommunityId,
  };
  validateCommunityColorAssignment(hierarchy, assignment, config);
  return assignment;
}

/** Exposed for diagnostics/tests: max hue distance from the top-level family hue. */
export function maxCommunityHueDrift(
  hierarchy: CommunityHierarchy,
  assignment: CommunityColorAssignment
): number {
  const familyHue = new Float64Array(hierarchy.communityCount);
  let maxDrift = 0;
  for (let c = 0; c < hierarchy.communityCount; c++) {
    const parent = hierarchy.parent[c];
    const ownHue = hexToOklch(assignment.colorByCommunity[c]).h;
    if (parent < 0 || parent === hierarchy.rootCommunityId) {
      familyHue[c] = ownHue;
    } else {
      familyHue[c] = familyHue[parent];
      const drift = circularHueDistance(ownHue, familyHue[c]);
      if (drift > maxDrift) maxDrift = drift;
    }
  }
  return maxDrift;
}
