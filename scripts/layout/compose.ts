export interface CoordinateFrame {
  originX: number;
  originY: number;
  scale: number;
}

export function createFrame(
  originX: number,
  originY: number,
  scale: number
): CoordinateFrame {
  return { originX, originY, scale };
}

/**
 * Computes the uniform scale needed so that every circle (center at x[i],y[i]
 * with radius radius[i]) fits inside a disk of radius `availableRadius`
 * centered at the local origin.
 */
export function computeFittingScale(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  radii: ArrayLike<number>,
  availableRadius: number
): number {
  const n = x.length;
  if (n === 0) return 1;
  if (!(availableRadius > 0)) {
    throw new Error("availableRadius must be positive.");
  }

  let maxExtent = 0;
  for (let i = 0; i < n; i++) {
    const extent = Math.hypot(x[i], y[i]) + radii[i];
    if (extent > maxExtent) maxExtent = extent;
  }
  if (!(maxExtent > 0)) return 1;
  const scale = availableRadius / maxExtent;
  if (!Number.isFinite(scale) || !(scale > 0)) {
    throw new Error("Computed a non-finite fitting scale.");
  }
  return scale;
}

export function composeX(frame: CoordinateFrame, localX: number): number {
  return frame.originX + frame.scale * localX;
}

export function composeY(frame: CoordinateFrame, localY: number): number {
  return frame.originY + frame.scale * localY;
}

export function composeRadius(frame: CoordinateFrame, localRadius: number): number {
  return frame.scale * localRadius;
}

export function maxExtentFromOrigin(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  radii: ArrayLike<number>
): number {
  let maxExtent = 0;
  for (let i = 0; i < x.length; i++) {
    const extent = Math.hypot(x[i], y[i]) + radii[i];
    if (extent > maxExtent) maxExtent = extent;
  }
  return maxExtent;
}
