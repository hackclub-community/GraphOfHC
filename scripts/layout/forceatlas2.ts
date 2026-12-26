import type { CSRView, ForceAtlas2Config } from "./types";
import { accumulateCollisionForces } from "./collision";

export interface ForceAtlas2InitialPositions {
  x: ArrayLike<number>;
  y: ArrayLike<number>;
}

export interface ForceAtlas2Result {
  x: Float64Array;
  y: Float64Array;
  iterations: number;
  converged: boolean;
  maxDisplacement: number;
}

export const DEFAULT_FORCE_ATLAS2_CONFIG: ForceAtlas2Config = {
  iterations: 120,
  // Keep force equilibrium close to the collision radius so hierarchical
  // layouts stay compact instead of shrinking nodes to fill large empty gaps.
  repulsion: 10,
  attraction: 0.001,
  gravity: 0.05,
  damping: 0.9,
  collisionStrength: 4,
  collisionPadding: 0,
  convergenceThreshold: 1e-3,
  seed: 2702,
  barnesHutThreshold: 128,
  barnesHutTheta: 0.5,
  timeStep: 0.5,
  maxStep: 100,
  epsilon: 1e-6,
};

export function createSeededRandom(seed: number): () => number {
  let state = (Math.floor(seed) || 1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mergeConfig(config: Partial<ForceAtlas2Config>): ForceAtlas2Config {
  return { ...DEFAULT_FORCE_ATLAS2_CONFIG, ...config };
}

function initializeDefaultPositions(
  n: number,
  radii: Float64Array,
  seed: number
): { x: Float64Array; y: Float64Array } {
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  if (n <= 1) return { x, y };

  let maxRadius = 0;
  for (let i = 0; i < n; i++) {
    if (radii[i] > maxRadius) maxRadius = radii[i];
  }
  const base = Math.max(1, maxRadius);
  const rng = createSeededRandom(seed);
  const phase = rng() * Math.PI * 2;

  for (let i = 0; i < n; i++) {
    const angle = phase + (i / n) * Math.PI * 2 + (rng() - 0.5) * 0.35;
    const radial = base * Math.sqrt(n) * (0.35 + 0.65 * Math.sqrt((i + 0.5) / n));
    const jitter = 0.9 + rng() * 0.2;
    x[i] = Math.cos(angle) * radial * jitter;
    y[i] = Math.sin(angle) * radial * jitter;
  }
  return { x, y };
}

interface QuadTree {
  child0: Int32Array;
  child1: Int32Array;
  child2: Int32Array;
  child3: Int32Array;
  point: Int32Array;
  sumMass: Float64Array;
  sumX: Float64Array;
  sumY: Float64Array;
  boundsX: Float64Array;
  boundsY: Float64Array;
  size: Float64Array;
  nodeCount: number;
}

function growInt32(array: Int32Array, needed: number): Int32Array {
  if (array.length >= needed) return array;
  let next = array.length;
  while (next < needed) next *= 2;
  const grown = new Int32Array(next);
  grown.set(array);
  return grown;
}

function growFloat64(array: Float64Array, needed: number): Float64Array {
  if (array.length >= needed) return array;
  let next = array.length;
  while (next < needed) next *= 2;
  const grown = new Float64Array(next);
  grown.set(array);
  return grown;
}

function allocateQuadTreeNode(
  tree: QuadTree,
  boundsX: number,
  boundsY: number,
  size: number
): number {
  const index = tree.nodeCount++;
  if (index >= tree.point.length) {
    const capacity = tree.point.length * 2;
    tree.child0 = growInt32(tree.child0, capacity);
    tree.child1 = growInt32(tree.child1, capacity);
    tree.child2 = growInt32(tree.child2, capacity);
    tree.child3 = growInt32(tree.child3, capacity);
    tree.point = growInt32(tree.point, capacity);
    tree.sumMass = growFloat64(tree.sumMass, capacity);
    tree.sumX = growFloat64(tree.sumX, capacity);
    tree.sumY = growFloat64(tree.sumY, capacity);
    tree.boundsX = growFloat64(tree.boundsX, capacity);
    tree.boundsY = growFloat64(tree.boundsY, capacity);
    tree.size = growFloat64(tree.size, capacity);
  }
  tree.child0[index] = -1;
  tree.child1[index] = -1;
  tree.child2[index] = -1;
  tree.child3[index] = -1;
  tree.point[index] = -1;
  tree.sumMass[index] = 0;
  tree.sumX[index] = 0;
  tree.sumY[index] = 0;
  tree.boundsX[index] = boundsX;
  tree.boundsY[index] = boundsY;
  tree.size[index] = size;
  return index;
}

function buildQuadTree(
  x: Float64Array,
  y: Float64Array,
  masses: Float64Array
): QuadTree {
  const n = x.length;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let totalMass = 0;
  for (let i = 0; i < n; i++) {
    if (x[i] < minX) minX = x[i];
    if (x[i] > maxX) maxX = x[i];
    if (y[i] < minY) minY = y[i];
    if (y[i] > maxY) maxY = y[i];
    totalMass += masses[i];
  }
  let span = Math.max(maxX - minX, maxY - minY);
  if (!(span > 0)) span = 1;
  span *= 1.000001;
  if (!(totalMass > 0)) span = 1;

  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;
  const rootMinX = centerX - span * 0.5;
  const rootMinY = centerY - span * 0.5;

  const capacity = Math.max(64, n * 2);
  const tree: QuadTree = {
    child0: new Int32Array(capacity),
    child1: new Int32Array(capacity),
    child2: new Int32Array(capacity),
    child3: new Int32Array(capacity),
    point: new Int32Array(capacity),
    sumMass: new Float64Array(capacity),
    sumX: new Float64Array(capacity),
    sumY: new Float64Array(capacity),
    boundsX: new Float64Array(capacity),
    boundsY: new Float64Array(capacity),
    size: new Float64Array(capacity),
    nodeCount: 0,
  };
  allocateQuadTreeNode(tree, rootMinX, rootMinY, span);

  const chooseChild = (node: number, px: number, py: number): number => {
    const half = tree.size[node] * 0.5;
    const right = px >= tree.boundsX[node] + half;
    const top = py >= tree.boundsY[node] + half;
    if (!right && !top) return tree.child0[node];
    if (right && !top) return tree.child1[node];
    if (!right && top) return tree.child2[node];
    return tree.child3[node];
  };

  const insertIntoChild = (
    parentNode: number,
    pointIndex: number,
    depth: number
  ): void => {
    const child = chooseChild(parentNode, x[pointIndex], y[pointIndex]);
    addPoint(child, pointIndex, depth + 1);
  };

  const addPoint = (node: number, pointIndex: number, depth: number): void => {
    const mass = masses[pointIndex];
    tree.sumMass[node] += mass;
    tree.sumX[node] += mass * x[pointIndex];
    tree.sumY[node] += mass * y[pointIndex];

    if (tree.child0[node] !== -1) {
      insertIntoChild(node, pointIndex, depth);
      return;
    }

    if (tree.point[node] === -1) {
      tree.point[node] = pointIndex;
      return;
    }

    const existing = tree.point[node];
    const half = tree.size[node] * 0.5;
    if (depth >= 40 || half < 1e-12) {
      // Coincident points are handled by collision resolution.
      return;
    }

    tree.point[node] = -2;
    const bx = tree.boundsX[node];
    const by = tree.boundsY[node];
    const c0 = allocateQuadTreeNode(tree, bx, by, half);
    const c1 = allocateQuadTreeNode(tree, bx + half, by, half);
    const c2 = allocateQuadTreeNode(tree, bx, by + half, half);
    const c3 = allocateQuadTreeNode(tree, bx + half, by + half, half);
    tree.child0[node] = c0;
    tree.child1[node] = c1;
    tree.child2[node] = c2;
    tree.child3[node] = c3;

    insertIntoChild(node, existing, depth);
    insertIntoChild(node, pointIndex, depth);
  };

  for (let i = 0; i < n; i++) addPoint(0, i, 0);
  return tree;
}

const BH_STACK_CAPACITY = 2048;

function accumulateBarnesHutRepulsion(
  x: Float64Array,
  y: Float64Array,
  masses: Float64Array,
  fx: Float64Array,
  fy: Float64Array,
  repulsion: number,
  theta: number,
  epsilon: number
): void {
  const n = x.length;
  const tree = buildQuadTree(x, y, masses);
  const thetaSquared = theta * theta;
  const stack = new Int32Array(BH_STACK_CAPACITY);

  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = y[i];
    const mi = masses[i];
    let stackSize = 0;
    stack[stackSize++] = 0;

    while (stackSize > 0) {
      const node = stack[--stackSize];
      const nodeMass = tree.sumMass[node];
      if (!(nodeMass > 0)) continue;

      if (tree.child0[node] === -1) {
        const j = tree.point[node];
        if (j < 0 || j === i) continue;
        const dx = xi - x[j];
        const dy = yi - y[j];
        const d2 = dx * dx + dy * dy;
        const force = (repulsion * mi * masses[j]) / (d2 + epsilon);
        fx[i] += force * dx;
        fy[i] += force * dy;
        continue;
      }

      const bx = tree.boundsX[node];
      const by = tree.boundsY[node];
      const size = tree.size[node];
      const contains =
        xi >= bx && xi <= bx + size && yi >= by && yi <= by + size;

      if (!contains) {
        const comX = tree.sumX[node] / nodeMass;
        const comY = tree.sumY[node] / nodeMass;
        const dx = xi - comX;
        const dy = yi - comY;
        const d2 = dx * dx + dy * dy;
        if (size * size < thetaSquared * d2) {
          const force = (repulsion * mi * nodeMass) / (d2 + epsilon);
          fx[i] += force * dx;
          fy[i] += force * dy;
          continue;
        }
      }

      const c0 = tree.child0[node];
      const c1 = tree.child1[node];
      const c2 = tree.child2[node];
      const c3 = tree.child3[node];
      if (stackSize + 4 > stack.length) break;
      if (c0 !== -1) stack[stackSize++] = c0;
      if (c1 !== -1) stack[stackSize++] = c1;
      if (c2 !== -1) stack[stackSize++] = c2;
      if (c3 !== -1) stack[stackSize++] = c3;
    }
  }
}

function accumulateDirectRepulsion(
  x: Float64Array,
  y: Float64Array,
  masses: Float64Array,
  fx: Float64Array,
  fy: Float64Array,
  repulsion: number,
  epsilon: number
): void {
  const n = x.length;
  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = y[i];
    const mi = masses[i];
    for (let j = i + 1; j < n; j++) {
      let dx = xi - x[j];
      let dy = yi - y[j];
      let d2 = dx * dx + dy * dy;
      if (d2 < 1e-18) {
        const dir = fallbackDirection(i, j);
        dx = dir[0] * 1e-6;
        dy = dir[1] * 1e-6;
        d2 = 1e-12;
      }
      const force = (repulsion * mi * masses[j]) / (d2 + epsilon);
      const dfx = force * dx;
      const dfy = force * dy;
      fx[i] += dfx;
      fy[i] += dfy;
      fx[j] -= dfx;
      fy[j] -= dfy;
    }
  }
}

