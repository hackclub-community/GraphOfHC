export interface OklchColor {
  l: number;
  c: number;
  h: number;
}

export interface OklabColor {
  l: number;
  a: number;
  b: number;
}

const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function normalizeHue(hue: number): number {
  const wrapped = hue % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

export function circularHueDistance(a: number, b: number): number {
  const delta = Math.abs(normalizeHue(a) - normalizeHue(b));
  return delta > 180 ? 360 - delta : delta;
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_PATTERN.test(value);
}

export function assertValidHexColor(value: unknown, label: string): string {
  if (!isValidHexColor(value)) {
    throw new Error(`${label} must be a #RRGGBB hex color, received ${String(value)}.`);
  }
  return value;
}

function srgbToLinear(value: number): number {
  return value <= 0.04045
    ? value / 12.92
    : Math.pow((value + 0.055) / 1.055, 2.4);
}

function linearToSrgb(value: number): number {
  return value <= 0.0031308
    ? 12.92 * value
    : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
}

function linearRgbToOklab(r: number, g: number, b: number): OklabColor {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);

  return {
    l: 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot,
  };
}

function oklabToLinearRgb(lab: OklabColor): [number, number, number] {
  const l_ = lab.l + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
  const m_ = lab.l - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
  const s_ = lab.l - 0.0894841775 * lab.a - 1.291485548 * lab.b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function linearRgbInGamut(r: number, g: number, b: number): boolean {
  const epsilon = 1e-7;
  return (
    r >= -epsilon &&
    r <= 1 + epsilon &&
    g >= -epsilon &&
    g <= 1 + epsilon &&
    b >= -epsilon &&
    b <= 1 + epsilon
  );
}

function linearRgbToHex(r: number, g: number, b: number): string {
  const toByte = (value: number): number =>
    Math.round(clamp(linearToSrgb(value), 0, 1) * 255);
  const bytes = [toByte(r), toByte(g), toByte(b)];
  return `#${bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

function oklchToLinearRgb(color: OklchColor): [number, number, number] {
  const hueRadians = (normalizeHue(color.h) * Math.PI) / 180;
  const a = color.c * Math.cos(hueRadians);
  const b = color.c * Math.sin(hueRadians);
  return oklabToLinearRgb({ l: color.l, a, b });
}

/**
 * Converts OKLCH to #RRGGBB. Out-of-gamut colors are gamut-mapped by reducing
 * chroma until they fit within the sRGB gamut, preserving lightness and hue.
 */
export function oklchToHex(color: OklchColor): string {
  let l = clamp(color.l, 0, 1);
  let c = Math.max(0, color.c);
  const h = normalizeHue(color.h);

  let [r, g, b] = oklchToLinearRgb({ l, c, h });
  if (!linearRgbInGamut(r, g, b)) {
    let low = 0;
    let high = c;
    for (let iteration = 0; iteration < 28; iteration++) {
      const mid = (low + high) / 2;
      const [mr, mg, mb] = oklchToLinearRgb({ l, c: mid, h });
      if (linearRgbInGamut(mr, mg, mb)) {
        low = mid;
      } else {
        high = mid;
      }
    }
    c = low;
    [r, g, b] = oklchToLinearRgb({ l, c, h });
  }

  return linearRgbToHex(r, g, b);
}

export function hexToOklch(hex: string): OklchColor {
  assertValidHexColor(hex, "Color");
  const r = srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255);
  const g = srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255);
  const b = srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255);
  const lab = linearRgbToOklab(r, g, b);
  const chroma = Math.hypot(lab.a, lab.b);
  const hue = chroma < 1e-7 ? 0 : normalizeHue((Math.atan2(lab.b, lab.a) * 180) / Math.PI);
  return { l: lab.l, c: chroma, h: hue };
}

export function hexToOklab(hex: string): OklabColor {
  const oklch = hexToOklch(hex);
  const radians = (oklch.h * Math.PI) / 180;
  return {
    l: oklch.l,
    a: oklch.c * Math.cos(radians),
    b: oklch.c * Math.sin(radians),
  };
}

export function oklabDistanceFromHex(a: string, b: string): number {
  const labA = hexToOklab(a);
  const labB = hexToOklab(b);
  return Math.hypot(labA.l - labB.l, labA.a - labB.a, labA.b - labB.b);
}
