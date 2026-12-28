# Graph Rendering

This document describes the graph renderer as implemented in `frontend/src/lib/graph/` and
`frontend/src/routes/+page.svelte`. It covers loading, packing, colors, the WebGL2 passes,
adaptive detail, and interaction.

The renderer loads a graph in a worker, uses WebGL2 instancing to draw nodes and edges, and keeps
state and adapts detail on the main thread. It supports both the original JSON graph files and
the compact `CGRB` binary format produced by `scripts/renderCompression.ts`.

## Files

| File | Role |
| --- | --- |
| `types.ts` | Source metadata, packed graph, camera, stats, and worker message types; default colors |
| `parser.ts` | Streaming JSON scanner and palette interning for source files |
| `binary.ts` | `CGRB` v1/v2 decoder |
| `loader.worker.ts` | Fetch, decompression, parse, sorting, adjacency, spatial grid, packing |
| `loader.ts` | Worker lifecycle, progress, generation, and lazy metadata lookup |
| `colors.ts` | CSS color validation and RGBA palette resolution |
| `renderer.ts` | WebGL2 programs, buffers, shaders, adaptive quality, edge budgets, hover batches |
| `picking.ts` | Spatial-grid node picking |
| `+page.svelte` | Camera, input, file switching, option state, overlay coordination |
| `NodeOverlay.svelte` | DOM card for the hovered node |

## Source formats

The page loads one of two URLs:

- Main file: `/render-graph.bin.gz`
- Alternate file: `/render-graph-alternate.json`

The worker does not care which format is behind a URL. It sniffs the downloaded bytes:

1. Gzip data (`1f 8b`) is decompressed with `DecompressionStream('gzip')`. Servers that already
   set `Content-Encoding: gzip` have the body decompressed by `fetch`, so the sniff only sees
   remaining gzip.
2. Bytes starting with `CGRB` go to the binary decoder.
3. Anything else is decoded as UTF-8 text and scanned as JSON.

### JSON source

The JSON source is scanned directly rather than materialized with `JSON.parse`. The scanner
reads top-level `nodes` and `edges` arrays. Known node fields are collected into a `SourceNode`;
unknown fields are skipped. Edges only retain `source`, `target`, `weight`, and `color`; fields
such as `startxy` and `endxy` are skipped without allocating objects.

Nodes require a string `id` and finite numeric `x` and `y`; invalid nodes are ignored. Duplicate
ids keep the first node. Edges are resolved by id after all nodes are read, so an `edges` array
that appears before `nodes` is buffered as lightweight records until nodes are available. Edges
with an unknown endpoint or a self-loop are dropped. Edge weight is clamped to `0.0001..1`, with
`0.1` as the fallback for a missing or non-finite value.

### Binary source (`CGRB` version 2)

The binary layout is defined by `scripts/renderCompression.ts` and decoded by `binary.ts`. The
current writer emits a 112-byte little-endian header with six sections; v1 files are still
accepted for fallback:

| Section | Contents |
| --- | --- |
| Palette | Three RGB bytes per entry |
| Community | Optional sibling color id per community |
| Nodes | `x` and `y` as Float32, community/color ids as Uint16, then packed 10–16-bit hours in v2 |
| Edges | CSR offsets per node, then 16- or 32-bit target indices |
| Strings | Node names and ids, plus length-prefixed YSWS text in v2, either raw or deflated |
| Overrides | Optional edge-index to color-id overrides |

Edges are stored once, owned by the lower-index endpoint. An edge receives its color from:

1. the owner node's color when both endpoints are in the same community;
2. the community's sibling color when source and target communities share a sibling color;
3. the default inter-community edge color otherwise;
4. an override entry for that edge, if present.

The binary format has limitations that the frontend accounts for:

- It has no edge weights, so every edge gets weight `0.5`.
- It still omits descriptions, code URLs, and demo URLs; those metadata fields are filled with
  `"placeholder"`. Names, IDs, YSWS, hours, and colors are decoded.
