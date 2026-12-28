# Render Graph Binary Compression

The rendered graph (`generated/render.json`) is a large JSON document containing every node, edge, and metadata field. For the current graph of ~59k nodes and ~631k edges, that file is ~165 MB, which makes loading slow and expensive.

To reduce this, the project uses a custom binary format (`render.bin`) designed to store the same graph topology, positions, communities, and colors in under 6 MB. A gzipped variant (`render.bin.gz`) is also supported.

The layout engine in `scripts/layout/` is unaffected: it continues to generate `render.json`. Compression is a separate conversion step performed by `scripts/renderCompression.ts`.

---

## Data Being Stored

Only the fields needed to render the graph are included.

### Per node

- `name`
- record `id`
- `x` coordinate
- `y` coordinate
- `communityId`
- `color`
- `ysws` (UTF-8 text)
- `hours` (packed 10–12 bits, or 16 bits when larger)

Node `radius` is derived from `hours` using the same formula as the JSON path. `code_url`, `demo_url`, and `description` remain omitted.

### Per edge

- The target node (from which the target coordinates are derived)
- Its color, inferred wherever possible rather than stored directly

Edge source/target IDs, `startxy`, `endxy`, and weights are not stored. Edges are deduplicated so an undirected edge is stored only once.

---

## File Format Overview

All integers are little-endian. The file begins with a fixed header followed by offset/length-addressed sections:

1. Palette
2. Community table
3. Node columns
4. Edge section
5. Compressed string section
6. Sparse edge-color overrides

The reader validates the magic bytes, version, and every section boundary before reading data.

---

## Header

The header contains:

- Magic bytes: `CGRB`
- Format version: `u16` (currently `2`; v1 files remain readable for fallback)
- Header size: `u16`
- `nodeCount`: `u32`
- `edgeCount`: `u32`
- `communityCount`: `u32`
- `paletteCount`: `u16`
- `defaultNodeColorId`: `u16`
- `defaultEdgeColorId`: `u16`
- `defaultInterEdgeColorId`: `u16`
- `indexWidth`: `u8` (`2` for 16-bit node indices, `4` when there are more than 65,535 nodes)
- `stringCodec`: `u8` (`0` = raw, `1` = DEFLATE)
- `hoursBits` (v2, byte at offset 34): `u8` (`10`, `11`, `12`, or `16`)
- `stringRawSize`: `u32`
- Graph bounds: `minX`, `maxX`, `minY`, `maxY` (`f32`)
- Section directory: offset and length (`u32`) for each section

---

## Palette

Colors are stored once in a shared palette as RGB triplets (`u8[3]`). The palette contains:

- Node colors
- Edge colors
- Default node, edge, and inter-community colors

Node and edge records store palette indices instead of color strings. The frontend converts palette entries back to `#RRGGBB` CSS colors.

In the current graph there are ~336 distinct colors, so the palette is roughly 1 KB.

---

## Nodes

Node data is stored in columnar typed arrays, preserving the node order from `render.json`.

| Column | Type | Bytes per node |
|---|---|---:|
| `x` | `Float32Array` | 4 |
| `y` | `Float32Array` | 4 |
| `communityId` | `Uint16Array` (or `Uint32Array` fallback) | 2 |
| `colorId` | `Uint16Array` palette index | 2 |

That is 12 bytes per node for geometry and attributes.

After the 12-byte columns, v2 appends a packed `hours` bitstream of
`ceil(nodeCount * hoursBits / 8)` bytes. Values are packed LSB-first. The writer
chooses the smallest width among 10/11/12 bits that leaves room for an
all-ones missing sentinel, otherwise it uses 16 bits. The current graph
(integer hours `0..658`) uses 10 bits.

### Node Strings

Node names, IDs, and YSWS names are UTF-8 strings stored in one DEFLATE-compressed section. When decompressed, the section has this layout:

```text
u32 nameOffsets[nodeCount + 1]
u32 idOffsets[nodeCount + 1]
nameBytes...
idBytes...
[varint yswsByteLength + yswsBytes] * nodeCount
```

The header records both the compressed size and the uncompressed size. String compression is necessary because names alone are ~3.1 MB and IDs are ~1.0 MB in raw form, which would exceed the size budget without compression. YSWS names are heavily repeated, and length-prefixing them in this deflated section compresses much better than storing a separate 32-bit offset table.

The worker keeps the decompressed string buffers and offset tables in memory and decodes individual names/IDs lazily when a node is hovered, instead of creating all 59k JavaScript strings up front.

---

## Edges

Edges are stored only once and are attached to a single owning node.

### Ownership and Deduplication

For an undirected edge between node `A` and node `B`:

- The edge is owned by the endpoint with the smaller node index.
- The edge stores only the other endpoint's node index.
- The owner's identity is implicit from the node's slice of the edge array.
- Because edges are canonicalized, the stored target index is always greater than the owner index.

This means an edge connecting `N1` and `N2` is represented once, not twice.

### Edge Section Layout

```text
u32 edgeOffsets[nodeCount + 1]
targetIndex[edgeCount]   // u16 normally, u32 when indexWidth == 4
```

The slice `edgeOffsets[i] .. edgeOffsets[i+1]` contains the edges owned by node `i`.

### Coordinates

Edges do not store `startxy` or `endxy`, and they do not store target coordinates directly. Instead:

