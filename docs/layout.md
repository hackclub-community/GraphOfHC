# Community-Oriented Graph Layout Engine

The layout engine assigns final spatial coordinates to every project in the Hack Club YSWS graph. Rather than running one force simulation over all ~59k projects, it uses the Leiden community hierarchy to organize projects spatially, running independent simulations at each level of the hierarchy.

The output of the pipeline is `generated/render.json`, which the frontend loads (directly or converted to `render.bin` via `scripts/renderCompression.ts`).

---

## Overview

The engine is built around three separate responsibilities:

- **The hierarchy** controls spatial organization.
- **CSR graph data** controls connectivity.
- **ForceAtlas2** controls local positioning.

The pipeline is:

```text
Original CSR graph
       │
       ▼
Recursive Leiden hierarchy
       │
       ▼
Community supergraphs
       │
       ▼
Community geometry
       │
       ▼
Hierarchical ForceAtlas2
       │
       ▼
Coordinate composition
       │
       ▼
Normalize coordinate space
       │
       ▼
Coloring and render export
       │
       ▼
generated/render.json
```

Leiden determines which projects belong together. Supergraphs represent relationships between communities. ForceAtlas2 positions communities relative to one another and projects within each community. Coordinate composition and normalization produce the final global positions.

Running ForceAtlas2 over the entire project graph at once is intentionally avoided; the hierarchy is the primary performance mechanism.

---

## Inputs and Outputs

### Inputs

- `generated/graph.json` — weighted similarity graph (CSR)
- `generated/ysws_entries.json` — project metadata (`YswsEntry`)
- Layout configuration (seed, hierarchy settings, ForceAtlas2 parameters, geometry, colors)

### Output

`generated/render.json`, conforming to `RenderPayload`:

```ts
interface YswsEntry {
  id: string;
  ysws: string;
  code_url: string;
  description: string;
  demo_url: string;
  hours: number;
  name: string;
}

interface RenderNode extends YswsEntry {
  x: number;
  y: number;
  radius: number;
  communityId: number;
  color: string;
}

interface RenderEdge {
  source: string;
  target: string;
  weight: number;
  startxy: [number, number];
  endxy: [number, number];
  color: string;
}

interface RenderPayload {
  metadata: {
    length: number;
    breadth: number;
    generatedAt: string;
    nodeCount: number;
    edgeCount: number;
  };
  nodes: RenderNode[];
  edges: RenderEdge[];
}
```

Output guarantees:

- Every original project appears in `nodes` exactly once, with its original metadata preserved.
- `x`/`y` are final global coordinates; `radius` is the project's visual radius.
- `communityId` is the project's leaf community and `color` is its resolved node color.
- Every edge references existing node IDs.
- `startxy` equals the source node's final coordinates; `endxy` equals the target node's final coordinates.
- `metadata.length` and `metadata.breadth` match the final bounding box.
- `metadata.generatedAt` is an ISO 8601 timestamp.
- `metadata.nodeCount === nodes.length` and `metadata.edgeCount === edges.length`.

Community hierarchy information is used internally during layout and is not serialized beyond each node's leaf `communityId`; the renderer only needs flattened node/edge arrays and final coordinates.

---

## Data Representation

The engine keeps graph data in compact indexed structures:

- CSR remains the primary graph representation throughout; the graph is not converted into trees or object-based adjacency lists.
- Numerical data uses typed arrays (`Float64Array`, `Float32Array`, `Uint32Array`) where practical.
- Intermediate processing avoids allocating one JavaScript object per edge.
- The original graph is treated as immutable.
- Coordinates are stored as `Float64Array` internally to avoid precision loss during hierarchical transforms; final serialization converts them to regular numbers.

### Community hierarchy

The hierarchy is a flattened community tree rooted at community `0`. It stores:

- `parent`, `depth`, `children`, `childOffsets`
- `subtreeSize`
- `leafCommunityOfNode` — maps every original node index to its leaf community
- `leafCommunityIds`, `leafMembers`, `leafMemberOffsets`
- `leafSlotOfCommunity`

Every node belongs to exactly one leaf community; every non-root community has exactly one parent, and each community's children partition its members.

### Layout state

Simulation state is held in typed arrays (`x`, `y`, `vx`, `vy`, `fx`, `fy`, `mass`, `radius`). These arrays are temporary and only used during force simulation.

### Supergraphs

A supergraph treats communities at a given hierarchy level as nodes:

```ts
interface Supergraph {
  offsets: Uint32Array;
  neighbors: Uint32Array;
  weights: Float64Array;
  rawWeights: Float64Array;
  nodeCount: number;
}
```

A supergraph contains only inter-community edges; internal edges are excluded.

---

## Pipeline Stages

### 1. Recursive Leiden hierarchy

`hierarchy.ts` runs Leiden community detection on the CSR graph and recursively splits communities until a minimum community size or maximum depth is reached. The result is the flattened hierarchy described above. Community detection is seeded and deterministic.

