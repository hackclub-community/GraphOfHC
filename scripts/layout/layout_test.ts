import { strict as assert } from "assert";
import { resolveCollisions } from "./collision";
import { runForceAtlas2 } from "./forceatlas2";
import { computeCommunityRadii } from "./geometry";
import {
  buildCommunityHierarchy,
  buildHierarchyFromPartition,
  validateHierarchy,
} from "./hierarchy";
import { runHierarchicalLayout } from "./hierarchical";
import { normalizeLayout } from "./normalize";
import { buildRenderPayload, validateRenderPayload } from "./export";
import { buildCommunitySupergraph, validateSupergraph } from "./supergraph";
import type { CSRView, TypedCSR, YswsEntry } from "./types";

function makeCSR(nodeCount: number, edges: [number, number, number][]): TypedCSR {
  const neighbors: number[][] = Array.from({ length: nodeCount }, () => []);
  const weights: number[][] = Array.from({ length: nodeCount }, () => []);
  for (const [u, v, w] of edges) {
    neighbors[u].push(v);
    weights[u].push(w);
  }
  const offsets = new Uint32Array(nodeCount + 1);
  let total = 0;
  for (let i = 0; i < nodeCount; i++) {
    offsets[i] = total;
    total += neighbors[i].length;
  }
  offsets[nodeCount] = total;
  const nbrs = new Uint32Array(total);
  const ws = new Float64Array(total);
  let pos = 0;
  for (let i = 0; i < nodeCount; i++) {
    for (let k = 0; k < neighbors[i].length; k++) {
      nbrs[pos] = neighbors[i][k];
      ws[pos] = weights[i][k];
      pos++;
    }
  }
  return { offsets, neighbors: nbrs, weights: ws };
}

function undirectedEdges(edges: [number, number, number][]): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (const [u, v, w] of edges) {
    out.push([u, v, w]);
    out.push([v, u, w]);
  }
  return out;
}

function testSupergraph(): void {
  const csr = makeCSR(
    5,
    undirectedEdges([
      [0, 1, 1],
      [0, 2, 0.5],
      [1, 3, 0.7],
      [2, 4, 0.4],
    ])
  );
  const childOfNode = Int32Array.from([0, 0, 1, 1, 2]);
  const sg = buildCommunitySupergraph(csr, childOfNode, 3, [2, 2, 1], {
    undirected: true,
  });
  validateSupergraph(sg, 3);
  // Internal edge 0-1 excluded; 0-2 and 1-3 aggregate into raw 1.2 once.
  const row0: [number, number, number][] = [];
  for (let e = sg.offsets[0]; e < sg.offsets[1]; e++) {
    row0.push([sg.neighbors[e], sg.rawWeights[e], sg.weights[e]]);
  }
  assert.strictEqual(row0.length, 1);
  assert.strictEqual(row0[0][0], 1);
  assert(Math.abs(row0[0][1] - 1.2) < 1e-12);
  assert(Math.abs(row0[0][2] - 0.6) < 1e-12);

  let edgeCount = 0;
  for (let u = 0; u < 3; u++) {
    for (let e = sg.offsets[u]; e < sg.offsets[u + 1]; e++) {
      assert.notStrictEqual(sg.neighbors[e], u);
      edgeCount++;
    }
  }
  // 0-1 both directions (2) + 1-2 both directions (2)
  assert.strictEqual(edgeCount, 4);
}

function testForceAtlas2(): void {
  const edges: [number, number, number][] = [];
  for (let i = 0; i < 12; i++) {
    edges.push([i, (i + 1) % 12, 1]);
    edges.push([i, (i + 5) % 12, 0.5]);
  }
  const csr = makeCSR(12, undirectedEdges(edges));
  const config = {
    iterations: 30,
    repulsion: 100,
    attraction: 0.001,
    gravity: 0.0005,
    damping: 0.9,
    collisionStrength: 4,
    convergenceThreshold: 1e-5,
    seed: 123,
    barnesHutThreshold: 128,
    barnesHutTheta: 0.5,
  };
  const a = runForceAtlas2(csr, undefined, undefined, config);
  const b = runForceAtlas2(csr, undefined, undefined, config);
  assert.deepStrictEqual(Array.from(a.x), Array.from(b.x));
  assert.deepStrictEqual(Array.from(a.y), Array.from(b.y));
  for (let i = 0; i < 12; i++) {
    assert(Number.isFinite(a.x[i]) && Number.isFinite(a.y[i]));
  }
  const radii = new Float64Array(12).fill(1);
  assert.strictEqual(
    resolveCollisions(a.x, a.y, radii, 0.5, 100, 1e-3).overlappingPairs,
    0
  );

  // Barnes-Hut path >= threshold.
  const largeEdges: [number, number, number][] = [];
  for (let i = 0; i < 140; i++) {
    largeEdges.push([i, (i + 1) % 140, 1]);
    largeEdges.push([i, (i + 17) % 140, 0.5]);
  }
  const large = makeCSR(140, undirectedEdges(largeEdges));
  const c = runForceAtlas2(large, undefined, undefined, {
    ...config,
    iterations: 8,
    barnesHutThreshold: 128,
  });
  for (let i = 0; i < 140; i++) {
    assert(Number.isFinite(c.x[i]) && Number.isFinite(c.y[i]));
  }
}

