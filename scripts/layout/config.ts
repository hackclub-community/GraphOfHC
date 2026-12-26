import * as path from "path";
import type { ColorConfig, LayoutConfig } from "./types";
import { DEFAULT_FORCE_ATLAS2_CONFIG } from "./forceatlas2";

// Resolve generated artifacts relative to the repository root, not process.cwd().
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const GENERATED_DIR = path.join(PROJECT_ROOT, "generated");

export const GENERATED_DIRECTORY = GENERATED_DIR;
export const DEFAULT_GRAPH_INPUT = path.join(GENERATED_DIR, "graph.json");
export const DEFAULT_ENTRIES_INPUT = path.join(GENERATED_DIR, "ysws_entries.json");
export const DEFAULT_OUTPUT_PATH = path.join(GENERATED_DIR, "render.json");

export const DEFAULT_COLOR_CONFIG: ColorConfig = {
  background: "#0B1020",
  palette: {
    minimumLightness: 0.54,
    maximumLightness: 0.78,
    minimumChroma: 0.07,
    maximumChroma: 0.17,
    baseHue: 25,
    hueStep: 137.50776405003785,
  },
  hierarchy: {
    lightnessVariation: 0.12,
    chromaVariation: 0.05,
    hueVariation: 12,
  },
  edges: {
    intraCommunity: true,
    interCommunity: "#6B7280",
    siblingCommunity: true,
    siblingChromaScale: 0.45,
    siblingLightnessShift: -0.02,
  },
};

export const DEFAULT_LAYOUT_CONFIG: LayoutConfig = {
  seed: 2702,
  hierarchy: {
    resolution: 0.7,
    seed: 2702,
    minCommunitySize: 1000,
    maxDepth: 4,
  },
  forceAtlas2: { ...DEFAULT_FORCE_ATLAS2_CONFIG, seed: 2702 },
  geometry: {
    communityRadiusScale: 10,
    projectRadius: 1,
    padding: 1,
    minCommunityRadius: 0,
  },
  color: DEFAULT_COLOR_CONFIG,
  export: {
    outputPath: DEFAULT_OUTPUT_PATH,
    deduplicateUndirectedEdges: true,
    nodeRadiusScale: 1.3,
  },
};
