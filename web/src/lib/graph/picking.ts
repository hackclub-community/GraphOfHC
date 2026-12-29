import type { Camera, PackedGraph } from './types';

/**
 * Returns the index of the visible node under a screen-space point, or -1.
 * Uses the worker-built spatial grid, so cost does not grow with graph size.
 */
export function pickNode(
	graph: PackedGraph,
	camera: Camera,
	mx: number,
	my: number,
	nodeSize: number,
	nodeBudgetStart: number
): number {
	const { grid, nodePosRadius, nodeCount } = graph;
	if (nodeCount === 0 || camera.scale <= 0) return -1;

	const worldX = mx / camera.scale - camera.offsetX;
	const worldY = my / camera.scale - camera.offsetY;

	// Nodes can be large at high zoom or with a large node-size setting. Search a
	// generous world-space square; the grid makes this independent of node count.
	const searchRadius = Math.max(12, nodeSize * 16) + 8 / camera.scale;
	const minCx = Math.max(0, Math.floor((worldX - searchRadius - grid.minX) * grid.invCellSize));
	const maxCx = Math.min(
		grid.cols - 1,
		Math.floor((worldX + searchRadius - grid.minX) * grid.invCellSize)
	);
	const minCy = Math.max(0, Math.floor((worldY - searchRadius - grid.minY) * grid.invCellSize));
	const maxCy = Math.min(
		grid.rows - 1,
		Math.floor((worldY + searchRadius - grid.minY) * grid.invCellSize)
	);
	if (minCx > maxCx || minCy > maxCy) return -1;

	let bestIndex = -1;
	let bestScore = Number.POSITIVE_INFINITY;

	for (let cy = minCy; cy <= maxCy; cy += 1) {
		for (let cx = minCx; cx <= maxCx; cx += 1) {
			const cell = cy * grid.cols + cx;
			const start = grid.start[cell];
			const end = grid.start[cell + 1];
			for (let p = start; p < end; p += 1) {
				const index = grid.items[p];
				if (index < nodeBudgetStart) continue; // Not currently drawn.

				const offset = index * 3;
				const sx = (nodePosRadius[offset] + camera.offsetX) * camera.scale;
				const sy = (nodePosRadius[offset + 1] + camera.offsetY) * camera.scale;
				const radius = Math.max(
					0.35,
					Math.max(0.2, nodePosRadius[offset + 2]) * camera.scale * nodeSize
				);
				const dx = mx - sx;
				const dy = my - sy;
				const distance = Math.hypot(dx, dy);
				const tolerance = Math.max(radius + 2, 7);
				if (distance > tolerance) continue;

				// Prefer the node whose visible surface is closest to the cursor.
				const score = distance - Math.min(radius, 12);
				if (score < bestScore) {
					bestScore = score;
					bestIndex = index;
				}
			}
		}
	}

	return bestIndex;
}
