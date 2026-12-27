import { COLORS } from '../colors';
import { parseBinaryGraphSource } from './binary';
import { parseGraphSource, type SourceNode } from './parser';
import {
	DEFAULT_NODE_COLOR,
	type GraphNodeMeta,
	type PackedGraph,
	type WorkerRequest,
	type WorkerResponse
} from './types';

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

async function readResponseBytes(
	response: Response,
	onProgress: (ratio: number) => void
): Promise<Uint8Array> {
	const total = Number(response.headers.get('content-length')) || 0;
	if (!response.body) return new Uint8Array(await response.arrayBuffer());

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	let lastReported = -1;

	const report = (ratio: number) => {
		const value = Math.min(0.95, ratio);
		// Posting once per network chunk floods the main thread with state updates.
		if (value - lastReported >= 0.01 || (value === 0.95 && lastReported < 0.95)) {
			lastReported = value;
			onProgress(value);
		}
	};
	const reportRawBytes = (bytes: number) => {
		report(total > 0 ? bytes / total : bytes / (8 * 1024 * 1024));
	};

	let first: ReadableStreamReadResult<Uint8Array>;
	for (;;) {
		first = await reader.read();
		if (first.done) return new Uint8Array(0);
		if (first.value && first.value.byteLength > 0) break;
	}
	const firstValue = first.value;

	// A server that sets Content-Encoding: gzip is already decompressed by fetch.
	// Sniff the bytes so a bare `.bin.gz` / `.json.gz` asset is also handled.
	const gzip = firstValue.byteLength >= 2 && firstValue[0] === 0x1f && firstValue[1] === 0x8b;
	if (gzip && typeof DecompressionStream === 'undefined') {
		throw new Error(
			'This graph is gzip-compressed, but this browser does not support DecompressionStream.'
		);
	}

	let bodyReader: ReadableStreamDefaultReader<Uint8Array>;
	let totalLength = 0;
	let decompressedBytes = 0;

	if (gzip) {
		const raw = new ReadableStream<Uint8Array>({
			start(controller) {
				received += firstValue.byteLength;
				if (total > 0) reportRawBytes(received);
				controller.enqueue(firstValue);
			},
			async pull(controller) {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
					return;
				}
				if (!value || value.byteLength === 0) return;
				received += value.byteLength;
				if (total > 0) reportRawBytes(received);
				controller.enqueue(value);
			},
			cancel(reason) {
				return reader.cancel(reason);
			}
		});
		const decompressor = new DecompressionStream('gzip') as unknown as ReadableWritablePair<
			Uint8Array,
			Uint8Array
		>;
		bodyReader = raw.pipeThrough(decompressor).getReader();
	} else {
		received += firstValue.byteLength;
		reportRawBytes(received);
		chunks.push(firstValue);
		totalLength += firstValue.byteLength;
		bodyReader = reader;
	}

	for (;;) {
		const { done, value } = await bodyReader.read();
		if (done) break;
		if (!value || value.byteLength === 0) continue;
		chunks.push(value);
		totalLength += value.byteLength;
		if (gzip) {
			decompressedBytes += value.byteLength;
			// With no content-length, estimate progress from decompressed output.
			if (total === 0) report(decompressedBytes / (8 * 1024 * 1024));
		}
	}

	const output = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}

function isBinaryRenderGraph(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x43 && // C
		bytes[1] === 0x47 && // G
		bytes[2] === 0x52 && // R
		bytes[3] === 0x42 // B
	);
}

async function loadGraph(url: string) {
	progress('Reading graph data');
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Failed to load ${url}: ${response.status} ${response.statusText}`);
	}

	progress('Downloading source data');
	const bytes = await readResponseBytes(response, (ratio) =>
		progress('Reading graph data', ratio)
	);
	let parsed;
	if (isBinaryRenderGraph(bytes)) {
		progress('Parsing binary graph');
		parsed = await parseBinaryGraphSource(bytes);
	} else {
		progress('Parsing source file');
		const text = new TextDecoder().decode(bytes);
		parsed = parseGraphSource(text);
	}
	progress('Packing nodes and colors');

	const palette = parsed.palette;
	const defaultNodeId = 0;
	const defaultEdgeId = 1;
	const rawNodes = parsed.rawNodes;
	const rawCount = rawNodes.length;
	const rawDegree = parsed.rawDegree;
	const edgeCount = parsed.edgeCount;
	const tempSource = parsed.edgeSource;
	const tempTarget = parsed.edgeTarget;
	const tempWeight = parsed.edgeWeight;
	const tempColor = parsed.edgeColorId;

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
		const rawIndex = nodeOrder[i];
		nodeColorId[i] = parsed.nodeColorId[rawIndex];
		nodeYswsColorId[i] = parsed.nodeYswsColorId[rawIndex];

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
		typeof node.ysws === 'string' && node.ysws !== 'placeholder' && COLORS[node.ysws]
			? COLORS[node.ysws]
			: node.color ?? DEFAULT_NODE_COLOR;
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
