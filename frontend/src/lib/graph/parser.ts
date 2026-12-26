import { COLORS } from '../colors';
import { DEFAULT_EDGE_COLOR, DEFAULT_NODE_COLOR } from './types';

export interface SourceNode {
	id: string;
	name?: string;
	ysws?: string;
	code_url?: string;
	demo_url?: string;
	description?: string;
	hours?: number | string;
	color?: string;
	x: number;
	y: number;
	radius?: number;
}

interface RawEdgeRecord {
	source: string;
	target: string;
	weight: number;
	color?: string;
}

export interface ParsedGraphSource {
	rawNodes: SourceNode[];
	rawDegree: Uint32Array;
	nodeColorId: Uint32Array;
	nodeYswsColorId: Uint32Array;
	edgeCount: number;
	edgeSource: Uint32Array;
	edgeTarget: Uint32Array;
	edgeWeight: Float32Array;
	edgeColorId: Uint32Array;
	palette: string[];
}

interface ParserHooks {
	onNode?: (node: SourceNode) => void;
	onEdge?: (source: string, target: string, weight: number, color: string | undefined) => void;
	nodesDone?: () => void;
}

const DEFAULT_NODE_ID = 0;
const DEFAULT_EDGE_ID = 1;

class PaletteInterner {
	readonly palette: string[] = [DEFAULT_NODE_COLOR, DEFAULT_EDGE_COLOR];
	private readonly ids = new Map<string, number>([
		[DEFAULT_NODE_COLOR, DEFAULT_NODE_ID],
		[DEFAULT_EDGE_COLOR, DEFAULT_EDGE_ID]
	]);

	intern(color: unknown, fallbackId: number): number {
		if (typeof color !== 'string') return fallbackId;
		const value = color.trim();
		if (!value) return fallbackId;
		const existing = this.ids.get(value);
		if (existing !== undefined) return existing;
		const id = this.palette.length;
		this.palette.push(value);
		this.ids.set(value, id);
		return id;
	}
}

/**
 * A schema-aware streaming JSON reader.
 *
 * The render graph contains a large `edges` array with fields we do not need
 * (startxy/endxy). Parsing the whole document with JSON.parse creates hundreds
 * of thousands of short-lived objects and arrays. This reader scans the source
 * text and writes needed fields directly into compact buffers instead.
 */
class SourceParser {
	private i = 0;
	private readonly length: number;
	private readonly hooks: ParserHooks;

	constructor(
		private readonly text: string,
		hooks: ParserHooks
	) {
		this.length = text.length;
		this.hooks = hooks;
	}

	parse() {
		this.skipWhitespace();
		this.expectCode(123); // {
		this.i += 1;
		this.skipWhitespace();
		if (this.peek() === 125) {
			this.i += 1;
			return;
		}

		for (;;) {
			this.skipWhitespace();
			if (this.peek() !== 34) this.fail('Expected object key');
			const key = this.parseString();
			this.skipWhitespace();
			this.expectCode(58); // :
			this.i += 1;
			this.skipWhitespace();

			if (key === 'nodes' && this.peek() === 91) {
				this.parseNodesArray();
				this.hooks.nodesDone?.();
			} else if (key === 'edges' && this.peek() === 91) {
				this.parseEdgesArray();
			} else {
				this.skipValue();
			}

			this.skipWhitespace();
			const next = this.peek();
			if (next === 44) {
				this.i += 1;
				continue;
			}
			if (next === 125) {
				this.i += 1;
				break;
			}
			this.fail('Expected comma or closing brace');
		}
	}

	private parseNodesArray() {
		this.i += 1; // [
		this.skipWhitespace();
		if (this.peek() === 93) {
			this.i += 1;
			return;
		}
		for (;;) {
			this.skipWhitespace();
			if (this.peek() !== 123) this.fail('Expected node object');
			const node = this.parseNodeObject();
			if (node) this.hooks.onNode?.(node);
			this.skipWhitespace();
			const next = this.peek();
			if (next === 44) {
				this.i += 1;
				continue;
			}
			if (next === 93) {
				this.i += 1;
				break;
			}
			this.fail('Expected comma or closing bracket in nodes');
		}
	}