### 2. Community supergraph construction

For each community, its immediate children become supernodes. Original graph edges between different children are aggregated into a weighted supergraph:

- Edges within the same child community are ignored.
- Pairs are canonicalized as `a = min(communityA, communityB)`, `b = max(communityA, communityB)`.
- For undirected graphs stored as symmetric CSR, each edge is counted only once.

Aggregated weights are normalized by community sizes:

\[
W_{ab} =
\frac{\sum_{u \in C_a,\ v \in C_b} w_{uv}}
{\sqrt{|C_a|\,|C_b|}}
\]

This prevents large communities from dominating solely because they have more edges. Raw accumulated weights are kept alongside normalized weights for tuning.

### 3. Community geometry

Each community receives an approximate circular spatial region sized from its project count:

\[
R_c = k\sqrt{|C_c|}
\]

Square-root scaling gives large communities more room without letting them consume the entire coordinate space. Child communities must fit inside their parent's region, and sibling regions are kept from overlapping. Geometry is computed in abstract world coordinates, independent of screen resolution.

Project node radii are based on project hours via `computeProjectRadius`, with a small positive floor used during layout so zero-hour projects still participate in collision handling.

### 4. ForceAtlas2

`forceatlas2.ts` is an independent force-directed layout module. It accepts a CSR graph, node masses, optional node radii, and configured parameters, and returns coordinate arrays. It has no dependency on Leiden or the community hierarchy.

Forces used by the simulation:

- **Repulsion** between nodes, using direct pairwise evaluation for small graphs and a Barnes-Hut quadtree approximation for larger ones. The quadtree is a temporary acceleration structure and does not replace CSR.
- **Attraction** along graph edges, scaled by edge weight.
- **Gravity** toward the center to prevent unbounded expansion.
- **Collision avoidance**, keeping nodes/supernodes separated according to their radii.

Integration uses damped velocity updates with configurable maximum iterations, repulsion/attraction strengths, gravity, damping, collision strength, convergence threshold, Barnes-Hut threshold/theta, and random seed. Initialization is seeded and deterministic, so repeated runs with the same graph and configuration produce the same layout.

### 5. Hierarchical layout

`hierarchical.ts` drives the layout top-down, from root to leaves.

**Root level.** Immediate children of the root become supernodes. The root supergraph is laid out with ForceAtlas2, using supernode mass based on community size (scaled by \(\sqrt{|C|}\)) and radii from geometry. This positions the major communities in global space.

**Internal levels.** Every non-leaf community lays out only its immediate children, using the induced supergraph of those children. Child layouts run in the parent's local coordinate system. Simulations stay small because each parent only simulates its own children.

**Leaf level.** Leaf communities contain actual projects. Each leaf extracts its induced CSR subgraph, initializes positions deterministically, runs ForceAtlas2 on the induced subgraph, and applies collision avoidance. Very small communities use simpler deterministic layouts (origin for one node, horizontal arrangement for two, compact initialization for small groups) rather than spending many iterations on a few nodes.

### 6. Coordinate composition

Each hierarchy level produces local coordinates. Composition converts them to global coordinates:

\[
\mathbf{p}_{global} = \mathbf{p}_{parent} + s\,\mathbf{p}_{local}
\]

where \(\mathbf{p}_{parent}\) is the parent community's global position, \(\mathbf{p}_{local}\) is the child's local position, and \(s\) scales the level so children fit within the parent's allocated region. Scaling applies consistently to coordinates and radii. Translating independently generated layouts without scaling or packing would cause communities to overlap.

After composition, every original project has exactly one final global coordinate and radius. Community supernodes are not included in the final `nodes` array.

### 7. Coordinate normalization

`normalize.ts` computes the project bounding box (`minX`, `maxX`, `minY`, `maxY`), translates the layout so minimum coordinates begin at zero, and applies an optional uniform scale to fit a preferred coordinate-space extent (default target extent: `10000`). X and Y are never scaled independently, preserving aspect ratio.

The same transform is applied to project coordinates and radii; exported `startxy`/`endxy` are generated from the normalized node coordinates. Final `length` and `breadth` are `maxX - minX` and `maxY - minY`.

### 8. Coloring

`coloring/` assigns deterministic colors to communities and edges:

- Top-level communities receive distinct colors from a golden-angle-spaced palette in OKLCH space.
- Descendant community colors derive from their parent's color using low-discrepancy sibling offsets, clamped around the family hue.
- Node colors come from the node's leaf community color (`resolveNodeColors`).
- Edge colors follow the configured rules (`createEdgeColorResolver`):
  - same-community edges use the community color when `edges.intraCommunity` is enabled, otherwise the inter-community color;
  - sibling-community edges share a derived sibling color when `edges.siblingCommunity` is enabled;
  - otherwise edges use `edges.interCommunity` (default `#6B7280`).

Color assignments are validated for hex validity and distinctness. The same rules are later used by the binary encoder to infer edge colors without storing them per edge.

