export interface NormalizeOptions {
  /** If > 0, uniformly scale the layout so max(length, breadth) equals this. */
  targetMaxExtent?: number;
}

export interface NormalizedLayout {
  x: Float64Array;
  y: Float64Array;
  radius: Float64Array;
  length: number;
  breadth: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function normalizeLayout(
  x: Float64Array,
  y: Float64Array,
  radius: Float64Array,
  options: NormalizeOptions = {}
): NormalizedLayout {
  const n = x.length;
  if (y.length !== n || radius.length !== n) {
    throw new Error("Coordinate/radius array lengths do not match.");
  }
  if (n === 0) {
    return {
      x: new Float64Array(0),
      y: new Float64Array(0),
      radius: new Float64Array(0),
      length: 0,
      breadth: 0,
      minX: 0,
      maxX: 0,
      minY: 0,
      maxY: 0,
      scale: 1,
      offsetX: 0,
      offsetY: 0,
    };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = y[i];
    const ri = radius[i];
    if (
      !Number.isFinite(xi) ||
      !Number.isFinite(yi) ||
      !Number.isFinite(ri) ||
      !(ri > 0)
    ) {
      throw new Error(`Invalid coordinate or radius at index ${i}.`);
    }
    if (xi < minX) minX = xi;
    if (xi > maxX) maxX = xi;
    if (yi < minY) minY = yi;
    if (yi > maxY) maxY = yi;
  }

  const rawLength = maxX - minX;
  const rawBreadth = maxY - minY;
  const maxDimension = Math.max(rawLength, rawBreadth);
  const target = options.targetMaxExtent ?? 0;
  const scale =
    target > 0 && maxDimension > 0 && Number.isFinite(target)
      ? target / maxDimension
      : 1;

  const outX = new Float64Array(n);
  const outY = new Float64Array(n);
  const outRadius = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    outX[i] = (x[i] - minX) * scale;
    outY[i] = (y[i] - minY) * scale;
    outRadius[i] = radius[i] * scale;
  }

  return {
    x: outX,
    y: outY,
    radius: outRadius,
    length: rawLength * scale,
    breadth: rawBreadth * scale,
    minX: 0,
    maxX: rawLength * scale,
    minY: 0,
    maxY: rawBreadth * scale,
    scale,
    offsetX: -minX * scale,
    offsetY: -minY * scale,
  };
}
