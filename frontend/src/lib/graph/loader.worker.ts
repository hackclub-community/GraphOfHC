import { COLORS } from '../colors';
import {
	DEFAULT_EDGE_COLOR,
	DEFAULT_NODE_COLOR,
	type GraphNodeMeta,
	type PackedGraph,
	type WorkerRequest,
	type WorkerResponse
} from './types';

interface SourceNode {
	id: string;
	name?: string;
	ysws?: string;
	code_url?: string;
	demo_url?: string;
	description?: string;
	hours?: number | string;
	color?: string;
	x: number;
	y: number;
	radius?: number;
}

interface SourceEdge {
	source: string;
	target: string;
	weight?: number;
	color?: string;
}

interface SourceData {
	nodes?: SourceNode[];
	edges?: SourceEdge[];
}

let nodeMetas: SourceNode[] = [];

function post(message: WorkerResponse, transfer?: Transferable[]) {
	const scope = self as unknown as {
		postMessage(message: unknown, transfer?: Transferable[]): void;
	};
	if (transfer && transfer.length > 0) scope.postMessage(message, transfer);
	else scope.postMessage(message);
}

function progress(stage: string, percent?: number) {
	post({ type: 'progress', stage, percent });
}

function makePalette() {
	const palette: string[] = [DEFAULT_NODE_COLOR, DEFAULT_EDGE_COLOR];
	const ids = new Map<string, number>([
		[DEFAULT_NODE_COLOR, 0],
		[DEFAULT_EDGE_COLOR, 1]
	]);

	const intern = (color: unknown, fallbackId: number): number => {
		if (typeof color !== 'string') return fallbackId;
		const value = color.trim();
		if (!value) return fallbackId;
		const existing = ids.get(value);
		if (existing !== undefined) return existing;
		const id = palette.length;
		palette.push(value);
		ids.set(value, id);
		return id;
	};

	return { palette, intern };
}