	private parseEdgesArray() {
		this.i += 1; // [
		this.skipWhitespace();
		if (this.peek() === 93) {
			this.i += 1;
			return;
		}
		for (;;) {
			this.skipWhitespace();
			if (this.peek() !== 123) this.fail('Expected edge object');
			const edge = this.parseEdgeObject();
			this.hooks.onEdge?.(edge.source, edge.target, edge.weight, edge.color);
			this.skipWhitespace();
			const next = this.peek();
			if (next === 44) {
				this.i += 1;
				continue;
			}
			if (next === 93) {
				this.i += 1;
				break;
			}
			this.fail('Expected comma or closing bracket in edges');
		}
	}

	private parseNodeObject(): SourceNode | null {
		this.i += 1; // {
		const node: Partial<SourceNode> = {};
		this.skipWhitespace();
		if (this.peek() === 125) {
			this.i += 1;
			return null;
		}

		for (;;) {
			this.skipWhitespace();
			if (this.peek() !== 34) this.fail('Expected node field name');
			const key = this.parseString();
			this.skipWhitespace();
			this.expectCode(58);
			this.i += 1;
			this.skipWhitespace();

			if (
				key === 'id' ||
				key === 'name' ||
				key === 'ysws' ||
				key === 'code_url' ||
				key === 'demo_url' ||
				key === 'description' ||
				key === 'color'
			) {
				if (this.peek() === 34) {
					(node as Record<string, unknown>)[key] = this.parseString();
				} else {
					this.skipValue();
				}
			} else if (key === 'x' || key === 'y' || key === 'radius' || key === 'hours') {
				const c = this.peek();
				if (c === 34) {
					(node as Record<string, unknown>)[key] = this.parseString();
				} else if (c === 45 || (c >= 48 && c <= 57)) {
					(node as Record<string, unknown>)[key] = this.parseNumber();
				} else {
					this.skipValue();
				}
			} else {
				this.skipValue();
			}

			this.skipWhitespace();
			const next = this.peek();
			if (next === 44) {
				this.i += 1;
				continue;
			}
			if (next === 125) {
				this.i += 1;
				break;
			}
			this.fail('Expected comma or closing brace in node');
		}

		if (
			typeof node.id !== 'string' ||
			typeof node.x !== 'number' ||
			!Number.isFinite(node.x) ||
			typeof node.y !== 'number' ||
			!Number.isFinite(node.y)
		) {
			return null;
		}
		return node as SourceNode;
	}

	private parseEdgeObject(): RawEdgeRecord {
		this.i += 1; // {
		const edge: Partial<RawEdgeRecord> = {};
		this.skipWhitespace();
		if (this.peek() === 125) {
			this.i += 1;
			return { source: '', target: '', weight: 0.1 };
		}

		for (;;) {
			this.skipWhitespace();
			if (this.peek() !== 34) this.fail('Expected edge field name');
			const key = this.parseString();
			this.skipWhitespace();
			this.expectCode(58);
			this.i += 1;
			this.skipWhitespace();

			if (key === 'source' || key === 'target' || key === 'color') {
				if (this.peek() === 34) {
					(edge as Record<string, unknown>)[key] = this.parseString();
				} else {
					this.skipValue();
				}
			} else if (key === 'weight') {
				const c = this.peek();
				if (c === 45 || (c >= 48 && c <= 57)) edge.weight = this.parseNumber();
				else this.skipValue();
			} else {
				// startxy / endxy / future edge fields: skip without allocating.
				this.skipValue();
			}

			this.skipWhitespace();
			const next = this.peek();
			if (next === 44) {
				this.i += 1;
				continue;
			}
			if (next === 125) {
				this.i += 1;
				break;
			}
			this.fail('Expected comma or closing brace in edge');
		}

		return {
			source: typeof edge.source === 'string' ? edge.source : '',
			target: typeof edge.target === 'string' ? edge.target : '',
			weight: typeof edge.weight === 'number' ? edge.weight : 0.1,
			color: edge.color
		};
	}

