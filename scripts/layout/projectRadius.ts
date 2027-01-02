export const DEFAULT_PROJECT_RADIUS_SCALE = 1.3;
export const DEFAULT_NULL_HOURS_RADIUS = 0.2;

function roundTo(value: number, precision = 2): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

/**
 * Mirrors computeRadius from scripts/zzz_generateRenderData.ts so the layout
 * pipeline and the legacy renderer agree on project visual radii.
 */
export function computeProjectRadius(
  hours: number | "null",
  radiusScale: number = DEFAULT_PROJECT_RADIUS_SCALE
): number {
  if (hours === "null") {
    return DEFAULT_NULL_HOURS_RADIUS;
  }
  const safeHours = Math.max(0, hours);
  // log1p keeps 0-hour nodes valid while preserving logarithmic growth.
  return roundTo((Math.pow(safeHours, 0.6) / 4.84) * radiusScale, 2);
}
