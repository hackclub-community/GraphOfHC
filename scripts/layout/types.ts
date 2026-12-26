import type * as CSRF from "./initialization";

export type Graph = CSRF.Graph;
export type CSR = CSRF.CSR;
export type AdjList = number[][];

export interface CommunalGraph extends Graph {
  CSR: CSRF.CSR & {
    communityOf: number[];
  };
}

/** Read-only view over any CSR-like graph (plain arrays or typed arrays). */
export interface CSRView {
  offsets: ArrayLike<number>;
  neighbors: ArrayLike<number>;
  weights: ArrayLike<number>;
}

/** Compact typed-array CSR used by the layout engine. */
export interface TypedCSR {
  offsets: Uint32Array;
  neighbors: Uint32Array;
  weights: Float64Array;
}

/** CSR for a community supergraph. Weights are normalized; rawWeights are sums. */
export interface Supergraph extends TypedCSR {
  nodeCount: number;
  rawWeights: Float64Array;
}

export interface CommunityRadiusConfig {
  communityRadiusScale: number;
  projectRadius: number;
  padding: number;
  minCommunityRadius?: number;
}

export interface ForceAtlas2Config {
  iterations: number;
  repulsion: number;
  attraction: number;
  gravity: number;
  damping: number;
  collisionStrength: number;
  collisionPadding?: number;
  convergenceThreshold: number;
  seed: number;
  barnesHutThreshold: number;
  barnesHutTheta: number;
  timeStep?: number;
  maxStep?: number;
  epsilon?: number;
}

export interface ColorConfig {
  background: string;
  palette: {
    minimumLightness: number;
    maximumLightness: number;
    minimumChroma: number;
    maximumChroma: number;
    /** Starting OKLCH hue in degrees for the top-level palette. */
    baseHue?: number;
    /** Hue advancement in degrees between successive top-level communities. */
    hueStep?: number;
  };
  hierarchy: {
    lightnessVariation: number;
    chromaVariation: number;
    hueVariation: number;
  };
  edges: {
    intraCommunity: boolean;
    interCommunity: string;
    siblingCommunity: boolean;
    /** Chroma multiplier applied to a parent color for sibling edges. */
    siblingChromaScale?: number;
    /** Lightness offset applied to a parent color for sibling edges. */
    siblingLightnessShift?: number;
  };
}

export interface LayoutConfig {
  seed: number;
  hierarchy: {
    resolution: number;
    seed: number;
    minCommunitySize: number;
    maxDepth: number;
  };
  forceAtlas2: ForceAtlas2Config;
  geometry: CommunityRadiusConfig;
  color: ColorConfig;
  export: {
    outputPath: string;
    deduplicateUndirectedEdges: boolean;
    nodeRadiusScale: number;
  };
}

export interface LayoutState {
  x: Float64Array;
  y: Float64Array;
  vx: Float64Array;
  vy: Float64Array;
  fx: Float64Array;
  fy: Float64Array;
  mass: Float64Array;
  radius: Float64Array;
}

/** Flattened community hierarchy. Root is community 0. */
export interface CommunityHierarchy {
  nodeCount: number;
  communityCount: number;
  rootCommunityId: number;

  parent: Int32Array;
  depth: Uint32Array;
  childOffsets: Uint32Array;
  children: Uint32Array;
  subtreeSize: Uint32Array;

  leafCommunityOfNode: Uint32Array;
  leafCommunityIds: Uint32Array;
  leafSlotOfCommunity: Int32Array;
  leafMemberOffsets: Uint32Array;
  leafMembers: Uint32Array;
}

export interface YswsEntry {
  id: string;
  ysws: string;
  code_url: string;
  description: string;
  demo_url: string;
  hours: number;
  name: string;
}

export interface Edge {
  id: string;
  weight: number;
}

export type JsonGraph = Record<string, Edge[]>;

export interface RenderNode extends YswsEntry {
  x: number;
  y: number;
  radius: number;
  communityId: number;
  color: string;
}

export interface RenderEdge {
  source: string;
  target: string;
  weight: number;
  startxy: [number, number];
  endxy: [number, number];
  color: string;
}

export interface RenderPayload {
  metadata: {
    length: number;
    breadth: number;
    generatedAt: string;
    nodeCount: number;
    edgeCount: number;
  };
  nodes: RenderNode[];
  edges: RenderEdge[];
}
