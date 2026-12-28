import { COLORS } from '../colors';
import type { ParsedGraphSource, SourceNode } from './parser';
import { DEFAULT_NODE_COLOR } from './types';

const BINARY_MAGIC = 'CGRB';
const BINARY_VERSION = 2;
const MIN_HEADER_SIZE = 112;
const SUPPORTED_VERSIONS = new Set([1, 2]);
const HOURS_BITS_VALUES = new Set([10, 11, 12, 16]);

const SECTION_COUNT = 6;
const SECTION_PALETTE = 0;
const SECTION_COMMUNITY = 1;
const SECTION_NODES = 2;
const SECTION_EDGES = 3;
const SECTION_STRINGS = 4;
const SECTION_OVERRIDES = 5;

const STRING_CODEC_RAW = 0;
const STRING_CODEC_DEFLATE = 1;
const NO_SIBLING_COLOR = 0xffff;

const PLACEHOLDER = 'placeholder';

function rgbToHex(r: number, g: number, b: number): string {
	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b
		.toString(16)
		.padStart(2, '0')}`;
}

function deriveRadius(degree: number): number {
	// Legacy v1 fallback: reuse the hours-based visual formula with degree as a
	// proxy so larger hubs stay visually prominent.
	const value = (Math.pow(Math.max(0, degree), 0.6) / 4.84) * 1.3;
	return Math.max(0.2, Math.round(value * 100) / 100);
}

function computeRadiusFromHours(hours: number | undefined): number {
	if (hours === undefined) return 0.2;
	const safeHours = Math.max(0, hours);
	return Math.round((Math.pow(safeHours, 0.6) / 4.84) * 1.3 * 100) / 100;
}

function readVarint(
	view: DataView,
	offset: number,
	end: number
): { value: number; next: number } {
	let value = 0;
	let multiplier = 1;
	let cursor = offset;
	for (;;) {
		if (cursor >= end) {
			throw new Error('Invalid binary graph: truncated YSWS string length.');
		}
		const byte = view.getUint8(cursor);
		cursor += 1;
		value += (byte & 0x7f) * multiplier;
		if ((byte & 0x80) === 0) return { value, next: cursor };
		multiplier *= 128;
		if (multiplier > 2 ** 35) {
			throw new Error('Invalid binary graph: YSWS string length varint is too large.');
		}
	}
}

async function inflateDeflate(compressed: Uint8Array, expectedSize: number): Promise<Uint8Array> {
	if (typeof DecompressionStream === 'undefined') {
		throw new Error(
			'This graph uses a deflated string table, but this browser does not support DecompressionStream.'
		);
	}
	const decompressor = new DecompressionStream('deflate') as unknown as ReadableWritablePair<
		Uint8Array,
		Uint8Array
	>;
	const input = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(compressed);
			controller.close();
		}
	});
	const reader = input.pipeThrough(decompressor).getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value || value.byteLength === 0) continue;
		chunks.push(value);
		total += value.byteLength;
	}
	if (expectedSize >= 0 && total !== expectedSize) {
		throw new Error(
			`Invalid binary graph: inflated string table is ${total} bytes, expected ${expectedSize}.`
		);
	}
	const output = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}

function readSection(
	view: DataView,
	byteLength: number,
	sectionIndex: number
): { offset: number; length: number } {
	const sectionOffset = view.getUint32(40 + sectionIndex * 8, true);
	const sectionLength = view.getUint32(40 + sectionIndex * 8 + 4, true);
	if (
		sectionOffset < MIN_HEADER_SIZE ||
		sectionOffset + sectionLength > byteLength
	) {
		throw new Error(`Invalid binary graph: section ${sectionIndex} is out of bounds.`);
	}
	return { offset: sectionOffset, length: sectionLength };
}

export async function parseBinaryGraphSource(data: Uint8Array): Promise<ParsedGraphSource> {
	if (data.byteLength < MIN_HEADER_SIZE) {
		throw new Error('Invalid binary graph: truncated header.');
	}
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

	const magic =
		String.fromCharCode(data[0], data[1], data[2], data[3]) ?? '';
	if (magic !== BINARY_MAGIC) {
		throw new Error('Invalid binary graph: bad magic.');
	}
	const version = view.getUint16(4, true);
	if (!SUPPORTED_VERSIONS.has(version)) {
		throw new Error(`Unsupported binary graph version ${version}.`);
	}
	const headerSize = view.getUint16(6, true);
	if (headerSize < MIN_HEADER_SIZE || headerSize > data.byteLength) {
		throw new Error(`Invalid binary graph: unexpected header size ${headerSize}.`);
	}

	const nodeCount = view.getUint32(12, true);
	const edgeCount = view.getUint32(16, true);
	const communityCount = view.getUint32(20, true);
	const paletteCount = view.getUint16(24, true);
	const defaultNodeColorId = view.getUint16(26, true);
	const defaultEdgeColorId = view.getUint16(28, true);
	const defaultInterEdgeColorId = view.getUint16(30, true);
	const indexWidth = view.getUint8(32);
	const stringCodec = view.getUint8(33);
	const hoursBits = version >= 2 ? view.getUint8(34) : 0;
	const stringRawSize = view.getUint32(36, true);

	if (indexWidth !== 2 && indexWidth !== 4) {
		throw new Error(`Invalid binary graph: unsupported index width ${indexWidth}.`);
	}
	if (version >= 2 && !HOURS_BITS_VALUES.has(hoursBits)) {
		throw new Error(`Invalid binary graph: unsupported hours bit width ${hoursBits}.`);
	}
	if (nodeCount > 0 && indexWidth === 2 && nodeCount > 0x10000) {
		throw new Error('Invalid binary graph: 16-bit node indices cannot address this graph.');
	}
	if (paletteCount === 0) {
		throw new Error('Invalid binary graph: empty palette.');
	}
	if (defaultNodeColorId >= paletteCount || defaultEdgeColorId >= paletteCount) {
		throw new Error('Invalid binary graph: default color index out of range.');
	}
	if (defaultInterEdgeColorId !== 0xffff && defaultInterEdgeColorId >= paletteCount) {
		throw new Error('Invalid binary graph: default inter-community color out of range.');
	}

	const paletteSection = readSection(view, data.byteLength, SECTION_PALETTE);
	if (paletteSection.length !== paletteCount * 3) {
		throw new Error('Invalid binary graph: palette section size mismatch.');
	}
	const palette: string[] = new Array(paletteCount);
	for (let i = 0; i < paletteCount; i += 1) {
		const p = paletteSection.offset + i * 3;
		palette[i] = rgbToHex(data[p], data[p + 1], data[p + 2]);
	}

	const communitySection = readSection(view, data.byteLength, SECTION_COMMUNITY);
	if (communitySection.length !== communityCount * 2) {
		throw new Error('Invalid binary graph: community section size mismatch.');
	}
	const siblingColors = new Uint16Array(communityCount);
	for (let c = 0; c < communityCount; c += 1) {
		const value = view.getUint16(communitySection.offset + c * 2, true);
		if (value !== NO_SIBLING_COLOR && value >= paletteCount) {
			throw new Error(`Invalid binary graph: sibling color for community ${c} is out of range.`);
		}
		siblingColors[c] = value;
	}

	const nodeSection = readSection(view, data.byteLength, SECTION_NODES);
	const packedHoursSize =
		version >= 2 ? Math.ceil((nodeCount * hoursBits) / 8) : 0;
	if (nodeSection.length !== nodeCount * 12 + packedHoursSize) {
		throw new Error('Invalid binary graph: node section size mismatch.');
	}
	const xs = new Float32Array(nodeCount);
	const ys = new Float32Array(nodeCount);
	const communities = new Uint16Array(nodeCount);
	const nodeColorId = new Uint32Array(nodeCount);
	const hours = new Array<number | undefined>(nodeCount);
	const xBase = nodeSection.offset;
	const yBase = xBase + nodeCount * 4;
	const communityBase = yBase + nodeCount * 4;
	const colorBase = communityBase + nodeCount * 2;
	for (let i = 0; i < nodeCount; i += 1) {
		xs[i] = view.getFloat32(xBase + i * 4, true);
		ys[i] = view.getFloat32(yBase + i * 4, true);
		communities[i] = view.getUint16(communityBase + i * 2, true);
		const colorId = view.getUint16(colorBase + i * 2, true);
		if (colorId >= paletteCount) {
			throw new Error(`Invalid binary graph: node ${i} color index out of range.`);
		}
		if (communities[i] >= communityCount) {
			throw new Error(`Invalid binary graph: node ${i} community index out of range.`);
		}
		if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) {
			throw new Error(`Invalid binary graph: node ${i} has non-finite coordinates.`);
		}
		nodeColorId[i] = colorId;
	}
	if (version >= 2) {
		const hoursBase = colorBase + nodeCount * 2;
		const sentinel = (1 << hoursBits) - 1;
		for (let i = 0; i < nodeCount; i += 1) {
			let packed = 0;
			const bitStart = i * hoursBits;
			for (let bit = 0; bit < hoursBits; bit += 1) {
				const bitPos = bitStart + bit;
				const bitValue =
					(view.getUint8(hoursBase + (bitPos >> 3)) >> (bitPos & 7)) & 1;
				packed |= bitValue << bit;
			}
			hours[i] = packed === sentinel ? undefined : packed;
		}
	}

	const stringSection = readSection(view, data.byteLength, SECTION_STRINGS);
	const compressedStrings = data.subarray(
		stringSection.offset,
		stringSection.offset + stringSection.length
	);
	let stringRaw: Uint8Array;
	if (stringCodec === STRING_CODEC_DEFLATE) {
		stringRaw = await inflateDeflate(compressedStrings, stringRawSize);
	} else if (stringCodec === STRING_CODEC_RAW) {
		if (compressedStrings.byteLength !== stringRawSize) {
			throw new Error('Invalid binary graph: raw string section size mismatch.');
		}
		stringRaw = compressedStrings;
	} else {
		throw new Error(`Invalid binary graph: unknown string codec ${stringCodec}.`);
	}
	const rawView = new DataView(
		stringRaw.buffer,
		stringRaw.byteOffset,
		stringRaw.byteLength
	);
	const offsetTableSize = (nodeCount + 1) * 4;
	const minStringSize = offsetTableSize * 2;
	if (stringRaw.byteLength < minStringSize) {
		throw new Error('Invalid binary graph: truncated string offset table.');
	}
	const namesByteStart = minStringSize;
	const namesByteLength = rawView.getUint32(nodeCount * 4, true);
	const idsByteStart = namesByteStart + namesByteLength;
	if (idsByteStart > stringRaw.byteLength) {
		throw new Error('Invalid binary graph: name strings exceed string section.');
	}
	const idsByteLength = rawView.getUint32(offsetTableSize + nodeCount * 4, true);
	if (idsByteStart + idsByteLength > stringRaw.byteLength) {
		throw new Error('Invalid binary graph: id strings exceed string section.');
	}
	const decoder = new TextDecoder();
	const ids: string[] = new Array(nodeCount);
	const names: string[] = new Array(nodeCount);
	for (let i = 0; i < nodeCount; i += 1) {
		const nameStart = rawView.getUint32(i * 4, true);
		const nameEnd = rawView.getUint32((i + 1) * 4, true);
		if (nameStart > nameEnd || nameEnd > namesByteLength) {
			throw new Error(`Invalid binary graph: node ${i} name offsets are invalid.`);
		}
		names[i] = decoder.decode(
			stringRaw.subarray(namesByteStart + nameStart, namesByteStart + nameEnd)
		);
		const idStart = rawView.getUint32(offsetTableSize + i * 4, true);
		const idEnd = rawView.getUint32(offsetTableSize + (i + 1) * 4, true);
		if (idStart > idEnd || idEnd > idsByteLength) {
			throw new Error(`Invalid binary graph: node ${i} id offsets are invalid.`);
		}
		ids[i] = decoder.decode(stringRaw.subarray(idsByteStart + idStart, idsByteStart + idEnd));
	}

	const ysws: string[] = new Array(nodeCount).fill(PLACEHOLDER);
	if (version >= 2) {
		let cursor = idsByteStart + idsByteLength;
		for (let i = 0; i < nodeCount; i += 1) {
			const lengthInfo = readVarint(rawView, cursor, stringRaw.byteLength);
			cursor = lengthInfo.next;
			const end = cursor + lengthInfo.value;
			if (end > stringRaw.byteLength) {
				throw new Error(`Invalid binary graph: node ${i} YSWS string exceeds strings.`);
			}
			ysws[i] = decoder.decode(stringRaw.subarray(cursor, end));
			cursor = end;
		}
		if (cursor !== stringRaw.byteLength) {
			throw new Error('Invalid binary graph: trailing data after YSWS strings.');
		}
	}

	const edgeSection = readSection(view, data.byteLength, SECTION_EDGES);
	const offsetsSize = (nodeCount + 1) * 4;
	if (edgeSection.length !== offsetsSize + edgeCount * indexWidth) {
		throw new Error('Invalid binary graph: edge section size mismatch.');
	}
	const edgeOffsets = new Uint32Array(nodeCount + 1);
	for (let i = 0; i <= nodeCount; i += 1) {
		edgeOffsets[i] = view.getUint32(edgeSection.offset + i * 4, true);
	}
	if (edgeOffsets[0] !== 0 || edgeOffsets[nodeCount] !== edgeCount) {
		throw new Error('Invalid binary graph: edge offset totals are invalid.');
	}
	for (let i = 0; i < nodeCount; i += 1) {
		if (edgeOffsets[i + 1] < edgeOffsets[i] || edgeOffsets[i + 1] > edgeCount) {
			throw new Error(`Invalid binary graph: edge offsets for node ${i} are invalid.`);
		}
	}

	const overrideSection = readSection(view, data.byteLength, SECTION_OVERRIDES);
	if (overrideSection.length % 6 !== 0) {
		throw new Error('Invalid binary graph: override section size mismatch.');
	}
	const overrideCount = overrideSection.length / 6;
	let overrideMap: Map<number, number> | null = null;
	if (overrideCount > 0) {
		overrideMap = new Map<number, number>();
		for (let i = 0; i < overrideCount; i += 1) {
			const pos = overrideSection.offset + i * 6;
			const edgeIndex = view.getUint32(pos, true);
			const colorId = view.getUint16(pos + 4, true);
			if (edgeIndex >= edgeCount || colorId >= paletteCount) {
				throw new Error(`Invalid binary graph: override ${i} is out of range.`);
			}
			overrideMap.set(edgeIndex, colorId);
		}
	}

	const edgeSource = new Uint32Array(edgeCount);
	const edgeTarget = new Uint32Array(edgeCount);
	const edgeWeight = new Float32Array(edgeCount);
	const edgeColorId = new Uint32Array(edgeCount);
	const rawDegree = new Uint32Array(nodeCount);
	const interColorId =
		defaultInterEdgeColorId === 0xffff ? defaultEdgeColorId : defaultInterEdgeColorId;
	const targetBase = edgeSection.offset + offsetsSize;

	let outputEdge = 0;
	for (let owner = 0; owner < nodeCount; owner += 1) {
		const start = edgeOffsets[owner];
		const end = edgeOffsets[owner + 1];
		for (let e = start; e < end; e += 1) {
			const target =
				indexWidth === 2
					? view.getUint16(targetBase + e * 2, true)
					: view.getUint32(targetBase + e * 4, true);
			if (target >= nodeCount) {
				throw new Error(`Invalid binary graph: edge ${e} target ${target} is out of range.`);
			}
			if (target === owner) {
				throw new Error(`Invalid binary graph: edge ${e} is a self-loop on node ${owner}.`);
			}
			// Writer canonicalizes edges with the lower-index node as owner.
			if (target < owner) {
				throw new Error(`Invalid binary graph: edge ${e} is stored on the wrong endpoint.`);
			}

			const ownerCommunity = communities[owner];
			const targetCommunity = communities[target];
			let colorId: number;
			if (ownerCommunity === targetCommunity) {
				colorId = nodeColorId[owner];
			} else if (
				siblingColors[ownerCommunity] !== NO_SIBLING_COLOR &&
				siblingColors[ownerCommunity] === siblingColors[targetCommunity]
			) {
				colorId = siblingColors[ownerCommunity];
			} else {
				colorId = interColorId;
			}
			const override = overrideMap?.get(e);
			if (override !== undefined) colorId = override;

			edgeSource[outputEdge] = owner;
			edgeTarget[outputEdge] = target;
			edgeWeight[outputEdge] = 0.5;
			edgeColorId[outputEdge] = colorId;
			rawDegree[owner] += 1;
			rawDegree[target] += 1;
			outputEdge += 1;
		}
	}
	if (outputEdge !== edgeCount) {
		throw new Error('Invalid binary graph: decoded edge count mismatch.');
	}

	const rawNodes: SourceNode[] = new Array(nodeCount);
	for (let i = 0; i < nodeCount; i += 1) {
		const colorId = nodeColorId[i];
		const nodeHours = version >= 2 ? hours[i] : undefined;
		rawNodes[i] = {
			id: ids[i],
			name: names[i],
			// URLs and descriptions are still omitted by the binary format.
			ysws: version >= 2 ? ysws[i] : PLACEHOLDER,
			code_url: PLACEHOLDER,
			demo_url: PLACEHOLDER,
			description: PLACEHOLDER,
			hours: version >= 2 ? nodeHours : PLACEHOLDER,
			color: palette[colorId] ?? palette[defaultNodeColorId] ?? DEFAULT_NODE_COLOR,
			x: xs[i],
			y: ys[i],
			radius: version >= 2 ? computeRadiusFromHours(nodeHours) : deriveRadius(rawDegree[i])
		};
	}

	let nodeYswsColorId: Uint32Array;
	if (version >= 2) {
		const colorIds = new Map<string, number>();
		for (let i = 0; i < palette.length; i += 1) {
			const key = palette[i].toLowerCase();
			if (!colorIds.has(key)) colorIds.set(key, i);
		}
		const internColor = (value: string): number => {
			const key = value.trim().toLowerCase();
			const existing = colorIds.get(key);
			if (existing !== undefined) return existing;
			const id = palette.length;
			palette.push(key);
			colorIds.set(key, id);
			return id;
		};
		const defaultYswsColorId = internColor(DEFAULT_NODE_COLOR);
		nodeYswsColorId = new Uint32Array(nodeCount);
		for (let i = 0; i < nodeCount; i += 1) {
			const yswsName = ysws[i];
			const yswsColor = COLORS[yswsName];
			nodeYswsColorId[i] = yswsColor
				? internColor(yswsColor)
				: defaultYswsColorId;
		}
	} else {
		// v1 has no YSWS data; preserve its regular node color behavior.
		nodeYswsColorId = new Uint32Array(nodeColorId);
	}

	return {
		rawNodes,
		rawDegree,
		nodeColorId,
		nodeYswsColorId,
		edgeCount,
		edgeSource,
		edgeTarget,
		edgeWeight,
		edgeColorId,
		palette
	};
}
