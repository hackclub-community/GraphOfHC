import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";

/**
 * Converts a legacy JSON render graph (`render.json`) into the compact raw
 * binary format (`render.bin`) consumed by the frontend.
 *
 * Run from the ./scripts directory:
 *   npx tsx zzz_renderCompression.ts
 *   npx tsx zzz_renderCompression.ts --gzip
 *   npx tsx zzz_renderCompression.ts --verify
 */

export const BINARY_MAGIC = "CGRB";
export const BINARY_VERSION = 2;
export const BINARY_HEADER_SIZE = 112;

const STRING_CODEC_RAW = 0;
const STRING_CODEC_DEFLATE = 1;

const SECTION_COUNT = 6;
const SECTION_PALETTE = 0;
const SECTION_COMMUNITY = 1;
const SECTION_NODES = 2;
const SECTION_EDGES = 3;
const SECTION_STRINGS = 4;
const SECTION_OVERRIDES = 5;

const DEFAULT_NODE_COLOR = "#d3d3d3";
const DEFAULT_EDGE_COLOR = "#808080";
const DEFAULT_INTER_EDGE_COLOR = "#6b7280";
const NO_SIBLING_COLOR = 0xffff;

interface CliOptions {
  inputPath: string;
  outputPath: string;
  gzip: boolean;
  verify: boolean;
}

interface ParsedGraph {
  ids: string[];
  names: string[];
  xs: number[];
  ys: number[];
  communityIds: number[];
  nodeColors: string[];
  ysws: string[];
  hours: Array<number | null>;
  edgeOwner: number[];
  edgeTarget: number[];
  edgeColors: string[];
}

interface EncodedGraph {
  binary: Buffer;
  palette: string[];
  ids: string[];
  names: string[];
  xs: number[];
  ys: number[];
  communityIds: number[];
  nodeColorIds: Uint16Array;
  ysws: string[];
  hours: Array<number | null>;
  hoursBits: number;
  edgeOffsets: Uint32Array;
  edgeOwners: Uint32Array;
  edgeTargets: Uint32Array;
  edgeColorIds: Uint16Array;
  defaultInterColorId: number;
  indexWidth: number;
  siblingColors: Uint16Array;
}

const normalizeHours = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const match = /-?\d+(?:\.\d+)?/.exec(value);
    if (match) {
      const parsed = Number(match[0]);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }
  return null;
};

const validateHours = (value: number): void => {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Unsupported hours value "${value}"; expected a non-negative integer.`);
  }
};

const selectHoursBits = (hours: Array<number | null>): number => {
  let maxHours = 0;
  for (const value of hours) {
    if (value === null) continue;
    validateHours(value);
    if (value > maxHours) maxHours = value;
  }
  for (const bits of [10, 11, 12]) {
    if (maxHours <= (1 << bits) - 2) return bits;
  }
  if (maxHours > 0xfffe) {
    throw new Error("Hours overflow the 16-bit unsigned range.");
  }
  return 16;
};

const varintLength = (value: number): number => {
  let length = 1;
  let remaining = value;
  while (remaining >= 128) {
    remaining = Math.floor(remaining / 128);
    length += 1;
  }
  return length;
};

const writeVarint = (buffer: Buffer, offset: number, value: number): number => {
  let remaining = value;
  let cursor = offset;
  while (remaining >= 128) {
    buffer[cursor] = (remaining % 128) | 0x80;
    remaining = Math.floor(remaining / 128);
    cursor += 1;
  }
  buffer[cursor] = remaining;
  return cursor + 1;
};

const readVarint = (buffer: Buffer, offset: number): { value: number; next: number } => {
  let value = 0;
  let multiplier = 1;
  let cursor = offset;
  for (;;) {
    if (cursor >= buffer.length) {
      throw new Error("Truncated varint in binary graph.");
    }
    const byte = buffer[cursor];
    cursor += 1;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, next: cursor };
    multiplier *= 128;
    if (multiplier > 2 ** 35) {
      throw new Error("Varint is too large in binary graph.");
    }
  }
};

const getArgValue = (name: string): string | undefined => {
  const prefix = `--${name}=`;
  const arg = process.argv.find((value) => value.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : undefined;
};

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

const readCliOptions = (): CliOptions => {
  const scriptDir = __dirname;
  const defaultInput = path.resolve(scriptDir, "..", "generated", "render.json");
  const defaultOutput = path.resolve(scriptDir, "..", "generated", "render.bin");
  const inputArg = getArgValue("input");
  const outputArg = getArgValue("output");
  return {
    inputPath: inputArg ? path.resolve(process.cwd(), inputArg) : defaultInput,
    outputPath: outputArg ? path.resolve(process.cwd(), outputArg) : defaultOutput,
    gzip: hasFlag("gzip"),
    verify: hasFlag("verify"),
  };
};

const normalizeHexColor = (value: string): string => {
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    throw new Error(`Unsupported color value "${String(value)}"; expected #RRGGBB.`);
  }
  return value.trim().toLowerCase();
};

const hexToRgb = (hex: string): [number, number, number] => {
  const value = normalizeHexColor(hex);
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
};