function fallbackDirection(i: number, j: number): [number, number] {
  const value = Math.sin((i + 1) * 12.9898 + (j + 1) * 78.233) * 43758.5453;
  const angle = (value - Math.floor(value)) * Math.PI * 2;
  return [Math.cos(angle), Math.sin(angle)];
}

/**
 * Standalone, deterministic ForceAtlas2-style layout over a CSR graph.
 * Does not depend on Leiden or the community hierarchy.
 */
export function runForceAtlas2(
  graph: CSRView,
  masses: Float64Array | undefined,
  radii: Float64Array | undefined,
  config: Partial<ForceAtlas2Config> = {},
  initial?: ForceAtlas2InitialPositions
): ForceAtlas2Result {
  const params = mergeConfig(config);
  const n = graph.offsets.length - 1;
  if (n < 0) throw new Error("Invalid CSR offsets length.");

  const mass = new Float64Array(n);
  const radius = new Float64Array(n);
  if (masses !== undefined && masses.length !== n) {
    throw new Error("Mass array length does not match node count.");
  }
  if (radii !== undefined && radii.length !== n) {
    throw new Error("Radius array length does not match node count.");
  }
  for (let i = 0; i < n; i++) {
    const m = masses === undefined ? 1 : masses[i];
    const r = radii === undefined ? 1 : radii[i];
    if (!(m > 0) || !Number.isFinite(m)) {
      throw new Error(`Invalid node mass at index ${i}.`);
    }
    if (!(r >= 0) || !Number.isFinite(r)) {
      throw new Error(`Invalid node radius at index ${i}.`);
    }
    mass[i] = m;
    radius[i] = r;
  }

  let x: Float64Array;
  let y: Float64Array;
  if (initial !== undefined) {
    if (initial.x.length !== n || initial.y.length !== n) {
      throw new Error("Initial position array length does not match node count.");
    }
    x = new Float64Array(n);
    y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = initial.x[i];
      y[i] = initial.y[i];
      if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) {
        throw new Error(`Non-finite initial coordinate at index ${i}.`);
      }
    }
  } else {
    const initialized = initializeDefaultPositions(n, radius, params.seed);
    x = initialized.x;
    y = initialized.y;
  }

  if (n === 0) {
    return { x, y, iterations: 0, converged: true, maxDisplacement: 0 };
  }

  const edgeCount = graph.offsets[n];
  if (graph.neighbors.length < edgeCount || graph.weights.length < edgeCount) {
    throw new Error("CSR edge arrays are shorter than offsets imply.");
  }

  // Canonicalize edges into unique unordered pairs once per run so mutual
  // attraction is symmetric for directed/asymmetric CSRs too. Keeping the
  // maximum weight avoids double counting reciprocal entries.
  const pairWeights = new Map<number, number>();
  for (let u = 0; u < n; u++) {
    for (let e = graph.offsets[u]; e < graph.offsets[u + 1]; e++) {
      const v = graph.neighbors[e];
      if (v === u || v < 0 || v >= n) continue;
      const w = graph.weights[e];
      if (!(w > 0) || !Number.isFinite(w)) continue;
      const a = u < v ? u : v;
      const b = u < v ? v : u;
      const key = a * n + b;
      const previous = pairWeights.get(key);
      if (previous === undefined || w > previous) {
        pairWeights.set(key, w);
      }
    }
  }
  const pairCount = pairWeights.size;
  const pairU = new Int32Array(pairCount);
  const pairV = new Int32Array(pairCount);
  const pairW = new Float64Array(pairCount);

  // Normalize weights so the average positive edge has weight ~1.
  let positiveWeightSum = 0;
  let pairIndex = 0;
  for (const [key, w] of pairWeights) {
    const a = Math.floor(key / n);
    const b = key - a * n;
    pairU[pairIndex] = a;
    pairV[pairIndex] = b;
    pairW[pairIndex] = w;
    positiveWeightSum += w;
    pairIndex++;
  }
  const weightInverseMean =
    pairCount > 0 && positiveWeightSum > 0 ? pairCount / positiveWeightSum : 0;

  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);

  const iterations = Math.max(0, Math.floor(params.iterations));
  const dt = params.timeStep ?? 0.5;
  const maxStep = params.maxStep ?? 100;
  const epsilon = params.epsilon ?? 1e-6;
  const theta = Math.max(0.05, params.barnesHutTheta);
  const useBarnesHut =
    params.barnesHutThreshold > 0 && n > params.barnesHutThreshold;

  let converged = false;
  let lastMaxDisplacement = 0;
  let performed = 0;

  for (let iter = 0; iter < iterations; iter++) {
    performed = iter + 1;
    fx.fill(0);
    fy.fill(0);

    if (useBarnesHut) {
      accumulateBarnesHutRepulsion(
        x,
        y,
        mass,
        fx,
        fy,
        params.repulsion,
        theta,
        epsilon
      );
    } else {
      accumulateDirectRepulsion(
        x,
        y,
        mass,
        fx,
        fy,
        params.repulsion,
        epsilon
      );
    }

    // Weighted mutual attraction along canonical undirected pairs.
    if (params.attraction !== 0 && weightInverseMean > 0) {
      const ka = params.attraction * weightInverseMean;
      for (let p = 0; p < pairCount; p++) {
        const u = pairU[p];
        const v = pairV[p];
        const f = ka * pairW[p];
        const dx = x[u] - x[v];
        const dy = y[u] - y[v];
        fx[u] -= f * dx;
        fy[u] -= f * dy;
        fx[v] += f * dx;
        fy[v] += f * dy;
      }
    }

    // Weak gravity toward the local origin.
    if (params.gravity !== 0) {
      for (let i = 0; i < n; i++) {
        const g = params.gravity * mass[i];
        fx[i] -= g * x[i];
        fy[i] -= g * y[i];
      }
    }

    // Collision avoidance.
    accumulateCollisionForces(
      x,
      y,
      radius,
      fx,
      fy,
      params.collisionStrength,
      params.collisionPadding ?? 0
    );

    let maxDisplacement = 0;
    const damping = params.damping;
    for (let i = 0; i < n; i++) {
      let nextVx = (vx[i] + fx[i] * dt) * damping;
      let nextVy = (vy[i] + fy[i] * dt) * damping;
      const stepX = nextVx * dt;
      const stepY = nextVy * dt;
      const step = Math.hypot(stepX, stepY);
      if (step > maxStep && step > 0) {
        const scale = maxStep / step;
        nextVx *= scale;
        nextVy *= scale;
      }
      vx[i] = nextVx;
      vy[i] = nextVy;

      const dx = nextVx * dt;
      const dy = nextVy * dt;
      const displacement = Math.hypot(dx, dy);
      if (displacement > maxDisplacement) maxDisplacement = displacement;
      x[i] += dx;
      y[i] += dy;
    }

    if (!Number.isFinite(maxDisplacement)) {
      throw new Error("ForceAtlas2 diverged with non-finite coordinates.");
    }

    lastMaxDisplacement = maxDisplacement;
    if (iter >= 4 && maxDisplacement < params.convergenceThreshold) {
      converged = true;
      break;
    }
  }

  return {
    x,
    y,
    iterations: performed,
    converged,
    maxDisplacement: lastMaxDisplacement,
  };
}