### 9. Render export

`export.ts` builds a `RenderPayload` from the final normalized coordinates, hierarchy, and entries:

- One `RenderNode` per graph node, including metadata, coordinates, radius, leaf `communityId`, and resolved color.
- One `RenderEdge` per graph edge, with final `startxy`/`endxy` and resolved color.
- For undirected graphs with deduplication enabled, each undirected edge is emitted once using canonical node indices (`sourceIndex < targetIndex`).
- Edge weights are preserved.
- Output is validated (`validateRenderPayload`) and written atomically via a temporary file and rename to `generated/render.json`, so interrupted writes do not leave a partial file.

The default output path is resolved relative to the repository, not accidentally to the current working directory. Running the layout pipeline from `scripts/` writes `../generated/render.json`.

---

## Module Structure

The implementation lives under `scripts/layout/`:

| Module | Responsibility |
|---|---|
| `main.ts` | Pipeline entry point, CLI arguments, progress/logging |
| `initialization.ts` | Load graph JSON into CSR / typed CSR views |
| `hierarchy.ts` | Build the recursive Leiden community hierarchy |
| `leiden.ts`, `leidenRecursive.ts` | Community detection and recursive splitting |
| `supergraph.ts` | Aggregate inter-community edges into supergraphs |
| `induced-csr.ts` | Extract induced CSR subgraphs for communities |
| `geometry.ts` | Compute community sizes and allocated radii |
| `forceatlas2.ts` | Force simulation (repulsion, attraction, gravity, integration) |
| `collision.ts` | Node/supernode collision resolution |
| `hierarchical.ts` | Recursive root-to-leaf layout orchestration |
| `compose.ts` | Compose local child coordinates into global coordinates |
| `normalize.ts` | Final bounding-box normalization and scaling |
| `projectRadius.ts` | Compute per-project visual radius from hours |
| `coloring/` | Palette generation, community/node/edge colors, validation |
| `export.ts` | Build/validate `RenderPayload` and write `render.json` atomically |
| `types.ts` | Shared TypeScript interfaces |

---

## Configuration

Defaults live in `scripts/layout/config.ts` and can be overridden via CLI arguments or config:

- **Seed:** `2702`
- **Hierarchy:** resolution `0.7`, min community size `1000`, max depth `4`
- **ForceAtlas2:** iterations, repulsion, attraction, gravity, damping, collision strength, Barnes-Hut threshold/theta, seed
- **Geometry:** community radius scale, project radius, padding, minimum community radius
- **Color:** palette lightness/chroma/hue ranges, hierarchy variation, edge coloring rules
- **Export:** output path (`generated/render.json`), undirected edge deduplication, node radius scale (`1.3`)

Numerical values are tuned against actual graph output; geometry and force parameters are configurable per run rather than hardcoded across modules. The main pipeline accepts options such as `--graph`, `--entries`, `--output`, `--seed`, and `--target-extent`.

---

## Determinism and Invariants

Given the same input graph, metadata, and seed, the pipeline produces the same layout and output:

- **Graph:** original CSR is unchanged; every project appears once; every edge references existing nodes and preserves its weight; no unintended self-loops; undirected edges are not duplicated.
- **Hierarchy:** every project belongs to exactly one leaf community; every non-root community has one parent; children partition their parent's members; membership is preserved across levels.
- **Geometry:** all coordinates and radii are finite and radii are positive; child communities fit within their parent regions; distinct community regions no longer overlap beyond tolerance; all final coordinates are globally composed.
- **Serialization:** counts and bounding-box metadata match the arrays; edge endpoints match node coordinates; output validates against `RenderPayload`.

---

## Performance Characteristics

For the current graph (~59k projects and ~631k rendered edges):

| Operation | Complexity |
|---|---|
| Community membership lookup | O(1) per node |
| Supergraph aggregation | O(E) over processed original edges |
| Direct repulsion | O(C²) per iteration |
| Barnes-Hut repulsion | ~O(C log C) per iteration |
| Attraction | O(E) per iteration |
| Coordinate composition | O(N) |
| Final node/edge export | O(N) / O(E) |

Here `N` is project count, `E` is graph edge count, and `C` is the number of supernodes in a particular simulation. The top-level community graph is small enough for direct pairwise repulsion; Barnes-Hut is used when regional or leaf layouts are large enough to justify it. Independent sibling-community layouts are also candidates for future parallelization.

Running the pipeline logs per-stage progress, community splits, leaf layout progress, ForceAtlas2 iteration counts, collision sweeps, bounding box/scale, and output size.

---

## Relation to Frontend Compression

`generated/render.json` is the source of truth for the renderer but is large (~165 MB). The separate `scripts/renderCompression.ts` tool converts it to `render.bin` / `render.bin.gz` using the format documented in `docs/finalCompression.md`. The layout engine itself is independent of that compression step and does not need to know about the binary format.