const rgbToHex = (r: number, g: number, b: number): string =>
  `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b
    .toString(16)
    .padStart(2, "0")}`;

/**
 * Schema-aware scanner over render.json. It avoids materializing the huge edge
 * array as JS objects and only retains fields needed by the binary format.
 */
class RenderJsonScanner {
  private i = 0;
  private readonly length: number;

  constructor(
    private readonly text: string,
    private readonly hooks: {
      onNode(node: {
        id: string;
        name: string;
        x: number;
        y: number;
        communityId: number;
        color: string;
        ysws: string;
        hours: unknown;
      }): void;
      onEdge(edge: { source: string; target: string; color: string }): void;
    }
  ) {
    this.length = text.length;
  }

  parse(): void {
    this.skipWhitespace();
    this.expect(123); // {
    this.i += 1;
    this.skipWhitespace();
    if (this.peek() === 125) {
      this.i += 1;
      return;
    }

    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 34) this.fail("Expected top-level object key");
      const key = this.parseString();
      this.skipWhitespace();
      this.expect(58); // :
      this.i += 1;
      this.skipWhitespace();

      if (key === "nodes" && this.peek() === 91) {
        this.parseNodes();
      } else if (key === "edges" && this.peek() === 91) {
        this.parseEdges();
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
      this.fail("Expected comma or closing brace");
    }
  }

  private parseNodes(): void {
    this.i += 1; // [
    this.skipWhitespace();
    if (this.peek() === 93) {
      this.i += 1;
      return;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 123) this.fail("Expected node object");
      const node = this.parseNodeObject();
      if (node) this.hooks.onNode(node);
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
      this.fail("Expected comma or closing bracket in nodes");
    }
  }

  private parseNodeObject(): {
    id: string;
    name: string;
    x: number;
    y: number;
    communityId: number;
    color: string;
    ysws: string;
    hours: unknown;
  } | null {
    this.i += 1; // {
    let id: unknown;
    let name: string | undefined;
    let x: unknown;
    let y: unknown;
    let communityId: unknown;
    let color: unknown;
    let ysws: string | undefined;
    let hours: unknown;
    this.skipWhitespace();
    if (this.peek() === 125) {
      this.i += 1;
      return null;
    }

    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 34) this.fail("Expected node field name");
      const key = this.parseString();
      this.skipWhitespace();
      this.expect(58);
      this.i += 1;
      this.skipWhitespace();

      if (key === "id" || key === "color") {
        if (this.peek() === 34) {
          const value = this.parseString();
          if (key === "id") id = value;
          else color = value;
        } else {
          this.skipValue();
        }
      } else if (key === "name") {
        if (this.peek() === 34) name = this.parseString();
        else this.skipValue();
      } else if (key === "ysws") {
        if (this.peek() === 34) ysws = this.parseString();
        else this.skipValue();
      } else if (key === "hours") {
        const c = this.peek();
        if (c === 34) hours = this.parseString();
        else if (this.isNumberStart(c)) hours = this.parseNumber();
        else this.skipValue();
      } else if (key === "x" || key === "y" || key === "communityId") {
        if (this.isNumberStart(this.peek())) {
          const value = this.parseNumber();
          if (key === "x") x = value;
          else if (key === "y") y = value;
          else communityId = value;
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
      this.fail("Expected comma or closing brace in node");
    }

    if (
      typeof id !== "string" ||
      typeof x !== "number" ||
      !Number.isFinite(x) ||
      typeof y !== "number" ||
      !Number.isFinite(y) ||
      typeof communityId !== "number" ||
      !Number.isInteger(communityId) ||
      communityId < 0 ||
      typeof color !== "string"
    ) {
      throw new Error(`Invalid render node record for id "${String(id)}".`);
    }
    return { id, name: name ?? "", x, y, communityId, color, ysws: ysws ?? "", hours };
  }

  private parseEdges(): void {
    this.i += 1; // [
    this.skipWhitespace();
    if (this.peek() === 93) {
      this.i += 1;
      return;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 123) this.fail("Expected edge object");
      const edge = this.parseEdgeObject();
      this.hooks.onEdge(edge);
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
      this.fail("Expected comma or closing bracket in edges");
    }
  }

  private parseEdgeObject(): { source: string; target: string; color: string } {
    this.i += 1; // {
    let source: unknown;
    let target: unknown;
    let color: unknown;
    this.skipWhitespace();
    if (this.peek() === 125) {
      this.i += 1;
      throw new Error("Empty edge record in render graph.");
    }

    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 34) this.fail("Expected edge field name");
      const key = this.parseString();
      this.skipWhitespace();
      this.expect(58);
      this.i += 1;
      this.skipWhitespace();

      if (key === "source" || key === "target" || key === "color") {
        if (this.peek() === 34) {
          const value = this.parseString();
          if (key === "source") source = value;
          else if (key === "target") target = value;
          else color = value;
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
      this.fail("Expected comma or closing brace in edge");
    }

    if (typeof source !== "string" || typeof target !== "string" || typeof color !== "string") {
      throw new Error("Edge record is missing source/target/color.");
    }
    return { source, target, color };
  }

  private skipValue(): void {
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
        if (this.peek() !== 34) this.fail("Expected nested object key");
        this.parseString();
        this.skipWhitespace();
        this.expect(58);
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
        this.fail("Malformed nested object");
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
        this.fail("Malformed nested array");
      }
    }
    if (this.isNumberStart(c)) {
      this.parseNumber();
      return;
    }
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

  private isNumberStart(c: number): boolean {
    return c === 45 || (c >= 48 && c <= 57);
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
    if (!hasEscape) this.fail("Unterminated string");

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
            result += "\\";
            break;
          case 47:
            result += "/";
            break;
          case 98:
            result += "\b";
            break;
          case 102:
            result += "\f";
            break;
          case 110:
            result += "\n";
            break;
          case 114:
            result += "\r";
            break;
          case 116:
            result += "\t";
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
    this.fail("Unterminated escaped string");
    return "";
  }

  private skipWhitespace(): void {
    while (this.i < this.length) {
      const c = this.text.charCodeAt(this.i);
      if (c === 32 || c === 10 || c === 13 || c === 9) this.i += 1;
      else break;
    }
  }

  private peek(): number {
    return this.i < this.length ? this.text.charCodeAt(this.i) : -1;
  }

  private expect(code: number): void {
    if (this.peek() !== code) this.fail(`Expected character code ${code}`);
  }

  private fail(message: string): never {
    throw new Error(`${message} at character ${this.i}.`);
  }
}

