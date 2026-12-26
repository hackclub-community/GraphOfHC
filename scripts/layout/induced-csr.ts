import type { CSRView, TypedCSR } from "./types";

/**
 * Extracts the subgraph induced by `members` without mutating the source CSR.
 * Local node indices follow the order of `members`; local index i corresponds
 * to original node index members[i].
 */
export function extractInducedCSR(
  csr: CSRView,
  members: ArrayLike<number>
): TypedCSR {
  const originalNodeCount = csr.offsets.length - 1;
  const localNodeCount = members.length;
  const globalToLocal = new Int32Array(originalNodeCount);
  globalToLocal.fill(-1);

  for (let i = 0; i < localNodeCount; i++) {
    const globalNode = members[i];
    if (
      !Number.isInteger(globalNode) ||
      globalNode < 0 ||
      globalNode >= originalNodeCount
    ) {
      throw new Error(`Invalid member node index ${globalNode}.`);
    }
    if (globalToLocal[globalNode] !== -1) {
      throw new Error(`Duplicate member node index ${globalNode}.`);
    }
    globalToLocal[globalNode] = i;
  }

  const offsets = new Uint32Array(localNodeCount + 1);
  let edgeCount = 0;

  for (let localU = 0; localU < localNodeCount; localU++) {
    offsets[localU] = edgeCount;
    const globalU = members[localU];
    const start = csr.offsets[globalU];
    const end = csr.offsets[globalU + 1];
    for (let e = start; e < end; e++) {
      const globalV = csr.neighbors[e];
      if (globalV === globalU) continue;
      if (globalToLocal[globalV] !== -1) edgeCount++;
    }
  }
  offsets[localNodeCount] = edgeCount;

  const neighbors = new Uint32Array(edgeCount);
  const weights = new Float64Array(edgeCount);
  let pos = 0;

  for (let localU = 0; localU < localNodeCount; localU++) {
    const globalU = members[localU];
    const start = csr.offsets[globalU];
    const end = csr.offsets[globalU + 1];
    for (let e = start; e < end; e++) {
      const globalV = csr.neighbors[e];
      if (globalV === globalU) continue;
      const localV = globalToLocal[globalV];
      if (localV < 0) continue;
      neighbors[pos] = localV;
      weights[pos] = csr.weights[e];
      pos++;
    }
  }

  return { offsets, neighbors, weights };
}