- Node radius is derived from `hours` with the JSON formula
  `max(0.2, round(((hours ^ 0.6) / 4.84) * 1.3, 2))`. Legacy v1 binaries fall back to degree-based
  radius and placeholders for YSWS/hours.
- In v2, `nodeYswsColorId` is resolved from the decoded YSWS name through `COLORS`, matching the
  JSON parser; unknown YSWS names use the light-gray default. v1 binaries copy the regular node
  color ids.
- Deflated strings require `DecompressionStream('deflate')`. Gzip files require
  `DecompressionStream('gzip')`.
- The format stores palette colors as `#rrggbb`; file colors are therefore opaque on this path.

## Loading in the worker

`startGraphLoad(url, generation, onProgress)` creates one module worker per request. The worker
receives `{ type: 'load', url }` and runs the following stages.

### 1. Download

`fetch` is issued inside the worker. For responses with a readable body, chunks are read with a
stream reader. The byte reader detects gzip after the first non-empty chunk. Download progress is
reported in increments of at least 1% and capped at 95% until parsing begins. If a gzip response
has no `Content-Length`, progress is estimated from decompressed bytes. Progress is posted to the
main thread as stage text and an optional fraction.

### 2. Parse and intern colors

Both format decoders return the same intermediate shape:

- `rawNodes` and `rawDegree`;
- node color ids for the file palette and for the YSWS palette;
- edge source, target, weight, and color id arrays;
- a palette of unique trimmed color strings.

Palette ids `0` and `1` always exist for the defaults `#d3d3d3` (node) and `#808080` (edge).
Source colors are interned as raw strings; validity is checked later on the main thread. For JSON
and v2 binary sources, the YSWS color id is interned from `COLORS[node.ysws]`, or from the
light-gray default when the YSWS name is unknown. For legacy v1 binary sources, YSWS ids copy the
file ids as noted above.

### 3. Rank and pack

The worker converts parsed data into renderer-ready columns.

**Nodes** are scored by:

```
importance = max(0.2, radius) + log1p(degree) * 0.25
```

They are sorted ascending by importance, with original order breaking ties. The packed node
arrays are therefore ordered from least to most important, and a detail reduction can draw a
suffix. `radius` is at least `0.2`; a missing or non-finite radius becomes `1`. Node positions
and radii are interleaved as `[x, y, radius]` in a `Float32Array`, and edge endpoints are remapped
to the new node indices.

**Edges** are scored by:

```
weight * 0.72 + ((sourceIndex + targetIndex) / (2 * (nodeCount - 1))) * 0.28
```

They are sorted ascending, with original index breaking ties. Edge endpoints and colors are
written in this order, and endpoint coordinates are expanded into an interleaved
`[x1, y1, x2, y2]` array. The strongest edges are at the end, so drawing a suffix paints weaker
edges first and stronger edges on top.

**Adjacency** is stored as CSR: `adjStart` has one offset per node and `adjNeighbors` contains two
neighbor indices per edge. Lists are filled while walking the sorted edges in reverse, which makes
each node's neighbors strongest-first without sorting each list.

**The spatial grid** is a uniform grid over node centers. Its cell size is
`max(16, max(spanX, spanY) / 256)`, giving at least roughly 256 cells across the larger dimension.
`grid.start` is a CSR-style offset array and `grid.items` holds node indices. Bounds are the
minimum and maximum node-center coordinates; node radii are not included.

**Transfer.** The worker posts the packed graph and transfers the numeric buffers without
copying. `nodeMetas` (the sorted source node objects), the grid dimensions, bounds, and palette
strings stay with the graph. Metadata is not transferred; it is requested lazily per node.

### Worker metadata

After a graph is loaded, the same worker answers `{ type: 'meta', requestId, index }` requests.
It returns name, YSWS, URLs, description, hours, file color, and `yswsColor`. The main-thread
loader keeps a 256-entry metadata cache and rejects pending requests when the worker is closed.
The worker lives until the next file load replaces it or the page unmounts.

## Main-thread loading and request races

`+page.svelte` owns the active graph loader.

