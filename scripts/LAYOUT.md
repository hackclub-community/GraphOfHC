# Community-Oriented Graph Layout Engine

## Objective

Implement a hierarchical, community-oriented graph layout engine for the Hack Club YSWS project graph.

The engine must arrange projects spatially according to their Leiden community hierarchy rather than treating all ~59k projects as independent nodes in one global force simulation.

The final output must be written to:

```text
../generated/render.json
```

The final JSON must conform exactly to the `RenderPayload` interface defined below.

## 1. Existing Architecture and Constraints

### Already implemented

The following components exist and should be reused:

- CSR graph representation.
- Leiden community detection.
- Recursive Leiden clustering.
- Original project metadata.
- Weighted similarity graph.

Do not reimplement these components unless an integration issue requires a small modification.

### Important constraints

1. CSR remains the primary graph representation throughout processing.
2. Do not convert the graph into trees or object-based adjacency structures for convenience.
3. Use typed arrays for numerical data wherever practical.
4. Avoid allocating one JavaScript object per edge during intermediate processing.
5. All layout stages must be deterministic when supplied with the same seed and parameters.
6. The original graph must remain immutable.
7. The final renderer should not need to understand the community hierarchy. It receives flattened node and edge arrays with final coordinates.

The community hierarchy may be represented using arrays, integer indices, and parent references.

---

# 2. Final Output Schema

The final output must follow these interfaces:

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

interface Edge {
  id: string;
  weight: number;
}

type Graph = Record<string, Edge[]>;

interface RenderNode extends YswsEntry {
  x: number;
  y: number;
  radius: number;
}

