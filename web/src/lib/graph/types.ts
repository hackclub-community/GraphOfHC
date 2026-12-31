export const DEFAULT_NODE_COLOR = '#d3d3d3';
export const DEFAULT_EDGE_COLOR = '#808080';

export interface GraphNodeMeta {
	id: string;
	name?: string;
	ysws?: string;
	code_url?: string;
	demo_url?: string;
	description?: string;
	creator?: string;
	hours?: number | string;
	color?: string;
	yswsColor?: string;
}

export interface HoveredNode extends GraphNodeMeta {
	index: number;
	/** The color the node is actually being drawn with. */
	displayColor: string;
}

export interface Camera {
	width: number;
	height: number;
	scale: number;
	offsetX: number;
	offsetY: number;
	/** Scale at which the whole graph fits on screen; used as the zoom baseline. */
	fitScale: number;
}

export interface RenderStats {
	nodeCount: number;
	edgeCount: number;
	nodesDrawn: number;
	edgesDrawn: number;
	nodeBudgetStart: number;
	quality: number;
}

export interface WorldBounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

export interface SpatialGrid {
	minX: number;
	minY: number;
	cellSize: number;
	invCellSize: number;
	cols: number;
	rows: number;
	start: Uint32Array;
	items: Uint32Array;
}

/**
 * Columnar graph data. All typed arrays are transferred from the loader worker,
 * so the main thread never owns hundreds of thousands of JS objects.
 */
export interface PackedGraph {
	generation: number;
	nodeCount: number;
	edgeCount: number;

	/** x, y, radius interleaved per node. Sorted from least to most important. */
	nodePosRadius: Float32Array;
	/** Palette indices into Palette. */
	nodeColorId: Uint32Array;
	nodeYswsColorId: Uint32Array;
	/** x1, y1, x2, y2 interleaved per edge. Sorted from weakest to strongest. */
	edgePoints: Float32Array;
	edgeColorId: Uint32Array;

	/** CSR adjacency, strongest edges first per node. */
	adjStart: Uint32Array;
	adjNeighbors: Uint32Array;

	grid: SpatialGrid;
	bounds: WorldBounds;

	/** CSS color strings; ids 0 and 1 are the node and edge defaults. */
	palette: string[];
	defaultNodeColorId: number;
	defaultEdgeColorId: number;
}

/** Resolved palette, ready for packed RGBA vertex attributes. */
export interface ResolvedPalette {
	rgba: Uint8Array;
	valid: Uint8Array;
}

export interface LoadProgress {
	stage: string;
	percent?: number;
}

export type WorkerRequest = { type: 'load'; url: string };

export type WorkerResponse =
	| { type: 'progress'; stage: string; percent?: number }
	| {
			type: 'loaded';
			graph: Omit<PackedGraph, 'generation'>;
	  }
	| { type: 'meta'; requestId: number; meta: GraphNodeMeta | null }
	| { type: 'error'; message: string };

export interface LoadedGraph {
	graph: PackedGraph;
	getNodeMeta(index: number): Promise<GraphNodeMeta | null>;
	destroy(): void;
}

export interface GraphLoadHandle {
	promise: Promise<LoadedGraph>;
	cancel(): void;
}