- `loadGraphData()` increments a generation counter, clears hover and hover lock, cancels any
  in-flight load, destroys the previous `LoadedGraph` (which terminates its worker), and starts a
  new load.
- Progress callbacks are only applied when their generation is still current.
- If a resolved load belongs to an older generation, it is destroyed immediately.
- Cancelling a load rejects its promise with an `AbortError`; the page ignores that rejection.
- On success, the page resolves the palette with `resolvePalette`, hands the graph and palette to
  the renderer, reapplies settings, fits the camera, and clears the loading overlay.
- A non-abort error clears loading and shows an error overlay with a retry button. The graph and
  renderer remain alive.

There is no cross-file graph cache. Reloading a file fetches and parses it again.

## Color resolution

`resolvePalette(colors)` turns each unique palette string into RGBA bytes once.

- Validity is checked with `CSS.supports('color', value)` when available, otherwise the presence
  of a scratch canvas is used.
- For each valid color, the string is assigned to a 1x1 scratch 2D canvas's `fillStyle`, filled,
  and read back with `getImageData`. This lets the browser parse hex, named, `rgb()`, `hsl()`,
  alpha, and other supported CSS colors.
- Invalid entries are marked `valid[id] = 0`. The renderer replaces an invalid instance color
  with the appropriate default id, and ultimately with transparent black only if the default
  itself is invalid.

The default palette ids are the first two interned entries, `0` for nodes and `1` for edges, and
both are always valid CSS colors.

`GraphRenderer.setGraph` expands palette ids into per-instance `Uint8Array` RGBA colors:

- `nodeColorNormal` from `nodeColorId`;
- `nodeColorYsws` from `nodeYswsColorId`;
- `edgeColorNormal` from `edgeColorId`;
- `edgeColorYsws` filled uniformly with the default edge color, regardless of file edge colors.

Only the active pair is uploaded to the GPU: normal node and edge buffers, or YSWS node and edge
buffers. `setSettings` reuploads those two color buffers when `useYswsColor` changes. Toggling the
mode does not reload the graph or rebuild geometry. Edge Weight is a shader uniform, and Node Size
is a shader uniform, so neither rebuilds buffers.

Effective results:

| State | Node | Edge |
| --- | --- | --- |
| Color By YSWS off, JSON / binary v2 | node `color`, otherwise light gray | edge `color`, otherwise gray |
| Color By YSWS on, JSON / binary v2 | `COLORS[ysws]`, otherwise light gray | gray |
| Color By YSWS on, legacy binary v1 | decoded node color (no YSWS data) | gray |

The overlay receives `displayColor` from the page, computed from the hovered node's metadata with
`normalizeCssColor` and the same YSWS choice. The page updates `displayColor` in its settings
effect when Color By YSWS changes while the overlay is open. File alpha is preserved in the
palette. The Edge Weight slider multiplies edge alpha in the edge fragment shader; edge `weight`
does not affect alpha.

One detail differs between canvas and overlay: the worker's metadata `yswsColor` falls back to
the node's file color when the YSWS name is unknown, while the GPU's YSWS color id falls back to
the light-gray default. For an unknown YSWS with a custom file color, the canvas and the overlay
badge can therefore show different colors. Legacy v1 binary graphs still use the node's file
color because they carry no YSWS metadata.

## Camera and sizing

The camera is a plain object in the page, not in the renderer:

```ts
interface Camera {
  width: number;   // CSS pixels
  height: number;  // CSS pixels
  scale: number;   // CSS pixels per world unit
  offsetX: number; // world-space translation
  offsetY: number;
  fitScale: number;
}
```

World-to-screen mapping, used by shaders and picking, is:

```
screenX = (worldX + offsetX) * scale
screenY = (worldY + offsetY) * scale
```

The origin is the top-left of the canvas and `y` points down. The camera is stored with an offset
rather than a center. Wheel zoom at a pointer position converts the pointer to world coordinates
with the old scale, picks a new scale, and sets the offset so that the same world point stays
under the pointer. Panning adds `pointerDelta / scale` to the offsets.

`fitToScreen()` uses node-center bounds and 94% of the viewport on each axis:

```
fitScale = min(width * 0.94 / spanX, height * 0.94 / spanY)
offsetX = width / (2 * fitScale) - (minX + maxX) / 2
offsetY = height / (2 * fitScale) - (minY + maxY) / 2
```

Node radius is not part of the fit. The camera is fit after initialization, after a successful
file load, and when a resize happens before the first fit. Otherwise resizing keeps the camera
offset and scale and only changes the viewport. Minimum scale is `fitScale`; maximum scale is
`max(12, fitScale * 24)`.

`resize()` reads `window.innerWidth` and `window.innerHeight`, caps device pixel ratio at 2, and
sets the canvas backing store to `floor(cssSize * dpr)` while keeping CSS size in CSS pixels.
The camera and shader resolutions stay in CSS pixels. The WebGL viewport covers the backing
store. A window resize listener handles both viewport size and DPR changes; there is no
`ResizeObserver`, and the renderer does not change DPR adaptively. If WebGL2 context creation
fails, initialization shows the error overlay instead of a fallback renderer.

## WebGL2 renderer

`GraphRenderer` in `renderer.ts` creates a WebGL2 context with `alpha: false`, `antialias: false`,
no depth or stencil, `powerPreference: 'high-performance'`, and no preserved drawing buffer.
Depth test and culling are disabled; standard alpha blending is enabled with
`blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`. The clear color is white in light mode and black in
dark mode. The canvas CSS background matches the theme and sits behind the opaque drawing buffer.

Both primitives use one shared six-vertex quad (`[-1,-1]` to `[1,1]`) and instanced attributes.
Each instance is expanded in the vertex shader, so the CPU never builds per-node or per-edge
triangles.

### Nodes

Instance attributes are position and radius (`vec3`) and RGBA color (normalized `UNSIGNED_BYTE`).
The vertex shader projects the node center and computes:

```
pixelRadius = max(0.35, max(radius, 0.2) * scale * nodeSize)
extent = pixelRadius + 1
```

The quad corner offsets the screen position by `corner * extent`, giving the fragment shader one
extra pixel for antialiasing. The fragment shader computes radial distance from the local quad
center:

```
coverage = clamp(pixelRadius + 0.5 - distanceToCenter, 0, 1)
```

Zero coverage is discarded; otherwise output alpha is `color.a * coverage`. The minimum pixel
radius of `0.35` keeps very small nodes visible when zoomed out. Nodes have no outlines, labels,
or per-node GPU state. All selected nodes are drawn in a single instanced call.

### Edges

Instance attributes are segment endpoints (`vec4`) and RGBA color. The vertex shader projects both
endpoints to screen space, derives a direction and normal, and expands the segment into a quad of
`halfWidth = max(0.5, edgeWidth / 2)` plus a one-pixel antialiasing fringe. The fragment shader
computes coverage across the segment from `abs(v_side)` and outputs:

```
alpha = color.a * coverage * u_opacity
```

Normal edges use an edge width of 1 CSS pixel and `u_opacity = edgeWeight`. Width does not scale
with zoom, weight, or DPR directly; DPR is handled by the backing store. There is no viewport
culling or short-edge collapse. Off-screen work is clipped by the GPU after vertex processing.

### Draw order

A render call performs these passes in order:

1. Clear the canvas.
2. Draw the selected edge suffix in one instanced call, weakest to strongest.
3. If a node is hovered, draw its incident hover edges in one dynamic overlay call using the edge
   shader at width 1.5 and opacity 1.
4. Draw the selected node suffix in one instanced call.
5. If a node is hovered, draw hover rings in one dynamic overlay call using the edge shader at
   width 1.8 and opacity 1.

Normal edge and node buffers are static on the GPU for the life of a graph. Only the active color
pair is uploaded again when Color By YSWS changes. Hover overlay buffers are rebuilt and uploaded
when a frame has a hovered node.

The renderer returns `RenderStats` after each draw: total node and edge counts, `nodesDrawn`,
`edgesDrawn`, `nodeBudgetStart`, and the current `quality`. The page reads `nodeBudgetStart` for
picking.