	private skipValue() {
		this.skipWhitespace();
		const c = this.peek();
		if (c === 34) {
			this.parseString();
			return;
		}
		if (c === 123) {
			this.i += 1;
			this.skipWhitespace();
			if (this.peek() === 125) {
				this.i += 1;
				return;
			}
			for (;;) {
				this.skipWhitespace();
				if (this.peek() !== 34) this.fail('Expected nested object key');
				this.parseString();
				this.skipWhitespace();
				this.expectCode(58);
				this.i += 1;
				this.skipValue();
				this.skipWhitespace();
				const next = this.peek();
				if (next === 44) {
					this.i += 1;
					continue;
				}
				if (next === 125) {
					this.i += 1;
					return;
				}
				this.fail('Malformed nested object');
			}
		}
		if (c === 91) {
			this.i += 1;
			this.skipWhitespace();
			if (this.peek() === 93) {
				this.i += 1;
				return;
			}
			for (;;) {
				this.skipValue();
				this.skipWhitespace();
				const next = this.peek();
				if (next === 44) {
					this.i += 1;
					continue;
				}
				if (next === 93) {
					this.i += 1;
					return;
				}
				this.fail('Malformed nested array');
			}
		}
		if (c === 45 || (c >= 48 && c <= 57)) {
			this.parseNumber();
			return;
		}
		// true / false / null
		while (this.i < this.length) {
			const code = this.text.charCodeAt(this.i);
			if (
				code === 44 ||
				code === 93 ||
				code === 125 ||
				code === 32 ||
				code === 10 ||
				code === 13 ||
				code === 9
			) {
				break;
			}
			this.i += 1;
		}
	}

	private parseNumber(): number {
		const start = this.i;
		if (this.peek() === 45) this.i += 1;
		while (this.i < this.length) {
			const c = this.text.charCodeAt(this.i);
			if (c >= 48 && c <= 57) this.i += 1;
			else break;
		}
		if (this.peek() === 46) {
			this.i += 1;
			while (this.i < this.length) {
				const c = this.text.charCodeAt(this.i);
				if (c >= 48 && c <= 57) this.i += 1;
				else break;
			}
		}
		const e = this.peek();
		if (e === 101 || e === 69) {
			this.i += 1;
			const sign = this.peek();
			if (sign === 43 || sign === 45) this.i += 1;
			while (this.i < this.length) {
				const c = this.text.charCodeAt(this.i);
				if (c >= 48 && c <= 57) this.i += 1;
				else break;
			}
		}
		const value = Number(this.text.slice(start, this.i));
		return Number.isFinite(value) ? value : 0;
	}

	private parseString(): string {
		this.i += 1; // opening quote
		const start = this.i;
		let hasEscape = false;
		while (this.i < this.length) {
			const code = this.text.charCodeAt(this.i);
			if (code === 34) {
				const value = this.text.slice(start, this.i);
				this.i += 1;
				return value;
			}
			if (code === 92) {
				hasEscape = true;
				break;
			}
			this.i += 1;
		}
		if (!hasEscape) this.fail('Unterminated string');

		let result = this.text.slice(start, this.i);
		while (this.i < this.length) {
			const code = this.text.charCodeAt(this.i);
			if (code === 34) {
				this.i += 1;
				return result;
			}
			if (code === 92) {
				this.i += 1;
				const escaped = this.text.charCodeAt(this.i);
				this.i += 1;
				switch (escaped) {
					case 34:
						result += '"';
						break;
					case 92:
						result += '\\';
						break;
					case 47:
						result += '/';
						break;
					case 98:
						result += '\b';
						break;
					case 102:
						result += '\f';
						break;
					case 110:
						result += '\n';
						break;
					case 114:
						result += '\r';
						break;
					case 116:
						result += '\t';
						break;
					case 117: {
						const hex = this.text.slice(this.i, this.i + 4);
						const value = Number.parseInt(hex, 16);
						this.i += 4;
						result += String.fromCharCode(Number.isFinite(value) ? value : 0);
						break;
					}
					default:
						result += String.fromCharCode(escaped);
				}
			} else {
				const chunkStart = this.i;
				while (this.i < this.length) {
					const next = this.text.charCodeAt(this.i);
					if (next === 34 || next === 92) break;
					this.i += 1;
				}
				result += this.text.slice(chunkStart, this.i);
			}
		}
		this.fail('Unterminated escaped string');
		return '';
	}

	private skipWhitespace() {
		while (this.i < this.length) {
			const c = this.text.charCodeAt(this.i);
			if (c === 32 || c === 10 || c === 13 || c === 9) this.i += 1;
			else break;
		}
	}

