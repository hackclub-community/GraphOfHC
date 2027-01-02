import * as path from "path";
import {
  DEFAULT_ENTRIES_INPUT,
  DEFAULT_GRAPH_INPUT,
  DEFAULT_LAYOUT_CONFIG,
} from "./config";
import { loadEntries, indexEntriesById } from "./entriesReader";
import { buildRenderPayload, validateRenderPayload, writeRenderPayloadAtomic } from "./export";
import { buildCommunityHierarchy, type HierarchyConfig } from "./hierarchy";
import { runHierarchicalLayout } from "./hierarchical";
import { isUndirectedCSR, main as loadGraph, toTypedCSR } from "./initialization";
import { normalizeLayout } from "./normalize";
import { computeProjectRadius } from "./projectRadius";
import type { LayoutConfig } from "./types";

interface CliOptions {
  graphPath: string;
  entriesPath: string;
  outputPath: string;
  seed: number;
  targetMaxExtent: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const read = (name: string): string | undefined => {
    const prefix = `--${name}=`;
    const found = argv.find((arg) => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };
  const parseNumber = (name: string, fallback: number): number => {
    const raw = read(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid --${name} value "${raw}".`);
    }
    return value;
  };

  const seed = parseNumber("seed", DEFAULT_LAYOUT_CONFIG.seed);
  return {
    graphPath: read("graph") ?? DEFAULT_GRAPH_INPUT,
    entriesPath: read("entries") ?? DEFAULT_ENTRIES_INPUT,
    outputPath: read("output") ?? DEFAULT_LAYOUT_CONFIG.export.outputPath,
    seed,
    targetMaxExtent: parseNumber("target-extent", 10000),
  };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds - minutes * 60).toFixed(1)}s`;
}

function runMain(): void {
  const pipelineStart = Date.now();
  const cli = parseArgs(process.argv.slice(2));
  const config: LayoutConfig = {
    ...DEFAULT_LAYOUT_CONFIG,
    seed: cli.seed,
    hierarchy: {
      ...DEFAULT_LAYOUT_CONFIG.hierarchy,
      seed: cli.seed,
    },
    forceAtlas2: {
      ...DEFAULT_LAYOUT_CONFIG.forceAtlas2,
      seed: cli.seed,
    },
    export: {
      ...DEFAULT_LAYOUT_CONFIG.export,
      outputPath: path.resolve(cli.outputPath),
    },
  };

  console.log("============================================================");
  console.log("Community-oriented hierarchical layout engine");
  console.log("============================================================");
  console.log(`Graph input:   ${cli.graphPath}`);
  console.log(`Entries input: ${cli.entriesPath}`);
  console.log(`Output path:   ${config.export.outputPath}`);
  console.log(`Seed:          ${config.seed}`);
  console.log("------------------------------------------------------------");

  // 1. Load graph and metadata.
  let t = Date.now();
  console.log("[1/8] Loading graph...");
  const graph = loadGraph(cli.graphPath);
  const csr = toTypedCSR(graph.CSR);
  console.log(
    `      Loaded ${graph.nodeIndexToId.length} nodes, ${csr.neighbors.length} directed adjacency entries in ${formatDuration(Date.now() - t)}.`
  );

  const undirected = isUndirectedCSR(csr);
  console.log(
    `      Graph representation: ${undirected ? "undirected (symmetric CSR)" : "directed"}.`
  );

  t = Date.now();
  console.log("[2/8] Loading project metadata...");
  const entries = loadEntries(cli.entriesPath);
  const entriesById = indexEntriesById(entries);
  console.log(
    `      Loaded and indexed ${entries.length} YSWS entries in ${formatDuration(Date.now() - t)}.`
  );
  for (let i = 0; i < graph.nodeIndexToId.length; i++) {
    if (!entriesById.has(graph.nodeIndexToId[i])) {
      throw new Error(
        `Project metadata is missing graph node "${graph.nodeIndexToId[i]}".`
      );
    }
  }

  // 2. Build recursive Leiden hierarchy.
  t = Date.now();
  console.log("[3/8] Building recursive Leiden community hierarchy...");
  const hierarchyConfig: HierarchyConfig = {
    resolution: config.hierarchy.resolution,
    seed: config.hierarchy.seed,
    minCommunitySize: config.hierarchy.minCommunitySize,
    maxDepth: config.hierarchy.maxDepth,
    onSplit: (info) => {
      console.log(
        `      Split community ${info.communityId} at depth ${info.depth}: ${info.memberCount} projects -> ${info.childCount} children.`
      );
    },
  };
  const hierarchy = buildCommunityHierarchy(csr, hierarchyConfig);
  console.log(
    `      Hierarchy: ${hierarchy.communityCount} communities, ${hierarchy.leafCommunityIds.length} leaves, max depth ${Math.max(...hierarchy.depth)} (${formatDuration(Date.now() - t)}).`
  );

  // Per-node project radii use the same hours-based formula as zzz_generateRenderData.ts.
  // Keep a tiny positive floor for layout geometry so zero-hour projects still collide cleanly.
  const MIN_LAYOUT_RADIUS = 0.01;
  const projectRadii = new Float64Array(graph.nodeIndexToId.length);
  for (let i = 0; i < projectRadii.length; i++) {
    const entry = entriesById.get(graph.nodeIndexToId[i])!;
    const radius = computeProjectRadius(
      entry.hours as number | "null",
      config.export.nodeRadiusScale
    );
    projectRadii[i] = Math.max(radius, MIN_LAYOUT_RADIUS);
  }

  // 3-5. Supergraphs, geometry, ForceAtlas2, local layouts, composition.
  t = Date.now();
  console.log("[4/8] Running hierarchical ForceAtlas2 layout...");
  const totalLeaves = hierarchy.leafCommunityIds.length;
  const leafLogInterval = Math.max(1, Math.floor(totalLeaves / 20));
  let lastLeafLog = 0;
  const layout = runHierarchicalLayout(csr, hierarchy, {
    forceAtlas2: config.forceAtlas2,
    geometry: config.geometry,
    projectRadii,
    undirected,
    seed: config.seed,
    onProgress: (event) => {
      if (event.stage === "internal") {
        console.log(
          `      Internal community ${event.communityId} (depth ${event.depth}, ${event.memberCount} projects, ${event.childCount} children) laid out in ${event.elapsedMs}ms.`
        );
      } else if (event.stage === "leaf" && event.completedLeaves !== undefined) {
        const completed = event.completedLeaves;
        if (
          completed === totalLeaves ||
          completed % leafLogInterval === 0 ||
          event.elapsedMs! - lastLeafLog >= 2000
        ) {
          lastLeafLog = event.elapsedMs!;
          const percent = ((completed / Math.max(1, totalLeaves)) * 100).toFixed(1);
          console.log(
            `      Leaf layouts: ${completed}/${totalLeaves} (${percent}%) elapsed ${formatDuration(event.elapsedMs!)}.`
          );
        }
      }
    },
  });
  console.log(
    `      Layout complete in ${formatDuration(layout.stats.elapsedMs)}: ` +
      `${layout.stats.forceAtlas2Runs} ForceAtlas2 runs, ` +
      `${layout.stats.forceAtlas2Iterations} iterations, ` +
      `${layout.stats.collisionSweeps} collision sweeps.`
  );

  // 6. Normalize final coordinate space.
  t = Date.now();
  console.log("[5/8] Normalizing coordinate space...");
  const normalized = normalizeLayout(layout.x, layout.y, layout.radius, {
    targetMaxExtent: cli.targetMaxExtent,
  });
  console.log(
    `      Bounding box: length=${normalized.length.toFixed(3)}, breadth=${normalized.breadth.toFixed(3)}, uniform scale=${normalized.scale.toFixed(6)} (${formatDuration(Date.now() - t)}).`
  );

  // 7. Build and validate render payload.
  t = Date.now();
  console.log("[6/8] Generating render nodes and edges...");
  console.log(
    `      Applying ${config.export.nodeRadiusScale}x render node radius scale.`
  );
  const payload = buildRenderPayload({
    nodeIndexToId: graph.nodeIndexToId,
    entriesById,
    csr,
    x: normalized.x,
    y: normalized.y,
    radius: normalized.radius,
    hierarchy,
    communityOf: hierarchy.leafCommunityOfNode,
    colorConfig: config.color,
    nodeRadiusScale: config.export.nodeRadiusScale,
    undirected,
    deduplicateUndirectedEdges: config.export.deduplicateUndirectedEdges,
  });
  validateRenderPayload(payload);
  console.log(
    `      Generated ${payload.metadata.nodeCount} nodes and ${payload.metadata.edgeCount} edges (${formatDuration(Date.now() - t)}).`
  );

  // 8. Serialize atomically.
  t = Date.now();
  console.log("[7/8] Writing render.json atomically...");
  const written = writeRenderPayloadAtomic(payload, config.export.outputPath);
  console.log(
    `      Wrote ${(written.bytes / (1024 * 1024)).toFixed(2)} MiB to ${config.export.outputPath} in ${formatDuration(Date.now() - t)}.`
  );

  console.log("[8/8] Done.");
  console.log(
    `Total runtime: ${formatDuration(Date.now() - pipelineStart)}. Metadata: length=${payload.metadata.length.toFixed(3)}, breadth=${payload.metadata.breadth.toFixed(3)}.`
  );
}

try {
  runMain();
} catch (error) {
  console.error("Layout pipeline failed:");
  console.error(error);
  process.exitCode = 1;
}