function parseRenderJson(text: string): ParsedGraph {
  const ids: string[] = [];
  const names: string[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  const communityIds: number[] = [];
  const nodeColors: string[] = [];
  const ysws: string[] = [];
  const hours: Array<number | null> = [];
  const idToIndex = new Map<string, number>();

  const edgeOwner: number[] = [];
  const edgeTarget: number[] = [];
  const edgeColors: string[] = [];
  const seenPairs = new Set<number>();
  let skippedDuplicates = 0;
  let skippedSelfLoops = 0;

  const scanner = new RenderJsonScanner(text, {
    onNode(node) {
      if (idToIndex.has(node.id)) {
        throw new Error(`Duplicate node id "${node.id}" in render.json.`);
      }
      idToIndex.set(node.id, ids.length);
      ids.push(node.id);
      names.push(node.name ?? "");
      xs.push(node.x);
      ys.push(node.y);
      communityIds.push(node.communityId);
      nodeColors.push(normalizeHexColor(node.color));
      ysws.push(node.ysws);
      hours.push(normalizeHours(node.hours));
    },
    onEdge(edge) {
      const a = idToIndex.get(edge.source);
      const b = idToIndex.get(edge.target);
      if (a === undefined || b === undefined) {
        throw new Error(
          `Edge references unknown node id(s): "${edge.source}" -> "${edge.target}".`
        );
      }
      if (a === b) {
        skippedSelfLoops += 1;
        return;
      }
      const owner = Math.min(a, b);
      const target = Math.max(a, b);
      // Numeric key is exact below Number.MAX_SAFE_INTEGER for current graph sizes.
      const key = owner * ids.length + target;
      if (seenPairs.has(key)) {
        skippedDuplicates += 1;
        return;
      }
      seenPairs.add(key);
      edgeOwner.push(owner);
      edgeTarget.push(target);
      edgeColors.push(normalizeHexColor(edge.color));
    },
  });
  scanner.parse();

  if (ids.length === 0) {
    throw new Error("render.json contains no nodes.");
  }

  console.log(
    `Scanned ${ids.length} nodes and ${edgeOwner.length} deduplicated edges` +
      (skippedDuplicates > 0 || skippedSelfLoops > 0
        ? ` (skipped ${skippedDuplicates} duplicate edges, ${skippedSelfLoops} self-loops).`
        : ".")
  );

  return {
    ids,
    names,
    xs,
    ys,
    communityIds,
    nodeColors,
    ysws,
    hours,
    edgeOwner,
    edgeTarget,
    edgeColors,
  };
}

function encodeRenderGraph(graph: ParsedGraph): EncodedGraph {
  const nodeCount = graph.ids.length;
  const edgeCount = graph.edgeOwner.length;
  const maxCommunity = graph.communityIds.reduce((max, value) => Math.max(max, value), 0);
  if (maxCommunity > 0xfffe) {
    throw new Error(`communityId ${maxCommunity} exceeds the u16 community table limit.`);
  }
  const communityCount = maxCommunity + 1;

  const palette: string[] = [];
  const paletteIndex = new Map<string, number>();
  const internColor = (hex: string): number => {
    const normalized = normalizeHexColor(hex);
    const existing = paletteIndex.get(normalized);
    if (existing !== undefined) return existing;
    const id = palette.length;
    if (id > 0xffff) {
      throw new Error("Color palette exceeds 65,535 entries.");
    }
    palette.push(normalized);
    paletteIndex.set(normalized, id);
    return id;
  };

  const defaultNodeColorId = internColor(DEFAULT_NODE_COLOR);
  const defaultEdgeColorId = internColor(DEFAULT_EDGE_COLOR);
  const defaultInterColorId = internColor(DEFAULT_INTER_EDGE_COLOR);

  const nodeColorIds = new Uint16Array(nodeCount);
  for (let i = 0; i < nodeCount; i += 1) {
    nodeColorIds[i] = internColor(graph.nodeColors[i]);
  }

  const rawEdgeColorIds = new Uint16Array(edgeCount);
  for (let e = 0; e < edgeCount; e += 1) {
    rawEdgeColorIds[e] = internColor(graph.edgeColors[e]);
  }

  // Order edges by owning node, then target index. This makes each node's
  // adjacency slice contiguous and deterministic.
  const order = new Uint32Array(edgeCount);
  for (let e = 0; e < edgeCount; e += 1) order[e] = e;
  order.sort(
    (a, b) =>
      graph.edgeOwner[a] - graph.edgeOwner[b] ||
      graph.edgeTarget[a] - graph.edgeTarget[b] ||
      a - b
  );

  const edgeOwners = new Uint32Array(edgeCount);
  const edgeTargets = new Uint32Array(edgeCount);
  const edgeColorIds = new Uint16Array(edgeCount);
  for (let rank = 0; rank < edgeCount; rank += 1) {
    const e = order[rank];
    edgeOwners[rank] = graph.edgeOwner[e];
    edgeTargets[rank] = graph.edgeTarget[e];
    edgeColorIds[rank] = rawEdgeColorIds[e];
  }

  const edgeOffsets = new Uint32Array(nodeCount + 1);
  for (let e = 0; e < edgeCount; e += 1) {
    edgeOffsets[edgeOwners[e] + 1] += 1;
  }
  for (let i = 0; i < nodeCount; i += 1) {
    edgeOffsets[i + 1] += edgeOffsets[i];
  }

  // Derive per-community sibling edge colors. A community that only ever emits
  // the inter-community color has no sibling color; 0xFFFF marks "none".
  const siblingCandidate = new Int32Array(communityCount).fill(-1);
  for (let e = 0; e < edgeCount; e += 1) {
    const owner = edgeOwners[e];
    const target = edgeTargets[e];
    const ownerCommunity = graph.communityIds[owner];
    const targetCommunity = graph.communityIds[target];
    if (ownerCommunity === targetCommunity) continue;
    const colorId = edgeColorIds[e];
    if (colorId === defaultInterColorId) continue;

    for (const community of [ownerCommunity, targetCommunity]) {
      const previous = siblingCandidate[community];
      if (previous === -1) siblingCandidate[community] = colorId;
      else if (previous !== colorId) siblingCandidate[community] = -2;
    }
  }

  const siblingColors = new Uint16Array(communityCount).fill(NO_SIBLING_COLOR);
  for (let c = 0; c < communityCount; c += 1) {
    if (siblingCandidate[c] >= 0) {
      siblingColors[c] = siblingCandidate[c];
    }
  }

  // Validate the inference rule against every edge; keep a sparse override list
  // for any edge that does not match.
  const overrideEdgeIndices: number[] = [];
  const overrideColorIds: number[] = [];
  for (let e = 0; e < edgeCount; e += 1) {
    const owner = edgeOwners[e];
    const target = edgeTargets[e];
    const ownerCommunity = graph.communityIds[owner];
    const targetCommunity = graph.communityIds[target];
    let inferredColorId: number;
    if (ownerCommunity === targetCommunity) {
      inferredColorId = nodeColorIds[owner];
    } else if (
      siblingColors[ownerCommunity] !== NO_SIBLING_COLOR &&
      siblingColors[ownerCommunity] === siblingColors[targetCommunity]
    ) {
      inferredColorId = siblingColors[ownerCommunity];
    } else {
      inferredColorId = defaultInterColorId;
    }
    if (inferredColorId !== edgeColorIds[e]) {
      overrideEdgeIndices.push(e);
      overrideColorIds.push(edgeColorIds[e]);
    }
  }

  const indexWidth = nodeCount <= 0x10000 ? 2 : 4;
  const hoursBits = selectHoursBits(graph.hours);

  // Palette section: RGB triples.
  const paletteBuffer = Buffer.alloc(palette.length * 3);
  for (let i = 0; i < palette.length; i += 1) {
    const [r, g, b] = hexToRgb(palette[i]);
    paletteBuffer[i * 3] = r;
    paletteBuffer[i * 3 + 1] = g;
    paletteBuffer[i * 3 + 2] = b;
  }

  // Community sibling color table.
  const communityBuffer = Buffer.alloc(communityCount * 2);
  for (let c = 0; c < communityCount; c += 1) {
    communityBuffer.writeUInt16LE(siblingColors[c], c * 2);
  }

  // Node columns: x f32[], y f32[], community u16[], colorId u16[], packed hours.
  const packedHoursSize = Math.ceil((nodeCount * hoursBits) / 8);
  const nodeBuffer = Buffer.alloc(nodeCount * 12 + packedHoursSize);
  let nodeOffset = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    nodeBuffer.writeFloatLE(graph.xs[i], nodeOffset);
    nodeOffset += 4;
  }
  for (let i = 0; i < nodeCount; i += 1) {
    nodeBuffer.writeFloatLE(graph.ys[i], nodeOffset);
    nodeOffset += 4;
  }
  for (let i = 0; i < nodeCount; i += 1) {
    nodeBuffer.writeUInt16LE(graph.communityIds[i], nodeOffset);
    nodeOffset += 2;
  }
  for (let i = 0; i < nodeCount; i += 1) {
    nodeBuffer.writeUInt16LE(nodeColorIds[i], nodeOffset);
    nodeOffset += 2;
  }
  const hoursSentinel = (1 << hoursBits) - 1;
  let hoursBitOffset = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    const value = graph.hours[i] === null ? hoursSentinel : graph.hours[i]!;
    for (let bit = 0; bit < hoursBits; bit += 1) {
      if ((value >> bit) & 1) {
        const byteIndex = nodeOffset + (hoursBitOffset >> 3);
        nodeBuffer[byteIndex] |= 1 << (hoursBitOffset & 7);
      }
      hoursBitOffset += 1;
    }
  }

  // Edge section: offsets u32[n+1], then target indices.
  const edgeBuffer = Buffer.alloc((nodeCount + 1) * 4 + edgeCount * indexWidth);
  for (let i = 0; i <= nodeCount; i += 1) {
    edgeBuffer.writeUInt32LE(edgeOffsets[i], i * 4);
  }
  let edgeOffset = (nodeCount + 1) * 4;
  for (let e = 0; e < edgeCount; e += 1) {
    if (indexWidth === 2) {
      edgeBuffer.writeUInt16LE(edgeTargets[e], edgeOffset);
      edgeOffset += 2;
    } else {
      edgeBuffer.writeUInt32LE(edgeTargets[e], edgeOffset);
      edgeOffset += 4;
    }
  }

  // Strings section: deflated
  // [name offsets][id offsets][name bytes][id bytes][varint ysws length + ysws bytes]...
  const offsetTableSize = (nodeCount + 1) * 4;
  const nameByteLengths = graph.names.map((value) => Buffer.byteLength(value, "utf8"));
  const idByteLengths = graph.ids.map((value) => Buffer.byteLength(value, "utf8"));
  const yswsByteLengths = graph.ysws.map((value) => Buffer.byteLength(value, "utf8"));
  let nameBytesTotal = 0;
  let idBytesTotal = 0;
  let yswsBytesTotal = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    nameBytesTotal += nameByteLengths[i];
    idBytesTotal += idByteLengths[i];
    yswsBytesTotal += varintLength(yswsByteLengths[i]) + yswsByteLengths[i];
  }
  const stringRawSize = offsetTableSize * 2 + nameBytesTotal + idBytesTotal + yswsBytesTotal;
  const stringRaw = Buffer.alloc(stringRawSize);
  let offsetWrite = 0;
  let nameCursor = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    stringRaw.writeUInt32LE(nameCursor, offsetWrite);
    offsetWrite += 4;
    nameCursor += nameByteLengths[i];
  }
  stringRaw.writeUInt32LE(nameCursor, offsetWrite);
  offsetWrite += 4;
  let idCursor = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    stringRaw.writeUInt32LE(idCursor, offsetWrite);
    offsetWrite += 4;
    idCursor += idByteLengths[i];
  }
  stringRaw.writeUInt32LE(idCursor, offsetWrite);
  offsetWrite += 4;

  let bytesPos = offsetTableSize * 2;
  for (let i = 0; i < nodeCount; i += 1) {
    bytesPos += stringRaw.write(graph.names[i], bytesPos, nameByteLengths[i], "utf8");
  }
  for (let i = 0; i < nodeCount; i += 1) {
    bytesPos += stringRaw.write(graph.ids[i], bytesPos, idByteLengths[i], "utf8");
  }
  for (let i = 0; i < nodeCount; i += 1) {
    bytesPos = writeVarint(stringRaw, bytesPos, yswsByteLengths[i]);
    bytesPos += stringRaw.write(graph.ysws[i], bytesPos, yswsByteLengths[i], "utf8");
  }
  if (bytesPos !== stringRawSize) {
    throw new Error(`String section layout mismatch: wrote ${bytesPos}, expected ${stringRawSize}.`);
  }

  const stringBuffer = zlib.deflateSync(stringRaw, { level: 9 });

  // Sparse edge color overrides: (u32 edgeIndex, u16 paletteId).
  const overrideBuffer = Buffer.alloc(overrideEdgeIndices.length * 6);
  for (let i = 0; i < overrideEdgeIndices.length; i += 1) {
    overrideBuffer.writeUInt32LE(overrideEdgeIndices[i], i * 6);
    overrideBuffer.writeUInt16LE(overrideColorIds[i], i * 6 + 4);
  }

  const sectionBuffers: Buffer[] = new Array(SECTION_COUNT);
  sectionBuffers[SECTION_PALETTE] = paletteBuffer;
  sectionBuffers[SECTION_COMMUNITY] = communityBuffer;
  sectionBuffers[SECTION_NODES] = nodeBuffer;
  sectionBuffers[SECTION_EDGES] = edgeBuffer;
  sectionBuffers[SECTION_STRINGS] = stringBuffer;
  sectionBuffers[SECTION_OVERRIDES] = overrideBuffer;

  const sectionOffsets = new Array<number>(SECTION_COUNT).fill(0);
  const sectionLengths = new Array<number>(SECTION_COUNT).fill(0);
  let totalSize = BINARY_HEADER_SIZE;
  for (let s = 0; s < SECTION_COUNT; s += 1) {
    totalSize = Math.ceil(totalSize / 4) * 4;
    sectionOffsets[s] = totalSize;
    sectionLengths[s] = sectionBuffers[s].length;
    totalSize += sectionBuffers[s].length;
  }
  totalSize = Math.ceil(totalSize / 4) * 4;

  const header = Buffer.alloc(BINARY_HEADER_SIZE);
  header.write(BINARY_MAGIC, 0, "ascii");
  header.writeUInt16LE(BINARY_VERSION, 4);
  header.writeUInt16LE(BINARY_HEADER_SIZE, 6);
  header.writeUInt32LE(1, 8); // flags: bit0 = strings deflated
  header.writeUInt32LE(nodeCount, 12);
  header.writeUInt32LE(edgeCount, 16);
  header.writeUInt32LE(communityCount, 20);
  header.writeUInt16LE(palette.length, 24);
  header.writeUInt16LE(defaultNodeColorId, 26);
  header.writeUInt16LE(defaultEdgeColorId, 28);
  header.writeUInt16LE(defaultInterColorId, 30);
  header.writeUInt8(indexWidth, 32);
  header.writeUInt8(STRING_CODEC_DEFLATE, 33);
  header.writeUInt8(hoursBits, 34);
  header.writeUInt8(0, 35);
  header.writeUInt32LE(stringRawSize, 36);
  for (let s = 0; s < SECTION_COUNT; s += 1) {
    header.writeUInt32LE(sectionOffsets[s], 40 + s * 8);
    header.writeUInt32LE(sectionLengths[s], 40 + s * 8 + 4);
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < nodeCount; i += 1) {
    if (graph.xs[i] < minX) minX = graph.xs[i];
    if (graph.xs[i] > maxX) maxX = graph.xs[i];
    if (graph.ys[i] < minY) minY = graph.ys[i];
    if (graph.ys[i] > maxY) maxY = graph.ys[i];
  }
  header.writeFloatLE(minX, 88);
  header.writeFloatLE(maxX, 92);
  header.writeFloatLE(minY, 96);
  header.writeFloatLE(maxY, 100);

  const binary = Buffer.alloc(totalSize);
  header.copy(binary, 0);
  for (let s = 0; s < SECTION_COUNT; s += 1) {
    sectionBuffers[s].copy(binary, sectionOffsets[s]);
  }

  if (overrideEdgeIndices.length > 0) {
    console.log(
      `Edge color inference needed ${overrideEdgeIndices.length} sparse override(s).`
    );
  } else {
    console.log("All edge colors inferred from nodes/communities (0 overrides).");
  }

  return {
    binary,
    palette,
    ids: graph.ids,
    names: graph.names,
    xs: graph.xs,
    ys: graph.ys,
    communityIds: graph.communityIds,
    nodeColorIds,
    ysws: graph.ysws,
    hours: graph.hours,
    hoursBits,
    edgeOffsets,
    edgeOwners,
    edgeTargets,
    edgeColorIds,
    defaultInterColorId,
    indexWidth,
    siblingColors,
  };
}