function testHierarchyGeometryLayout(): void {
  const edges: [number, number, number][] = [
    [0, 1, 1],
    [1, 2, 1],
    [2, 0, 1],
    [3, 4, 1],
    [4, 5, 1],
    [5, 3, 1],
  ];
  const csr = makeCSR(6, undirectedEdges(edges));
  const hierarchy = buildCommunityHierarchy(csr, {
    resolution: 1,
    seed: 7,
    minCommunitySize: 0,
    maxDepth: 2,
  });
  validateHierarchy(hierarchy);
  assert.strictEqual(hierarchy.nodeCount, 6);
  assert(hierarchy.leafCommunityIds.length >= 1);

  const partition = buildHierarchyFromPartition(6, [0, 0, 0, 1, 1, 1]);
  validateHierarchy(partition);
  assert.strictEqual(partition.leafCommunityIds.length, 2);
  const radii = computeCommunityRadii(partition, {
    communityRadiusScale: 10,
    projectRadius: 1,
    padding: 1,
  });
  const rootRadius = radii[0];
  const leaf0 = partition.leafCommunityIds[0];
  const leaf1 = partition.leafCommunityIds[1];
  assert(Math.abs(radii[leaf0] / radii[leaf1] - 1) < 1e-12);
  assert(rootRadius > radii[leaf0]);

  const layoutOptions = {
    forceAtlas2: {
      iterations: 20,
      repulsion: 100,
      attraction: 0.001,
      gravity: 0.0005,
      damping: 0.9,
      collisionStrength: 4,
      collisionPadding: 1,
      convergenceThreshold: 1e-4,
      seed: 7,
      barnesHutThreshold: 128,
      barnesHutTheta: 0.5,
    },
    geometry: { communityRadiusScale: 10, projectRadius: 1, padding: 1 },
    undirected: true,
    seed: 7,
  };
  const layoutA = runHierarchicalLayout(csr, partition, layoutOptions);
  const layoutB = runHierarchicalLayout(csr, partition, layoutOptions);
  assert.deepStrictEqual(Array.from(layoutA.x), Array.from(layoutB.x));
  assert.deepStrictEqual(Array.from(layoutA.y), Array.from(layoutB.y));
  for (let i = 0; i < 6; i++) {
    assert(Number.isFinite(layoutA.x[i]) && Number.isFinite(layoutA.y[i]));
    assert(layoutA.radius[i] > 0 && Number.isFinite(layoutA.radius[i]));
  }
}

function testNormalizeAndExport(): void {
  const x = Float64Array.from([10, 20, 30, 40]);
  const y = Float64Array.from([-5, 15, -5, 15]);
  const r = Float64Array.from([1, 1, 1, 1]);
  const normalized = normalizeLayout(x, y, r, { targetMaxExtent: 100 });
  assert(Math.abs(normalized.length - 100) < 1e-9);
  assert(Math.abs(normalized.breadth - 66.66666666666667) < 1e-9);
  assert.strictEqual(normalized.x[0], 0);
  assert.strictEqual(normalized.y[0], 0);

  const csr: CSRView = makeCSR(
    3,
    undirectedEdges([
      [0, 1, 0.5],
      [1, 2, 0.8],
    ])
  );
  const entries = new Map<string, YswsEntry>();
  for (let i = 0; i < 3; i++) {
    entries.set(`p${i}`, {
      id: `p${i}`,
      ysws: "test",
      code_url: "",
      description: "desc",
      demo_url: "",
      hours: i,
      name: `p${i}`,
    });
  }
  const payload = buildRenderPayload({
    nodeIndexToId: ["p0", "p1", "p2"],
    entriesById: entries,
    csr,
    x: Float64Array.from([0, 10, 20]),
    y: Float64Array.from([0, 5, 15]),
    radius: Float64Array.from([1, 1, 1]),
    undirected: true,
    deduplicateUndirectedEdges: true,
    generatedAt: "2026-01-01T00:00:00.000Z",
  });
  validateRenderPayload(payload);
  assert.strictEqual(payload.nodes.length, 3);
  assert.strictEqual(payload.edges.length, 2);
  assert.strictEqual(payload.edges[0].source, "p0");
  assert.strictEqual(payload.edges[0].target, "p1");
  assert.deepStrictEqual(payload.edges[0].startxy, [0, 0]);
  assert.deepStrictEqual(payload.edges[1].endxy, [20, 15]);
  const reparsed = JSON.parse(JSON.stringify(payload)) as typeof payload;
  validateRenderPayload(reparsed);
}

testSupergraph();
console.log("ok: supergraph");
testForceAtlas2();
console.log("ok: forceatlas2");
testHierarchyGeometryLayout();
console.log("ok: hierarchy/geometry/layout");
testNormalizeAndExport();
console.log("ok: normalize/export");
console.log("All layout tests passed.");
