import type { ResolvedPalette } from './types';

let scratchContext: CanvasRenderingContext2D | null = null;

function getScratchContext(): CanvasRenderingContext2D | null {
	if (scratchContext) return scratchContext;
	if (typeof document === 'undefined') return null;
	const canvas = document.createElement('canvas');
	canvas.width = 1;
	canvas.height = 1;
	scratchContext = canvas.getContext('2d', { willReadFrequently: true });
	return scratchContext;
}

/** Returns whether the browser accepts this as a CSS color. */
export function isValidCssColor(color: unknown): color is string {
	if (typeof color !== 'string' || color.trim() === '') return false;
	if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
		return CSS.supports('color', color);
	}
	return getScratchContext() !== null;
}

/** Parses every unique color once. Invalid entries are marked in `valid`. */
export function resolvePalette(colors: string[]): ResolvedPalette {
	const rgba = new Uint8Array(colors.length * 4);
	const valid = new Uint8Array(colors.length);
	const ctx = getScratchContext();

	for (let i = 0; i < colors.length; i += 1) {
		const color = colors[i];
		if (!isValidCssColor(color)) continue;

		let r = 0;
		let g = 0;
		let b = 0;
		let a = 255;

		if (ctx) {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = '#000000';
			ctx.fillStyle = color;
			ctx.fillRect(0, 0, 1, 1);
			const pixel = ctx.getImageData(0, 0, 1, 1).data;
			r = pixel[0];
			g = pixel[1];
			b = pixel[2];
			a = pixel[3];
		}

		rgba[i * 4] = r;
		rgba[i * 4 + 1] = g;
		rgba[i * 4 + 2] = b;
		rgba[i * 4 + 3] = a;
		valid[i] = 1;
	}

	return { rgba, valid };
}

/** Browser-normalized CSS color, useful for DOM elements that mirror canvas colors. */
export function normalizeCssColor(color: unknown, fallback: string): string {
	if (!isValidCssColor(color)) return fallback;
	return color;
}