- Source coordinates come from the owning node's `x/y`.
- Target coordinates come from the target node's `x/y`.

Storing a target node index costs 2 bytes instead of 8 bytes for `toX`/`toY`, is exact, and still recovers both endpoints' positions.

The frontend rebuilds full undirected adjacency (both directions) while packing the graph, matching the behavior of the existing loader.

### Edge Weights

Weights are omitted. The frontend ranks edges for level-of-detail rendering using endpoint importance and input order instead of edge weight.

---

## Edge Color Inference

Per-edge color values are omitted for the vast majority of edges. A small community table is stored instead:

```text
u16 siblingColorId[communityCount]   // 0xFFFF means no sibling color
```

For an edge between community `A` and community `B`, its color is inferred as follows:

1. If `A === B`: use the owning node's color.
2. Otherwise, if both communities have a non-null sibling color and those colors match: use that sibling color.
3. Otherwise: use the global inter-community edge color (currently `#6B7280`).

In the current graph this reproduces all 631,171 edge colors exactly:

- Same-community edges: ~72.5%
- Inter-community edges using the default color: ~17.0%
- Sibling-community edges using the derived sibling color: ~10.8%
- Exceptions requiring explicit storage: 0

### Sparse Overrides

For robustness, the format includes an override section for edges whose actual color cannot be inferred by the rule above. Each override stores:

- `edgeIndexDelta`: varint
- `paletteId`: varint

The section is empty for the current graph.

---

## Size Breakdown

For the current graph (59,282 nodes, 631,171 edges):

| Section | Approximate size |
|---|---:|
| Node columns (`x`, `y`, `communityId`, `colorId`) | ~0.71 MB |
| Packed 10-bit hours | ~0.07 MB |
| Edge offsets and 16-bit target indices | ~1.50 MB |
| Compressed node names, IDs, and YSWS text | ~1.95 MB |
| Palette, community table, header, overrides | ~2 KB |
| **Total `.bin`** | **~3.99 MiB (4,184,020 B)** |
| **Gzipped `.bin.gz`** | **~3.69 MiB (3,873,858 B)** |

This is roughly 70 bytes per node including edge storage, well below the 6 MB target.

---

## Creating the Binary File

The converter runs from the `scripts/` directory:

```bash
cd scripts
npx ts-node renderCompression.ts
```

By default this reads `../generated/render.json` and writes `../generated/render.bin`.

Available options:

- `--input=<path>` — input JSON path (defaults to `../generated/render.json`)
- `--output=<path>` — output binary path (defaults to `../generated/render.bin`)
- `--gzip` — also write a gzipped binary at `<output>.gz`
- `--verify` — decode the generated binary and verify it against the source data

Examples:

```bash
npx ts-node renderCompression.ts --gzip
npx ts-node renderCompression.ts --gzip --output=../frontend/static/render-graph.bin.gz
```

Convenience package scripts:

```json
"compress-render": "ts-node renderCompression.ts",
"compress-render:gz": "ts-node renderCompression.ts --gzip"
```

The conversion:

- Reads `render.json` with a low-allocation parser instead of materializing hundreds of thousands of edge objects.
- Validates duplicate node IDs, unknown edge references, self-loops, palette/index limits, and deterministic ordering.
- Canonicalizes and deduplicates undirected edges.
- Derives the community sibling-color table and validates that every edge color can be inferred, writing sparse overrides only when needed.
- Writes the output atomically using a temporary file and rename.

---

## Frontend Loading

The frontend loader supports uncompressed binary, gzipped binary, and legacy JSON files. Format detection is based on file content rather than file extension.

### Gzip Handling

The loader streams the response and sniffs the gzip magic bytes (`0x1f 0x8b`). If present, the stream is passed through `DecompressionStream('gzip')`. If the server already applied `Content-Encoding: gzip`, `fetch` decompresses it and the loader receives plain data directly.

### Format Detection

After download/decompression:

- Bytes starting with `CGRB` are parsed with the binary decoder.
- Data starting with JSON (`{`, ignoring whitespace) is parsed with the existing JSON parser, preserving compatibility with `render.json`, `.json.gz`, and alternate JSON assets.

### Packing Differences for Binary Inputs

Because the binary format omits edge weight and descriptive metadata:

- **Node radius** is derived from `hours` with the same formula as the JSON path, restoring node sizes, hover rings, and importance ordering. Legacy v1 binaries fall back to degree-based radius.
- **Edge ranking** for LOD uses endpoint importance and input order instead of edge weight.
- **Adjacency** is reconstructed in both directions from the single stored edge record.
- **Node metadata** returned on hover includes `id`, `name`, `ysws`, `hours`, `color`, and the resolved YSWS color. `code_url`, `demo_url`, and `description` remain placeholders.
- **Color By YSWS** works on v2 binaries by resolving each decoded YSWS string through the frontend `COLORS` palette.

---

## Behavior and Trade-offs

Because the binary format stores only the fields listed above:

- Hover details include name, record ID, YSWS, hours, and color. Descriptions, code URL, and demo URL are still omitted and use placeholders.
- Node radius is restored from hours; edge weights remain omitted, so low-zoom level-of-detail edge selection uses endpoint importance/order instead of weight ordering.
- YSWS-based coloring is supported again through the decoded YSWS strings.
- Layout coordinates, communities, node/edge colors, and community-based edge color inference are preserved exactly.