## Detail selection and adaptive quality

Detail is controlled entirely by draw ranges at the end of the pre-sorted arrays. No nodes or
edges are scanned or filtered on the CPU during a frame.

### Edge budget

With LOD enabled, the edge budget is:

```
zoom = max(0.05, scale / fitScale)
desiredEdges = round(15000 * zoom ^ 2.4)
edgeCount = round(min(totalEdges, desiredEdges) * quality)
```

The constants are `EDGE_BASE_BUDGET = 15000` and `EDGE_ZOOM_EXPONENT = 2.4`. At fit zoom the
renderer starts at 15,000 edges (times quality); the cap is the total edge count. The draw uses
the strongest `edgeCount` edges, because the edge array is sorted weakest-first and the renderer
offsets its instance attributes to `totalEdges - edgeCount`.

### Node budget

Nodes are only reduced on low-quality frames. When `quality < 0.3`:

```
fraction = min(1, 0.55 + quality)
nodeCount = min(totalNodes, max(15000, round(totalNodes * fraction)))
```

The strongest `nodeCount` nodes are drawn, again as a suffix of the ascending-importance array.
Above quality `0.3` every node is drawn. At the minimum quality (`0.12`), about 67% of nodes are
drawn, and never fewer than 15,000. Disabling LOD sets both counts to their totals and resets
quality to 1.

### Adaptive quality

The renderer tracks the interval between render calls, not GPU time. It uses an exponential
moving average with weights 0.85 old / 0.15 new and ignores intervals of zero or more than
120 ms, so idle time between on-demand frames does not look like slow rendering.

- If the average exceeds 20.5 ms, `slowFrames` increments. After three slow frames, quality is
  multiplied by 0.72, clamped at `MIN_QUALITY = 0.12`, and the counter resets.
- If the average is below 17.8 ms, `fastFrames` increments. After 45 fast frames while quality is
  below 1, quality increases by 0.08, capped at 1.
- Between those thresholds, both counters reset.
- A new graph resets quality, the average, counters, and timing. `disableLod` forces quality to
  1.

Because rendering is on demand, quality only adapts across frames that are actually drawn.
There are no explicit zoom tiers or timer-based cooldowns; the EMA and frame counters smooth the
changes.

## Picking

`pickNode` uses the worker-built uniform grid and does not scan all nodes. It converts the pointer
to world coordinates, searches a world-space square around it, clips the range to the grid, and
inspects only cells in that range. Candidates below `nodeBudgetStart` are skipped because they
are not currently drawn.

For each candidate:

```
screenX = (x + offsetX) * scale
screenY = (y + offsetY) * scale
radiusPx = max(0.35, max(0.2, radius) * scale * nodeSize)
tolerance = max(radiusPx + 2, 7)
score = screenDistance - min(radiusPx, 12)
```

Candidates farther than `tolerance` are rejected. The lowest score wins, which biases toward the
visible surface of larger circles while preferring nearby centers. The search square is sized by
`max(12, nodeSize * 16) + 8 / scale`; the grid cell size and the node minimum keep candidate
counts independent of total graph size.

The same radius formula as the node vertex shader is used for tolerance. `nodeBudgetStart` comes
from the most recent `render()` stats.

## Hover and the overlay

The page keeps `hoveredIndex` as render state and `HoveredNode` as overlay state.

1. Pointer movement that is not a drag calls `updateHoverAt`, which picks an index. If it differs
   from `hoveredIndex`, `setHoverIndex` runs. Picking is not done during a pan.
2. For a valid index, the page reads at most 64 neighbors from the CSR adjacency starting at
   `adjStart[index]`. They are already strongest-first, so this takes the strongest connections.
3. The renderer receives the index and neighbors immediately, and a frame is scheduled. This
   draws hover edges and rings before the metadata request finishes.
4. Metadata is fetched from the worker. A hover token and the active graph identity are checked
   after the asynchronous request, so stale responses cannot update the overlay.