async function loadGraph(url: string) {
	progress('Reading graph data');
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Failed to load ${url}: ${response.status} ${response.statusText}`);
	}

	const data = (await response.json()) as SourceData;
	progress('Packing nodes and colors');

	const { palette, intern } = makePalette();
	const defaultNodeId = 0;
	const defaultEdgeId = 1;

	const sourceNodes = Array.isArray(data.nodes) ? data.nodes : [];
	const sourceEdges = Array.isArray(data.edges) ? data.edges : [];

	// Keep valid, uniquely identified nodes. Map their string ids to a dense index.
	const rawNodes: SourceNode[] = [];
	const idToRaw = new Map<string, number>();
	for (const node of sourceNodes) {
		if (!node || typeof node.id !== 'string') continue;
		if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
		if (idToRaw.has(node.id)) continue;
		idToRaw.set(node.id, rawNodes.length);
		rawNodes.push(node);
	}
	const rawCount = rawNodes.length;

	const rawEdgeCount = sourceEdges.length;
	const tempSource = new Uint32Array(rawEdgeCount);
	const tempTarget = new Uint32Array(rawEdgeCount);
	const tempWeight = new Float32Array(rawEdgeCount);
	const tempColor = new Uint32Array(rawEdgeCount);
	const rawDegree = new Uint32Array(rawCount);

	let edgeCount = 0;
	for (const edge of sourceEdges) {
		if (!edge) continue;
		const sourceRaw = idToRaw.get(edge.source);
		const targetRaw = idToRaw.get(edge.target);
		if (sourceRaw === undefined || targetRaw === undefined || sourceRaw === targetRaw) continue;

		const weight = Number.isFinite(edge.weight)
			? Math.max(0.0001, Math.min(1, edge.weight as number))
			: 0.1;

		tempSource[edgeCount] = sourceRaw;
		tempTarget[edgeCount] = targetRaw;
		tempWeight[edgeCount] = weight;
		tempColor[edgeCount] = intern(edge.color, defaultEdgeId);
		rawDegree[sourceRaw] += 1;
		rawDegree[targetRaw] += 1;
		edgeCount += 1;
	}

	// Sort nodes from least to most visually important. The renderer draws a
	// suffix of this array, so detail controls only change the draw range.
	progress('Ranking nodes and edges');
	const rawImportance = new Float32Array(rawCount);
	for (let i = 0; i < rawCount; i += 1) {
		const radius = Math.max(0.2, Number.isFinite(rawNodes[i].radius) ? rawNodes[i].radius! : 1);
		rawImportance[i] = radius + Math.log1p(rawDegree[i]) * 0.25;
	}
	const nodeOrder = new Uint32Array(rawCount);
	for (let i = 0; i < rawCount; i += 1) nodeOrder[i] = i;
	nodeOrder.sort((a, b) => rawImportance[a] - rawImportance[b] || a - b);

	const oldToNew = new Uint32Array(rawCount);
	for (let i = 0; i < rawCount; i += 1) oldToNew[nodeOrder[i]] = i;

	const nodePosRadius = new Float32Array(rawCount * 3);
	const nodeColorId = new Uint32Array(rawCount);
	const nodeYswsColorId = new Uint32Array(rawCount);
	const sortedMetas: SourceNode[] = new Array(rawCount);

	let minX = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (let i = 0; i < rawCount; i += 1) {
		const node = rawNodes[nodeOrder[i]];
		const x = node.x;
		const y = node.y;
		const radius = Math.max(0.2, Number.isFinite(node.radius) ? node.radius! : 1);
		nodePosRadius[i * 3] = x;
		nodePosRadius[i * 3 + 1] = y;
		nodePosRadius[i * 3 + 2] = radius;
		nodeColorId[i] = intern(node.color, defaultNodeId);

		const yswsColor =
			typeof node.ysws === 'string' && COLORS[node.ysws] ? COLORS[node.ysws] : DEFAULT_NODE_COLOR;
		nodeYswsColorId[i] = intern(yswsColor, defaultNodeId);

		sortedMetas[i] = node;
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}

	// Rank edges by weight and the visual importance of their endpoints.
	const edgeOrder = new Uint32Array(edgeCount);
	const edgeScore = new Float32Array(edgeCount);
	const edgeSource = new Uint32Array(edgeCount);
	const edgeTarget = new Uint32Array(edgeCount);
	const invNodeCount = rawCount > 1 ? 1 / (rawCount - 1) : 0;

	for (let i = 0; i < edgeCount; i += 1) {
		const a = oldToNew[tempSource[i]];
		const b = oldToNew[tempTarget[i]];
		edgeSource[i] = a;
		edgeTarget[i] = b;
		edgeOrder[i] = i;
		edgeScore[i] = tempWeight[i] * 0.72 + (a + b) * 0.5 * invNodeCount * 0.28;
	}
	edgeOrder.sort((a, b) => edgeScore[a] - edgeScore[b] || a - b);

	const edgePoints = new Float32Array(edgeCount * 4);
	const edgeColorId = new Uint32Array(edgeCount);
	const finalSource = new Uint32Array(edgeCount);
	const finalTarget = new Uint32Array(edgeCount);
	const adjDegree = new Uint32Array(rawCount);

	for (let rank = 0; rank < edgeCount; rank += 1) {
		const edgeIndex = edgeOrder[rank];
		const source = edgeSource[edgeIndex];
		const target = edgeTarget[edgeIndex];
		finalSource[rank] = source;
		finalTarget[rank] = target;
		edgeColorId[rank] = tempColor[edgeIndex];

		const sourceOffset = source * 3;
		const targetOffset = target * 3;
		edgePoints[rank * 4] = nodePosRadius[sourceOffset];
		edgePoints[rank * 4 + 1] = nodePosRadius[sourceOffset + 1];
		edgePoints[rank * 4 + 2] = nodePosRadius[targetOffset];
		edgePoints[rank * 4 + 3] = nodePosRadius[targetOffset + 1];

		adjDegree[source] += 1;
		adjDegree[target] += 1;
	}

	// CSR adjacency. Filling in reverse rank order makes every neighbor list
	// strongest-first without sorting each list later.
	const adjStart = new Uint32Array(rawCount + 1);
	for (let i = 0; i < rawCount; i += 1) {
		adjStart[i + 1] = adjStart[i] + adjDegree[i];
	}
	const adjNeighbors = new Uint32Array(edgeCount * 2);
	const adjCursor = adjStart.slice(0, rawCount);
	for (let rank = edgeCount - 1; rank >= 0; rank -= 1) {
		const source = finalSource[rank];
		const target = finalTarget[rank];
		adjNeighbors[adjCursor[source]] = target;
		adjCursor[source] += 1;
		adjNeighbors[adjCursor[target]] = source;
		adjCursor[target] += 1;
	}

	// A uniform grid for O(1) hover picking, regardless of graph size.
	progress('Building spatial index');
	if (!Number.isFinite(minX)) {
		minX = 0;
		maxX = 1;
		minY = 0;
		maxY = 1;
	}
	const spanX = Math.max(1, maxX - minX);
	const spanY = Math.max(1, maxY - minY);
	const cellSize = Math.max(16, Math.max(spanX, spanY) / 256);
	const invCellSize = 1 / cellSize;
	const cols = Math.max(1, Math.ceil(spanX * invCellSize) + 1);
	const rows = Math.max(1, Math.ceil(spanY * invCellSize) + 1);
	const cellCount = cols * rows;
	const cells = new Uint32Array(rawCount);
	for (let i = 0; i < rawCount; i += 1) {
		const cx = Math.max(0, Math.min(cols - 1, Math.floor((nodePosRadius[i * 3] - minX) * invCellSize)));
		const cy = Math.max(
			0,
			Math.min(rows - 1, Math.floor((nodePosRadius[i * 3 + 1] - minY) * invCellSize))
		);
		cells[cy * cols + cx] += 1;
	}
	const gridStart = new Uint32Array(cellCount + 1);
	for (let i = 0; i < cellCount; i += 1) gridStart[i + 1] = gridStart[i] + cells[i];
	const gridCursor = gridStart.slice(0, cellCount);
	const gridItems = new Uint32Array(rawCount);
	for (let i = 0; i < rawCount; i += 1) {
		const cx = Math.max(0, Math.min(cols - 1, Math.floor((nodePosRadius[i * 3] - minX) * invCellSize)));
		const cy = Math.max(
			0,
			Math.min(rows - 1, Math.floor((nodePosRadius[i * 3 + 1] - minY) * invCellSize))
		);
		const cell = cy * cols + cx;
		gridItems[gridCursor[cell]] = i;
		gridCursor[cell] += 1;
	}

	nodeMetas = sortedMetas;

	const graph: Omit<PackedGraph, 'generation'> = {
		nodeCount: rawCount,
		edgeCount,
		nodePosRadius,
		nodeColorId,
		nodeYswsColorId,
		edgePoints,
		edgeColorId,
		adjStart,
		adjNeighbors,
		grid: {
			minX,
			minY,
			cellSize,
			invCellSize,
			cols,
			rows,
			start: gridStart,
			items: gridItems
		},
		bounds: { minX, maxX, minY, maxY },
		palette,
		defaultNodeColorId: defaultNodeId,
		defaultEdgeColorId: defaultEdgeId
	};

	const transfer: Transferable[] = [
		nodePosRadius.buffer,
		nodeColorId.buffer,
		nodeYswsColorId.buffer,
		edgePoints.buffer,
		edgeColorId.buffer,
		adjStart.buffer,
		adjNeighbors.buffer,
		gridStart.buffer,
		gridItems.buffer
	];

	post({ type: 'loaded', graph }, transfer);
}

function sendMeta(requestId: number, index: number) {
	const node = nodeMetas[index];
	if (!node) {
		post({ type: 'meta', requestId, meta: null });
		return;
	}
	const yswsColor =
		typeof node.ysws === 'string' && COLORS[node.ysws] ? COLORS[node.ysws] : DEFAULT_NODE_COLOR;
	const meta: GraphNodeMeta = {
		id: node.id,
		name: node.name,
		ysws: node.ysws,
		code_url: node.code_url,
		demo_url: node.demo_url,
		description: node.description,
		hours: node.hours,
		color: node.color,
		yswsColor
	};
	post({ type: 'meta', requestId, meta });
}

self.onmessage = (event: MessageEvent<WorkerRequest | { type: 'meta'; requestId: number; index: number }>) => {
	const message = event.data;
	if (message.type === 'load') {
		void loadGraph(message.url).catch((error: unknown) => {
			const text = error instanceof Error ? error.message : String(error);
			post({ type: 'error', message: text });
		});
	} else if (message.type === 'meta') {
		sendMeta(message.requestId, message.index);
	}
};
