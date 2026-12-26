import type { ColorConfig } from "../types";
import { clamp, type OklchColor } from "./color-utils";

const GOLDEN_ANGLE_DEGREES = 137.50776405003785;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Generates a deterministic palette of perceptually spaced top-level community
 * colors. Each palette position depends only on its index (not on the total
 * count), so adding or removing later palette entries does not change earlier
 * ones. Hue positions use the golden angle to keep neighbors far apart.
 */
export function generateTopLevelPalette(
  count: number,
  config: ColorConfig
): OklchColor[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`Palette count must be a non-negative integer, got ${count}.`);
  }
  const {
    minimumLightness,
    maximumLightness,
    minimumChroma,
    maximumChroma,
  } = config.palette;
  if (
    !(minimumLightness >= 0 && minimumLightness <= 1) ||
    !(maximumLightness >= minimumLightness && maximumLightness <= 1)
  ) {
    throw new Error("Invalid palette lightness bounds.");
  }
  if (!(minimumChroma >= 0) || !(maximumChroma >= minimumChroma)) {
    throw new Error("Invalid palette chroma bounds.");
  }

  const baseHue = config.palette.baseHue ?? 25;
  const hueStep = config.palette.hueStep ?? GOLDEN_ANGLE_DEGREES;
  const palette: OklchColor[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const hue = (baseHue + i * hueStep) % 360;
    const lightnessT = 0.5 + 0.25 * Math.sin(i * 2.399963229728653);
    const chromaT = 0.5 + 0.25 * Math.cos(i * 1.324717957244746);
    palette[i] = {
      l: clamp(lerp(minimumLightness, maximumLightness, lightnessT), 0, 1),
      c: clamp(lerp(minimumChroma, maximumChroma, chromaT), 0, 0.4),
      h: hue < 0 ? hue + 360 : hue,
    };
  }

  return palette;
}
