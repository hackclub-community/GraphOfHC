const CELL_OFFSET = 1048576;
const CELL_SPAN = 2097152;

function cellKey(ix: number, iy: number): number {
  // Coordinates stay comfortably below ±1e6 cells in normal layouts.
  const cx = Math.max(-CELL_OFFSET, Math.min(CELL_SPAN - 1, ix)) + CELL_OFFSET;
  const cy = Math.max(-CELL_OFFSET, Math.min(CELL_SPAN - 1, iy)) + CELL_OFFSET;
  return cx * CELL_SPAN + cy;
}

function fallbackDirection(i: number, j: number): [number, number] {
  const value = Math.sin((i + 1) * 12.9898 + (j + 1) * 78.233) * 43758.5453;
  const angle = (value - Math.floor(value)) * Math.PI * 2;
  return [Math.cos(angle), Math.sin(angle)];
}

interface SpatialGrid {
  head: Map<number, number>;
  next: Int32Array;
  cellX: Int32Array;
  cellY: Int32Array;
  cellSize: number;
}

function buildSpatialGrid(
  x: Float64Array,
  y: Float64Array,
  radii: Float64Array,
  padding: number
): SpatialGrid {
  const n = x.length;
  let maxDiameter = 1e-6;
  for (let i = 0; i < n; i++) {
    const diameter = 2 * radii[i] + padding;
    if (diameter > maxDiameter) maxDiameter = diameter;
  }
  const cellSize = maxDiameter;
  const head = new Map<number, number>();
  const next = new Int32Array(n);
  const cellX = new Int32Array(n);
  const cellY = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const ix = Math.floor(x[i] / cellSize);
    const iy = Math.floor(y[i] / cellSize);
    cellX[i] = ix;
    cellY[i] = iy;
    const key = cellKey(ix, iy);
    next[i] = head.get(key) ?? -1;
    head.set(key, i);
  }

  return { head, next, cellX, cellY, cellSize };
}

/**
 * Adds a pairwise collision-avoidance force to the force accumulators.
 * Uses a uniform spatial hash so collision detection stays near-linear.
 */
export function accumulateCollisionForces(
  x: Float64Array,
  y: Float64Array,
  radii: Float64Array,
  fx: Float64Array,
  fy: Float64Array,
  strength: number,
  padding = 0
): void {
  const n = x.length;
  if (n <= 1 || strength <= 0) return;

  const grid = buildSpatialGrid(x, y, radii, padding);
  const { head, next, cellX, cellY } = grid;

  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = y[i];
    const ri = radii[i];
    const ix = cellX[i];
    const iy = cellY[i];

    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        let j = head.get(cellKey(ix + ox, iy + oy)) ?? -1;
        while (j !== -1) {
          if (j > i) {
            const dx = xi - x[j];
            const dy = yi - y[j];
            const minDist = ri + radii[j] + padding;
            const d2 = dx * dx + dy * dy;
            if (d2 < minDist * minDist) {
              let ux: number;
              let uy: number;
              let dist: number;
              if (d2 < 1e-18) {
                const dir = fallbackDirection(i, j);
                ux = dir[0];
                uy = dir[1];
                dist = 0;
              } else {
                dist = Math.sqrt(d2);
                ux = dx / dist;
                uy = dy / dist;
              }
              const overlap = minDist - dist;
              const magnitude = strength * overlap;
              fx[i] += magnitude * ux;
              fy[i] += magnitude * uy;
              fx[j] -= magnitude * ux;
              fy[j] -= magnitude * uy;
            }
          }
          j = next[j];
        }
      }
    }
  }
}

export interface CollisionResolutionResult {
  iterations: number;
  maxDisplacement: number;
  overlappingPairs: number;
}

/**
 * Deterministically pushes overlapping circles apart. This acts as a hard
 * post-pass after force simulation so geometry invariants hold.
 */
export function resolveCollisions(
  x: Float64Array,
  y: Float64Array,
  radii: Float64Array,
  padding = 0,
  maxIterations = 100,
  tolerance = 1e-4
): CollisionResolutionResult {
  const n = x.length;
  const correctionX = new Float64Array(n);
  const correctionY = new Float64Array(n);
  let iterations = 0;
  let maxDisplacement = 0;

  for (let iter = 0; iter < maxIterations; iter++) {
    iterations = iter + 1;
    const grid = buildSpatialGrid(x, y, radii, padding);
    const { head, next, cellX, cellY } = grid;
    correctionX.fill(0);
    correctionY.fill(0);

    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = y[i];
      const ri = radii[i];
      const ix = cellX[i];
      const iy = cellY[i];

      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          let j = head.get(cellKey(ix + ox, iy + oy)) ?? -1;
          while (j !== -1) {
            if (j > i) {
              const dx = xi - x[j];
              const dy = yi - y[j];
              const minDist = ri + radii[j] + padding;
              const d2 = dx * dx + dy * dy;
              if (d2 < minDist * minDist) {
                let ux: number;
                let uy: number;
                let dist: number;
                if (d2 < 1e-18) {
                  const dir = fallbackDirection(i, j);
                  ux = dir[0];
                  uy = dir[1];
                  dist = 0;
                } else {
                  dist = Math.sqrt(d2);
                  ux = dx / dist;
                  uy = dy / dist;
                }
                const push = (minDist - dist) * 0.5 + tolerance * 0.5;
                correctionX[i] += ux * push;
                correctionY[i] += uy * push;
                correctionX[j] -= ux * push;
                correctionY[j] -= uy * push;
              }
            }
            j = next[j];
          }
        }
      }
    }

    maxDisplacement = 0;
    for (let i = 0; i < n; i++) {
      const cx = correctionX[i];
      const cy = correctionY[i];
      if (cx === 0 && cy === 0) continue;
      x[i] += cx;
      y[i] += cy;
      const move = Math.hypot(cx, cy);
      if (move > maxDisplacement) maxDisplacement = move;
    }

    if (maxDisplacement <= tolerance) break;
  }

  // Measure any residual overlap after the final sweep.
  let overlappingPairs = 0;
  const grid = buildSpatialGrid(x, y, radii, padding);
  for (let i = 0; i < grid.cellX.length; i++) {
    const ix = grid.cellX[i];
    const iy = grid.cellY[i];
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        let j = grid.head.get(cellKey(ix + ox, iy + oy)) ?? -1;
        while (j !== -1) {
          if (j > i) {
            const dx = x[i] - x[j];
            const dy = y[i] - y[j];
            const minDist = radii[i] + radii[j] + padding;
            if (dx * dx + dy * dy < (minDist - tolerance) * (minDist - tolerance)) {
              overlappingPairs++;
            }
          }
          j = grid.next[j];
        }
      }
    }
  }

  return { iterations, maxDisplacement, overlappingPairs };
}