function verifyEncodedGraph(binary: Buffer, expected: EncodedGraph): void {
  const fail = (message: string): never => {
    throw new Error(`Verification failed: ${message}`);
  };
  if (binary.toString("ascii", 0, 4) !== BINARY_MAGIC) fail("bad magic");
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const version = view.getUint16(4, true);
  const headerSize = view.getUint16(6, true);
  if (version !== BINARY_VERSION) fail(`unexpected version ${version}`);
  if (headerSize !== BINARY_HEADER_SIZE) fail(`unexpected headerSize ${headerSize}`);
  const nodeCount = view.getUint32(12, true);
  const edgeCount = view.getUint32(16, true);
  const communityCount = view.getUint32(20, true);
  const paletteCount = view.getUint16(24, true);
  const defaultInterColorId = view.getUint16(30, true);
  const indexWidth = view.getUint8(32);
  const stringCodec = view.getUint8(33);
  const hoursBits = view.getUint8(34);
  if (nodeCount !== expected.ids.length) fail("nodeCount mismatch");
  if (edgeCount !== expected.edgeTargets.length) fail("edgeCount mismatch");
  if (paletteCount !== expected.palette.length) fail("paletteCount mismatch");
  if (indexWidth !== expected.indexWidth) fail("indexWidth mismatch");
  if (hoursBits !== expected.hoursBits) fail("hoursBits mismatch");
  if (defaultInterColorId !== expected.defaultInterColorId) fail("inter color mismatch");
  if (communityCount !== expected.siblingColors.length) fail("communityCount mismatch");

  const sectionOffset = (s: number) => view.getUint32(40 + s * 8, true);
  const sectionLength = (s: number) => view.getUint32(40 + s * 8 + 4, true);
  const ensureSection = (s: number) => {
    const offset = sectionOffset(s);
    const length = sectionLength(s);
    if (offset < headerSize || offset + length > binary.length) {
      fail(`section ${s} out of bounds`);
    }
    return { offset, length };
  };
  for (let s = 0; s < SECTION_COUNT; s += 1) ensureSection(s);

  const paletteSection = ensureSection(SECTION_PALETTE);
  if (paletteSection.length !== paletteCount * 3) fail("palette section size mismatch");
  for (let i = 0; i < paletteCount; i += 1) {
    const p = paletteSection.offset + i * 3;
    const rgb = rgbToHex(binary[p], binary[p + 1], binary[p + 2]);
    if (rgb !== expected.palette[i]) fail(`palette[${i}] mismatch`);
  }

  const communitySection = ensureSection(SECTION_COMMUNITY);
  if (communitySection.length !== communityCount * 2) fail("community section size mismatch");
  for (let c = 0; c < communityCount; c += 1) {
    const value = view.getUint16(communitySection.offset + c * 2, true);
    if (value !== expected.siblingColors[c]) fail(`sibling color for community ${c} mismatch`);
  }

  const nodeSection = ensureSection(SECTION_NODES);
  const packedHoursSize = Math.ceil((nodeCount * hoursBits) / 8);
  if (nodeSection.length !== nodeCount * 12 + packedHoursSize) {
    fail("node section size mismatch");
  }
  const xBase = nodeSection.offset;
  const yBase = xBase + nodeCount * 4;
  const communityBase = yBase + nodeCount * 4;
  const colorBase = communityBase + nodeCount * 2;
  const hoursBase = colorBase + nodeCount * 2;
  const hoursSentinel = (1 << hoursBits) - 1;
  for (let i = 0; i < nodeCount; i += 1) {
    const x = view.getFloat32(xBase + i * 4, true);
    const y = view.getFloat32(yBase + i * 4, true);
    const community = view.getUint16(communityBase + i * 2, true);
    const colorId = view.getUint16(colorBase + i * 2, true);
    if (x !== Math.fround(expected.xs[i])) fail(`node ${i} x mismatch`);
    if (y !== Math.fround(expected.ys[i])) fail(`node ${i} y mismatch`);
    if (community !== expected.communityIds[i]) fail(`node ${i} community mismatch`);
    if (colorId !== expected.nodeColorIds[i]) fail(`node ${i} color mismatch`);
    let packed = 0;
    const bitStart = i * hoursBits;
    for (let bit = 0; bit < hoursBits; bit += 1) {
      const bitPos = bitStart + bit;
      const bitValue = (binary[hoursBase + (bitPos >> 3)] >> (bitPos & 7)) & 1;
      packed |= bitValue << bit;
    }
    const expectedHours = expected.hours[i];
    if (expectedHours === null) {
      if (packed !== hoursSentinel) fail(`node ${i} missing-hours sentinel mismatch`);
    } else if (packed !== expectedHours) {
      fail(`node ${i} hours mismatch`);
    }
  }

  const edgeSection = ensureSection(SECTION_EDGES);
  const offsetsSize = (nodeCount + 1) * 4;
  if (edgeSection.length !== offsetsSize + edgeCount * indexWidth) {
    fail("edge section size mismatch");
  }
  const decodedOffsets = new Uint32Array(nodeCount + 1);
  for (let i = 0; i <= nodeCount; i += 1) {
    decodedOffsets[i] = view.getUint32(edgeSection.offset + i * 4, true);
  }
  if (decodedOffsets[nodeCount] !== edgeCount) fail("edge offset total mismatch");
  const targetBase = edgeSection.offset + offsetsSize;
  for (let e = 0; e < edgeCount; e += 1) {
    const target =
      indexWidth === 2
        ? view.getUint16(targetBase + e * 2, true)
        : view.getUint32(targetBase + e * 4, true);
    if (target !== expected.edgeTargets[e]) fail(`edge ${e} target mismatch`);
  }
  for (let i = 0; i <= nodeCount; i += 1) {
    if (decodedOffsets[i] !== expected.edgeOffsets[i]) fail(`edge offset ${i} mismatch`);
  }

  const stringSection = ensureSection(SECTION_STRINGS);
  const rawSize = view.getUint32(36, true);
  const compressed = binary.subarray(
    stringSection.offset,
    stringSection.offset + stringSection.length
  );
  let stringRaw: Buffer;
  if (stringCodec === STRING_CODEC_DEFLATE) {
    stringRaw = zlib.inflateSync(compressed);
  } else if (stringCodec === STRING_CODEC_RAW) {
    stringRaw = Buffer.from(compressed);
  } else {
    fail(`unknown string codec ${stringCodec}`);
    return;
  }
  if (stringRaw.length !== rawSize) fail("inflated string section size mismatch");
  const rawView = new DataView(stringRaw.buffer, stringRaw.byteOffset, stringRaw.byteLength);
  const tableSize = (nodeCount + 1) * 4;
  const namesBytesStart = tableSize * 2;
  const namesByteLength = rawView.getUint32(nodeCount * 4, true);
  const idsBytesStart = namesBytesStart + namesByteLength;
  const idsByteLength = rawView.getUint32(tableSize + nodeCount * 4, true);
  let yswsCursor = idsBytesStart + idsByteLength;
  if (yswsCursor > stringRaw.length) fail("string bytes size mismatch");
  for (let i = 0; i < nodeCount; i += 1) {
    const nStart = rawView.getUint32(i * 4, true);
    const nEnd = rawView.getUint32((i + 1) * 4, true);
    const name = stringRaw.toString("utf8", namesBytesStart + nStart, namesBytesStart + nEnd);
    if (name !== expected.names[i]) fail(`node ${i} name mismatch`);
    const iStart = rawView.getUint32(tableSize + i * 4, true);
    const iEnd = rawView.getUint32(tableSize + (i + 1) * 4, true);
    const id = stringRaw.toString("utf8", idsBytesStart + iStart, idsBytesStart + iEnd);
    if (id !== expected.ids[i]) fail(`node ${i} id mismatch`);
  }
  for (let i = 0; i < nodeCount; i += 1) {
    if (yswsCursor >= stringRaw.length) fail(`node ${i} ysws is missing`);
    const lengthInfo = readVarint(stringRaw, yswsCursor);
    yswsCursor = lengthInfo.next;
    const yswsEnd = yswsCursor + lengthInfo.value;
    if (yswsEnd > stringRaw.length) fail(`node ${i} ysws exceeds string section`);
    const ysws = stringRaw.toString("utf8", yswsCursor, yswsEnd);
    if (ysws !== expected.ysws[i]) fail(`node ${i} ysws mismatch`);
    yswsCursor = yswsEnd;
  }
  if (yswsCursor !== stringRaw.length) fail("trailing data after ysws strings");

  // Verify edge colors via inference + sparse overrides.
  const overrideSection = ensureSection(SECTION_OVERRIDES);
  if (overrideSection.length % 6 !== 0) fail("override section size mismatch");
  const overrideCount = overrideSection.length / 6;
  const overrideMap = new Map<number, number>();
  for (let i = 0; i < overrideCount; i += 1) {
    const pos = overrideSection.offset + i * 6;
    overrideMap.set(view.getUint32(pos, true), view.getUint16(pos + 4, true));
  }
  let edgeIndex = 0;
  for (let owner = 0; owner < nodeCount; owner += 1) {
    const start = expected.edgeOffsets[owner];
    const end = expected.edgeOffsets[owner + 1];
    for (let e = start; e < end; e += 1) {
      const target = expected.edgeTargets[e];
      const ownerCommunity = expected.communityIds[owner];
      const targetCommunity = expected.communityIds[target];
      let inferred: number;
      if (ownerCommunity === targetCommunity) {
        inferred = expected.nodeColorIds[owner];
      } else if (
        expected.siblingColors[ownerCommunity] !== NO_SIBLING_COLOR &&
        expected.siblingColors[ownerCommunity] === expected.siblingColors[targetCommunity]
      ) {
        inferred = expected.siblingColors[ownerCommunity];
      } else {
        inferred = expected.defaultInterColorId;
      }
      const actual = overrideMap.get(edgeIndex) ?? inferred;
      if (actual !== expected.edgeColorIds[e]) fail(`edge ${e} color mismatch`);
      edgeIndex += 1;
    }
  }
  if (edgeIndex !== edgeCount) fail("edge owner iteration mismatch");
}