	private peek(): number {
		return this.i < this.length ? this.text.charCodeAt(this.i) : -1;
	}

	private expectCode(code: number) {
		if (this.peek() !== code) this.fail(`Expected character code ${code}`);
	}

	private fail(message: string): never {
		throw new Error(`${message} at character ${this.i}.`);
	}
}

export function parseGraphSource(text: string): ParsedGraphSource {
	const interner = new PaletteInterner();
	const rawNodes: SourceNode[] = [];
	const idToRaw = new Map<string, number>();
	let nodeColorIds: number[] = [];
	let yswsColorIds: number[] = [];

	let edgeCapacity = 1024;
	let edgeSource = new Uint32Array(edgeCapacity);
	let edgeTarget = new Uint32Array(edgeCapacity);
	let edgeWeight = new Float32Array(edgeCapacity);
	let edgeColorId = new Uint32Array(edgeCapacity);
	let edgeCount = 0;
	let rawDegree: Uint32Array | null = null;
	let edgeLookup: Map<string, number> | null = null;
	let deferredEdges: RawEdgeRecord[] | null = null;

	const ensureEdgeCapacity = () => {
		if (edgeCount < edgeCapacity) return;
		edgeCapacity *= 2;
		const grow = <T extends Float32Array | Uint32Array>(array: T, next: T): T => {
			next.set(array);
			return next;
		};
		edgeSource = grow(edgeSource, new Uint32Array(edgeCapacity));
		edgeTarget = grow(edgeTarget, new Uint32Array(edgeCapacity));
		edgeWeight = grow(edgeWeight, new Float32Array(edgeCapacity));
		edgeColorId = grow(edgeColorId, new Uint32Array(edgeCapacity));
	};

	const addEdge = (sourceId: string, targetId: string, weight: number, color?: string) => {
		if (!edgeLookup || !rawDegree) return;
		const source = edgeLookup.get(sourceId);
		const target = edgeLookup.get(targetId);
		if (source === undefined || target === undefined || source === target) return;
		ensureEdgeCapacity();
		edgeSource[edgeCount] = source;
		edgeTarget[edgeCount] = target;
		edgeWeight[edgeCount] = Number.isFinite(weight)
			? Math.max(0.0001, Math.min(1, weight))
			: 0.1;
		edgeColorId[edgeCount] = interner.intern(color, DEFAULT_EDGE_ID);
		rawDegree[source] += 1;
		rawDegree[target] += 1;
		edgeCount += 1;
	};

	const parser = new SourceParser(text, {
		onNode(node) {
			if (idToRaw.has(node.id)) return;
			const rawIndex = rawNodes.length;
			idToRaw.set(node.id, rawIndex);
			rawNodes.push(node);
			nodeColorIds.push(interner.intern(node.color, DEFAULT_NODE_ID));
			const yswsColor =
				typeof node.ysws === 'string' && COLORS[node.ysws]
					? COLORS[node.ysws]
					: DEFAULT_NODE_COLOR;
			yswsColorIds.push(interner.intern(yswsColor, DEFAULT_NODE_ID));
		},
		nodesDone() {
			rawDegree = new Uint32Array(rawNodes.length);
			edgeLookup = idToRaw;
			if (deferredEdges) {
				for (const edge of deferredEdges) {
					addEdge(edge.source, edge.target, edge.weight, edge.color);
				}
				deferredEdges = null;
			}
		},
		onEdge(source, target, weight, color) {
			if (edgeLookup) addEdge(source, target, weight, color);
			else {
				if (!deferredEdges) deferredEdges = [];
				deferredEdges.push({ source, target, weight, color });
			}
		}
	});

	parser.parse();

	if (!rawDegree) rawDegree = new Uint32Array(0);
	const finalDegree = rawDegree;

	return {
		rawNodes,
		rawDegree: finalDegree,
		nodeColorId: Uint32Array.from(nodeColorIds),
		nodeYswsColorId: Uint32Array.from(yswsColorIds),
		edgeCount,
		edgeSource: edgeSource.slice(0, edgeCount),
		edgeTarget: edgeTarget.slice(0, edgeCount),
		edgeWeight: edgeWeight.slice(0, edgeCount),
		edgeColorId: edgeColorId.slice(0, edgeCount),
		palette: interner.palette
	};
}