5. The overlay opens with the metadata and `displayColor`. A hover index change for a node already
   in the 256-entry cache resolves without a worker round trip.

Hover rendering uses the normal projection scale and node-size formula to compute the hovered
node's pixel radius. It does not scale the node itself. Instead it builds:

- one edge from the hovered center to each of the up-to-64 neighbors, in the theme's highlight
  color (dark mode: warm `255, 214, 140`; light mode: black);
- a 24-segment ring at `(hoverPixelRadius + 4.5) / scale` around the hovered node;
- a 24-segment ring at `(neighborPixelRadius + 2.5) / scale` around each neighbor.

Rings and hover edges are world-space segments that pass through the same edge shader, so they
get screen-space width and antialiasing. The normal node pass still draws the hovered node at its
ordinary size. Hover edges are capped at 64 and the dynamic overlay is rebuilt only on frames
that draw a hovered node.

Pointer behavior:

- Dragging starts on primary mouse button or touch/pen, captures the pointer, and pans the
  camera. Releasing without moving more than 3 CSS pixels performs a click pick.
- Clicking a node sets it hovered and toggles `lock`. While locked, pointer movement does not
  change hover, though panning and zooming still work. Clicking again unlocks after updating the
  hovered node.
- Pointer leave clears hover only when not panning and not locked.
- Releasing after a drag updates hover under the pointer unless locked.
- Wheel zoom prevents default scrolling and uses `deltaY` with intensity `0.0018`.

`NodeOverlay.svelte` is a fixed DOM card, independent of canvas drawing. It shows the node name,
YSWS badge, hours, sanitized description via DOMPurify, and code/demo links. Its badge colors use
the passed `displayColor` through `color-mix`. Loading, errors, the settings panel, and the
"Use Scrollwheel..." hint are also normal Svelte DOM. The loading overlay includes the worker's
current progress stage.

## Frame scheduling and options

Frames are scheduled on demand. `scheduleDraw()` does nothing if no renderer or graph exists or
if a frame is already pending; otherwise it requests one animation frame. The callback clears the
pending handle and calls `renderer.render(camera)` once. Several camera or option changes in one
frame are coalesced. There is no continuous render loop.

An effect tracks all rendering options and calls `renderer.setSettings`:

| Option | Effect in renderer |
| --- | --- |
| `lightMode` | Clear color and hover highlight colors; page also changes canvas CSS background and UI classes |
| `useYswsColor` | Reupload the YSWS node and edge color buffers |
| `nodeSize` | Uniform in the node shader; also changes picking and hover ring radii |
| `edgeWeight` | Uniform alpha multiplier in the edge shader |
| `disableLod` | All edges and nodes; quality reset to 1; adaptive update skipped |

The effect also recomputes the open overlay's `displayColor` when Color By YSWS changes and then
schedules a draw. File selection is not a reactive effect: the alternate checkbox handler calls
`loadGraphData()` directly. Resize, wheel, pan, hover changes, and hover metadata completion each
schedule their own draw.

## Cleanup and current limits

On unmount, the page increments the generation and hover tokens, cancels and destroys the active
loader, removes all canvas and window listeners, cancels the pending frame, and calls
`renderer.destroy()`. `destroy()` deletes both programs, all buffers, and all vertex arrays.
There is no explicit `WEBGL_lose_context` call or context-loss recovery.

Current implementation limits, as opposed to the behavior above:

- Only WebGL2 is supported; there is no Canvas 2D fallback.
- There is no GPU timer query, viewport culling, short-edge culling, or DPR adaptation. Adaptive
  quality responds to the interval between scheduled render frames.
- Graph data is not cached between file switches. Node metadata is cached only for the 256 most
  recently resolved nodes, and only while that graph's worker is alive.
- A binary graph has no edge weights or descriptive metadata, so LOD edge ordering and
  descriptions/links are reduced or placeholder-based on that path. Radii, YSWS labels, hours, and
  YSWS coloring are restored by the v2 format.
- The alternate checkbox currently points at `/render-graph-alternate.json`, which must exist as
  a static asset for the alternate view to load.