function writeFileAtomic(filePath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, data);
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures so the original error is preserved.
    }
    throw error;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function main(): void {
  const start = Date.now();
  const options = readCliOptions();
  console.log(`Input:  ${options.inputPath}`);
  console.log(`Output: ${options.outputPath}`);

  const jsonBytes = fs.statSync(options.inputPath).size;
  const text = fs.readFileSync(options.inputPath, "utf8");
  const graph = parseRenderJson(text);
  console.log(`Parsed render.json (${formatBytes(jsonBytes)}) in ${Date.now() - start}ms.`);

  const encoded = encodeRenderGraph(graph);
  if (options.verify) {
    verifyEncodedGraph(encoded.binary, encoded);
    console.log("Binary verification passed.");
  }

  writeFileAtomic(options.outputPath, encoded.binary);
  const binaryBytes = encoded.binary.length;
  console.log(
    `Wrote ${options.outputPath}: ${formatBytes(binaryBytes)} (raw binary), ` +
      `${(binaryBytes / graph.ids.length).toFixed(1)} B/node record.`
  );

  if (options.gzip) {
    const gzStart = Date.now();
    const gz = zlib.gzipSync(encoded.binary, { level: 9 });
    const gzPath = `${options.outputPath}.gz`;
    writeFileAtomic(gzPath, gz);
    console.log(
      `Wrote ${gzPath}: ${formatBytes(gz.length)} in ${Date.now() - gzStart}ms ` +
        `(binary + gzip).`
    );
  }

  console.log(`Done in ${Date.now() - start}ms.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