interface RenderEdge {
  source: string;
  target: string;
  weight: number;
  startxy: [number, number];
  endxy: [number, number];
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

### Output requirements

- Every original project must appear exactly once in `nodes`.
- Every node must retain its original `YswsEntry` metadata.
- `x` and `y` represent final global coordinates.
- `radius` represents the visual radius of an individual project node.
- Every edge must reference existing node IDs.
- `startxy` must equal the final coordinates of `source`.
- `endxy` must equal the final coordinates of `target`.
- `metadata.length` and `metadata.breadth` represent the dimensions of the final coordinate space.
- `metadata.generatedAt` must be an ISO 8601 timestamp.
- `metadata.nodeCount` must equal `nodes.length`.
- `metadata.edgeCount` must equal `edges.length`.

Use a consistent coordinate convention throughout the layout engine.

**Important:** Community information is used internally for layout, but does not need to be added to `RenderPayload`, since the specified output schema does not contain community IDs.

---

# 3. Overall Architecture

The layout engine should have the following stages:

```text
Original CSR Graph
       |
       v
Recursive Leiden Hierarchy
       |
       v
Build Community Supergraphs
       |
       v
Calculate Community Geometry
       |
       v
Hierarchical ForceAtlas2
       |
       v
Compose Local Coordinates
       |
       v
Flatten Project Coordinates
       |
       v
Generate Render Edges
       |
       v
Normalize Coordinate Space
       |
       v
Write ../generated/render.json
```

The central idea is:

- Leiden determines community membership.
- Supergraphs represent relationships between communities.
- ForceAtlas2 determines the positions of communities relative to one another.
- Local layouts determine the positions of projects within communities.
- Hierarchical coordinate composition produces the final global coordinates.

Do not run ForceAtlas2 over all original projects as one global simulation.

---

# 4. Internal Data Structures

Use compact indexed structures.

The following are proposed interfaces. Adapt them to existing implementations where equivalent structures already exist.

## 4.1 Community hierarchy

Each community should have:

```ts
interface Community {
  id: number;
  parentId: number | -1;

  depth: number;

  members: Uint32Array;

  children: Uint32Array;

  size: number;
}
```

`members` contains original graph node indices, not project IDs.

A community is a leaf when it has no children.

Avoid storing redundant copies of large member arrays at every hierarchy level if the recursive Leiden implementation already exposes parent-child membership.

A more memory-efficient implementation can store:

- One flattened membership array.
- Community member offsets.
- Community member counts.
- Parent community indices.
- Child community offsets and indices.

The hierarchy must retain a way to map every original node to its leaf community and all its ancestors.

## 4.2 Layout state

Use typed arrays:

```ts
interface LayoutState {
  x: Float64Array;
  y: Float64Array;

  vx: Float64Array;
  vy: Float64Array;

  fx: Float64Array;
  fy: Float64Array;

  mass: Float64Array;
  radius: Float64Array;
}
```

These arrays are temporary simulation state.

Coordinates should use `Float64Array` internally to avoid unnecessary precision loss during hierarchical transformations. They can be converted to regular numbers during final serialization.

## 4.3 Supergraph

A supergraph represents communities as nodes.

Use CSR:

```ts
interface Supergraph {
  offsets: Uint32Array;
  neighbors: Uint32Array;
  weights: Float64Array;

  nodeCount: number;
}
```

Each supernode corresponds to a community at a particular hierarchy level.

The supergraph must contain only inter-community edges.

Internal edges are not included in the supergraph.

---

# 5. Build Community Supergraphs

For each community at a given hierarchy level, its immediate children become supernodes.

Aggregate original graph connections between those children.

For every original directed CSR edge:

```text
u -> v
```

Determine the immediate child community of each endpoint.

If both endpoints belong to the same child community, ignore the edge.

Otherwise, accumulate the edge weight between the two child communities.

For an undirected graph represented by symmetric CSR, avoid counting both directions twice when aggregating.

Use canonical pairs:

```ts
a = Math.min(communityA, communityB);
b = Math.max(communityA, communityB);
```

Accumulate weights for each unique pair.

### Inter-community edge weights

Do not simply use the sum of all edge weights without considering community size.

Large communities naturally have more opportunities to connect to other communities.

Start with the following normalized weight:

\[
W_{ab} =
\frac{\sum_{u\in C_a,\ v\in C_b}w_{uv}}
{\sqrt{|C_a||C_b|}}
\]

This provides a useful initial measure of inter-community connectivity.

Keep the raw accumulated weight available as well, since alternative normalization methods may produce better visual results.

The supergraph should preserve connectivity and edge weights without modifying the original CSR graph.

---

# 6. Community Geometry

Each community needs an approximate spatial size.

The initial radius allocation should scale with the square root of its project count:

\[
R_c = k\sqrt{|C_c|}
\]

Where:

- \(R_c\) is the community's allocated radius.
- \(|C_c|\) is the number of original projects inside it.
- \(k\) is a configurable scaling constant.

Square-root scaling is preferable to linear scaling because linear scaling would let large communities dominate the entire coordinate space.

For example, a community containing 10,000 projects should not receive 10,000 times the radius of a single-project community.

### Geometry requirements

- Community regions should not overlap.
- Large communities should have more room than small communities.
- Child communities must fit inside their parent's allocated region.
- Layouts should preserve enough space for internal project nodes.
- Community geometry must be independent of the final screen resolution.

Initially, use circular community regions.

More complex shapes or polygonal boundaries can be introduced later.

---

# 7. ForceAtlas2 Implementation

Implement ForceAtlas2 as an independent layout module.

It should accept a CSR graph, node masses, optional node radii, and layout parameters.

It should return coordinate arrays.

It must not depend on Leiden or the community hierarchy.

## 7.1 Forces

Implement the following forces:

### Repulsion

Nodes repel one another.

A basic pairwise formulation is:

\[
\mathbf F_{ij}^{rep}
=
k_r m_i m_j
\frac{\mathbf p_i-\mathbf p_j}
{\|\mathbf p_i-\mathbf p_j\|^2+\epsilon}
\]

Where:

- \(k_r\) is repulsion strength.
- \(m_i,m_j\) are node masses.
- \(\mathbf p_i,\mathbf p_j\) are positions.
- \(\epsilon\) prevents division by zero.

For small layouts, use direct pairwise repulsion.

For larger layouts, implement Barnes-Hut approximation using a spatial quadtree.

The quadtree is a temporary acceleration structure for the force calculation. It must not replace CSR as the graph representation.

### Attraction

Connected nodes attract one another.

A basic weighted attraction formulation is:

\[
\mathbf F_{ij}^{att}
=
-k_a w_{ij}(\mathbf p_i-\mathbf p_j)
\]

Where:

- \(k_a\) is attraction strength.
- \(w_{ij}\) is the edge weight.

Normalize edge weights before using them if their range causes unstable layouts.

### Gravity

Apply a weak central force:

\[
\mathbf F_i^{gravity}
=
-k_gm_i\mathbf p_i
\]

Gravity prevents unbounded expansion.

### Collision avoidance

Nodes and supernodes should not overlap.

Treat this as an additional constraint or collision force.

The required separation should depend on their respective radii.

This is particularly important when laying out community supernodes.

## 7.2 Integration

Maintain velocity arrays and update positions iteratively.

A basic damped integration step:

```ts
vx[i] = (vx[i] + fx[i] * dt) * damping;
vy[i] = (vy[i] + fy[i] * dt) * damping;

x[i] += vx[i] * dt;
y[i] += vy[i] * dt;
```

This is a simplified initial integrator.

Implement adaptive speed and swinging/traction control if aiming for closer ForceAtlas2 behaviour.

The simulation should expose:

- Maximum iteration count.
- Repulsion strength.
- Attraction strength.
- Gravity.
- Damping.
- Collision strength.
- Convergence threshold.
- Random seed.
- Barnes-Hut theta, when applicable.

Use deterministic initialization.

Do not rely on arbitrary random coordinates without a seeded random generator.

---

# 8. Hierarchical Layout Algorithm

This is the main component of the project.

The hierarchy should be laid out recursively, from the root down to the leaves.

## 8.1 Global layout

At the root level, immediate child communities become supernodes.

Construct the root supergraph and run ForceAtlas2 on it.

Each supernode represents an entire community.

Its mass should reflect community size, but avoid using raw project count directly without normalization.

Start with:

\[
m_c = \sqrt{|C_c|}
\]

Use community radii from the geometry stage.

The resulting coordinates define the global position of each major community.

## 8.2 Regional layout

For every non-leaf community:

1. Obtain its immediate child communities.
2. Construct their induced supergraph.
3. Initialize their positions around the parent's local origin.
4. Run ForceAtlas2.
5. Keep the resulting child coordinates in the parent's local coordinate system.

Do not independently lay out every community against the entire original graph.

Each parent community should only simulate its immediate children.

This keeps simulations small and makes the hierarchy naturally composable.

## 8.3 Leaf layout

Leaf communities contain actual projects.

For each leaf:

1. Extract its induced CSR subgraph.
2. Initialize project positions deterministically.
3. Run ForceAtlas2 on the induced subgraph.
4. Apply node collision avoidance.
5. Store the resulting local project coordinates.

For very small communities, use simpler deterministic layouts:

- One node: origin.
- Two nodes: horizontal arrangement.
- Small communities: circular or compact grid initialization.
- Larger communities: seeded circular initialization followed by ForceAtlas2.

Do not waste hundreds of force iterations on a community containing only two or three projects.

## 8.4 Coordinate composition

Every layout level operates in its own local coordinate system.

Coordinates must be composed from leaf to root, or equivalently accumulated while traversing the hierarchy.

For a child coordinate:

\[
\mathbf p_{global}
=
\mathbf p_{parent}
+
s\mathbf p_{local}
\]

Where:

- \(\mathbf p_{parent}\) is the global position of the parent community.
- \(\mathbf p_{local}\) is the child position relative to the parent.
- \(s\) is the scaling factor for that hierarchy level.

The scaling factor must ensure that the children fit inside their parent's allocated region.

Apply scaling consistently to both coordinates and radii.

Do not simply translate independently generated layouts without scaling or packing them. This would cause community overlap.

### Hierarchical placement requirement

Each community's children must fit within its allocated region, including their own allocated radii.

The parent community's geometry must account for its children, rather than being an arbitrary decorative circle.

---

# 9. Final Project Node Coordinates

After all leaf layouts are composed:

Every original project should have exactly one final global coordinate.

Create a mapping:

```ts
nodeIndex -> {
  x,
  y,
  radius
}
```

The radius here is the individual project's rendering radius, not its community radius.

Use a small consistent base radius initially.

If varying node sizes by project attributes is introduced later, keep that logic separate from community geometry.

Ensure that projects belonging to the same leaf community remain spatially grouped.

Do not add community supernodes to the final `nodes` array. The output schema represents individual projects only.

---

# 10. Final Edge Generation

The original graph should be used to generate the final `RenderEdge[]`.

For every original graph edge:

1. Resolve source and target node indices.
2. Retrieve the final coordinates of both endpoints.
3. Construct a `RenderEdge`.
4. Preserve the original edge weight.

Example:

```ts
{
  source: "project-a",
  target: "project-b",
  weight: 0.72,
  startxy: [120.5, 340.2],
  endxy: [145.1, 361.8]
}
```

### Duplicate handling

If the original graph stores undirected edges in symmetric CSR, output each undirected edge exactly once.

Use a canonical pair based on original node indices:

```ts
sourceIndex < targetIndex
```

If the graph is directed, preserve directed edges instead.

Do not accidentally mix the two conventions.

### Edge filtering

Do not silently discard edges just because they cross community boundaries.

Inter-community edges are important for showing relationships between communities.

However, if rendering performance requires a reduced edge set, make filtering an explicit, configurable export option.

The graph used for clustering and the graph used for rendering do not have to contain exactly the same number of edges.

---

# 11. Coordinate Normalization

After composing all project coordinates, calculate the bounding box.

```ts
minX
maxX
minY
maxY
```

Translate the entire layout so that the minimum coordinates begin at zero.

Optionally apply a uniform scale factor to fit a preferred coordinate-space size.

Preserve aspect ratio.

Do not scale the X and Y axes independently unless distortion is explicitly desired.

Calculate:

```ts
length = maxX - minX;
breadth = maxY - minY;
```

Use the same transformation for:

- Project coordinates.
- Project radii.
- Edge endpoint coordinates.

The final `startxy` and `endxy` should be generated after normalization, using the final node coordinates.

---

# 12. Output Serialization

Construct the final payload:

```ts
const payload: RenderPayload = {
  metadata: {
    length,
    breadth,
    generatedAt: new Date().toISOString(),
    nodeCount: nodes.length,
    edgeCount: edges.length
  },
  nodes,
  edges
};
```

Write it to:

```text
../generated/render.json
```

Resolve the output path relative to the script's project root or an explicitly configured output directory.

Do not depend on the current working directory accidentally being the scripts directory.

Use a temporary output file followed by an atomic rename where supported, so interrupted serialization does not leave a partially written `render.json`.

---

# 13. Suggested Module Structure

Integrate with the existing project structure.

A suggested layout:

```text
scripts/
└── graph/
    ├── clustering/
    │   ├── leiden.ts
    │   └── recursive.ts
    │
    ├── layout/
    │   ├── types.ts
    │   ├── supergraph.ts
    │   ├── induced-csr.ts
    │   ├── geometry.ts
    │   ├── forceatlas2.ts
    │   ├── collision.ts
    │   ├── hierarchical.ts
    │   ├── compose.ts
    │   ├── normalize.ts
    │   └── export.ts
    │
    └── build-render.ts
```

Responsibilities:

| Module | Responsibility |
|---|---|
| `types.ts` | Internal layout types |
| `supergraph.ts` | Aggregate community connectivity |
| `induced-csr.ts` | Extract induced subgraphs |
| `geometry.ts` | Calculate community sizes and radii |
| `forceatlas2.ts` | Force simulation |
| `collision.ts` | Node and supernode collision handling |
| `hierarchical.ts` | Recursive layout orchestration |
| `compose.ts` | Convert local positions into global positions |
| `normalize.ts` | Final coordinate-space normalization |
| `export.ts` | Generate `RenderPayload` |
| `build-render.ts` | Run the complete layout pipeline |

These are logical module boundaries, not requirements to duplicate existing implementations.

---

# 14. Implementation Order

Implement in small, testable stages.

## Stage 1: Supergraph generation

- Generate a supergraph from a supplied community partition.
- Aggregate inter-community edge weights.
- Verify that internal edges are excluded.
- Verify that symmetric CSR edges are not double-counted.
- Validate generated CSR offsets and neighbour indices.

Test with a small graph whose expected supergraph can be calculated manually.

## Stage 2: Basic ForceAtlas2

- Implement deterministic initialization.
- Implement pairwise repulsion.
- Implement weighted attraction.
- Implement gravity.
- Implement damped integration.
- Add collision avoidance.

Test on small synthetic graphs and the top-level community supergraph.

Do not start with Barnes-Hut.

## Stage 3: Community geometry

- Calculate community sizes.
- Allocate radii.
- Implement collision constraints between supernodes.
- Verify that large communities receive proportionally more space.

## Stage 4: Hierarchical layout

- Layout root communities.
- Layout immediate child communities.
- Layout leaf projects.
- Compose coordinates.
- Verify that parent-child relationships are spatially preserved.

## Stage 5: Export

- Generate one `RenderNode` per original project.
- Generate the final `RenderEdge[]`.
- Normalize coordinates.
- Write `../generated/render.json`.
- Validate the output against `RenderPayload`.

## Stage 6: Optimization

Only after correctness is established:

- Implement Barnes-Hut for large force simulations.
- Optimize induced CSR extraction.
- Reuse typed-array buffers.
- Avoid repeated allocation of temporary arrays.
- Consider parallelizing independent community layouts.
- Benchmark force iterations and total runtime.

---

# 15. Correctness Invariants and Tests

The following must be verified before considering the layout engine complete.

### Graph invariants

- Original CSR is not modified.
- Every original project appears exactly once.
- Every final edge references existing projects.
- No unintended self-loops are generated.
- Edge weights are preserved.
- Undirected edges are not duplicated in the output.

### Hierarchy invariants

- Every project belongs to exactly one leaf community.
- Every non-root community has exactly one parent.
- Every child belongs to its parent's membership.
- Every hierarchy level preserves the original project membership.
- Every non-leaf community has a valid child partition.

### Geometry invariants

- Every coordinate is finite.
- Every radius is finite and positive.
- No project nodes occupy invalid coordinates.
- Child communities fit within their parent regions.
- Distinct community regions do not overlap beyond the configured tolerance.
- All final project coordinates are globally composed.

### Serialization invariants

- `nodeCount === nodes.length`.
- `edgeCount === edges.length`.
- `length` and `breadth` match the final bounding box.
- Every `startxy` matches the source node coordinates.
- Every `endxy` matches the target node coordinates.
- The resulting JSON can be parsed and conforms to `RenderPayload`.

---

# 16. Performance Considerations

The graph contains approximately 59k projects and several million directed adjacency entries.

The layout engine should avoid treating this as a single 59k-node force simulation.

The hierarchy is the primary performance optimization.

Expected computational characteristics:

| Operation | Expected complexity |
|---|---|
| Community membership lookup | O(1) per node |
| Supergraph aggregation | O(E) over processed original edges |
| Direct repulsion | O(C²) per iteration |
| Barnes-Hut repulsion | Approximately O(C log C) per iteration |
| Attraction | O(E) per iteration |
| Coordinate composition | O(N) |
| Final node export | O(N) |
| Final edge export | O(E) |

Where:

- \(N\) is the original project count.
- \(E\) is the number of original graph edges.
- \(C\) is the number of supernodes in a particular simulation.

The top-level community graph should be small enough for direct pairwise repulsion.

Use Barnes-Hut only when individual regional or leaf layouts become large enough to justify it.

Independent sibling-community layouts can be processed independently, making them candidates for parallel execution later.

---

# 17. Initial Configuration

Keep parameters configurable rather than hardcoding them throughout the implementation.

Suggested initial configuration:

```ts
interface LayoutConfig {
  seed: number;

  forceAtlas2: {
    iterations: number;
    repulsion: number;
    attraction: number;
    gravity: number;
    damping: number;
    collisionStrength: number;
    barnesHutThreshold: number;
    barnesHutTheta: number;
  };

  geometry: {
    communityRadiusScale: number;
    projectRadius: number;
    padding: number;
  };

  export: {
    outputPath: string;
    deduplicateUndirectedEdges: boolean;
  };
}
```

Treat numerical values as experimental parameters. Tune them using actual output rather than assuming one set of values will work for every hierarchy level.

---

# 18. Definition of Done

The implementation is complete when:

1. The existing Recursive Leiden output can be passed directly into the layout engine.
2. Community supergraphs can be generated from CSR without converting the original graph into trees.
3. ForceAtlas2 can independently lay out a supplied CSR graph.
4. Communities are spatially grouped.
5. Child communities remain inside their parent regions.
6. Individual projects receive final global coordinates.
7. Original graph edges are represented using final endpoint coordinates.
8. All original project metadata is preserved.
9. `../generated/render.json` is generated and validates against `RenderPayload`.
10. Repeated executions with the same graph and seed produce deterministic layouts.

While all the individual parts should be implemented in different files, there should be a layout/main.ts which reads ../generated/ysws_entries.json and ../generated/graph.json and produces the final render.json in one run, WITH PROGRESS and LOGGING, executing everything procedurally

Follow Procedural and Functional programming style, avoid classes.


**Core architectural principle:** the hierarchy controls spatial organization, CSR controls graph connectivity, and ForceAtlas2 controls local positioning. Keep those responsibilities independent.