# Scripts

Index of scripts in the scripts workspace.

Files prefixed with `zzz_` are legacy/data-generation scripts. The active database maintenance scripts are `pushToPostgres.ts`, `seedProcessedShipIds.ts`, and `fixUpdates.ts`.

## Active Scripts

### `pushToPostgres.ts`

Rebuilds the projects table from `generated/ships.ndjson.gz`. Groups ships by trimmed `code_url`, stacks hours per program (rounded to the nearest 0.1), and inserts in batches. Supports `--replace` to truncate projects and dependent rows before rewriting.

- **Inputs:** `generated/ships.ndjson.gz`
- **Outputs:** Postgres `projects` table
- **Usage:** `npx tsx pushToPostgres.ts [--replace]`

### `seedProcessedShipIds.ts`

Seeds `graph_metadata` key `ships_sync_processed_ids` with archive ship IDs that match existing DB projects so fetch does not double-count them. Uses the latest `projects.created_at` as the DB snapshot upper bound. Supports `--replace` to overwrite existing metadata.

- **Inputs:** `generated/ships.ndjson.gz`, Postgres `projects` table, Postgres `graph_metadata` table
- **Outputs:** Postgres `graph_metadata` `ships_sync_processed_ids` row
- **Usage:** `npx tsx seedProcessedShipIds.ts [--replace]`

### `fixUpdates.ts`

Recomputes the `ysws` JSONB values for existing projects by stacking hours per program from `generated/ships.ndjson.gz`, matching ships by record ID or `code_url`.

- **Inputs:** `generated/ships.ndjson.gz`, Postgres `projects` table
- **Outputs:** Updated Postgres `projects.ysws` values
- **Usage:** `npx tsx fixUpdates.ts [--dry-run]`

## Legacy Scripts

| File | Original Name | Description | Inputs | Outputs | Usage |
| --- | --- | --- | --- | --- | --- |
| `zzz_buildGraph.go` | `buildGraph.go` | Go implementation that builds the similarity graph from `embeddings.json` by comparing embedding vectors and keeping top neighbors. | `generated/embeddings.json` | `generated/graph.json` | `go run zzz_buildGraph.go [--threshold=...] [--max-neighbors=...]` |
| `zzz_buildGraph.ts` | `zzz_buildGraph.ts` | Earlier TypeScript implementation of graph construction from embeddings using worker threads. | `generated/embeddings.json` | `generated/graph.json` | `npx tsx zzz_buildGraph.ts` |
| `zzz_fetchData.ts` | `fetchData.ts` | Fetches YSWS entries from the Ships v1 API, deduplicates projects by `code_url` while summing hours, and writes `ysws_entries.json`. | Ships v1 `ysws_entries` API | `generated/ysws_entries.json` | `npx tsx zzz_fetchData.ts` |
| `zzz_fetchReadme.ts` | `zzz_fetchReadme.ts` | Legacy README fetcher/cleaner that removes HTML, markdown, and boilerplate words from fetched README content. | Project README URLs | Cleaned README text | Legacy helper; superseded by `zzz_generateReadmeDelta.ts` |
| `zzz_generateEmbeddings.ts` | `generateEmbeddings.ts` | Reads `readmes.json`, combines README and description text in batches, requests embeddings from the Hack Club AI API, and writes `embeddings.json`. | `generated/readmes.json`, `HACKCLUB_API_KEY` | `generated/embeddings.json` | `npx tsx zzz_generateEmbeddings.ts` |
| `zzz_generateReadmeDelta.ts` | `generateReadmeDelta.ts` | Reads a delta list of projects, fetches and cleans GitHub README content for entries with short descriptions, and writes the readme delta JSON. | `generated/readmes_delta` input / project list | `generated/readmes_delta.json` | `npx tsx zzz_generateReadmeDelta.ts [deltaPath] [outputPath]` |
| `zzz_generateRenderData.ts` | `generateRenderData.ts` | Legacy renderer that computes force-directed node positions and radii from `graph.json` and `ysws_entries.json` and writes `render-graph.json`. | `generated/graph.json`, `generated/ysws_entries.json` | `static/render-graph.json` | `npx tsx zzz_generateRenderData.ts` |
| `zzz_generateYswsDelta.ts` | `generateYswsDelta.ts` | Compares old and current YSWS entries JSON files and writes only newly added entries to a delta file. | `generated/ysws_entries_old.json`, `generated/ysws_entries.json` | `generated/ysws_entries_delta.json` | `npx tsx zzz_generateYswsDelta.ts [oldPath] [entriesPath] [deltaPath]` |
| `zzz_getAllYsws.ts` | `getAllYsws.ts` | Reads `ysws_entries.json` to collect every unique YSWS name and writes a color placeholder map to `all_ysws.json`. | `generated/ysws_entries.json` | `generated/all_ysws.json` | `npx tsx zzz_getAllYsws.ts` |
| `zzz_graphStats.ts` | `graphStats.ts` | Loads generated graph JSON, deduplicates edges, and computes node/edge statistics including average strength and min/max degree. | `generated/graph.json` | Console/log output or exported graph metadata | Load as a module or run with tsx/npx |
| `zzz_graphTrim.ts` | `graphTrim.ts` | Keeps only the top N strongest edges per node from `graph.json` and writes a trimmed graph file. | `generated/graph.json`, positive integer top-edge count argument | `generated/trimmed_graph_top_<N>.json` | `npx tsx zzz_graphTrim.ts <topN>` |
| `zzz_LegacyGenRender.ts` | `zzz_LegacyGenRender.ts` | Earlier render-data generation script for producing positioned graph render output; superseded by the layout pipeline and `zzz_renderCompression.ts`. | `generated/graph.json`, `generated/ysws_entries.json` | Legacy render JSON | `npx tsx zzz_LegacyGenRender.ts` |
| `zzz_mergeReadmes.ts` | `mergeReadmes.ts` | Merges a base `readmes.json` with `readmes_delta.json`, preferring non-empty delta description/readme values, and writes the combined file. | `generated/readmes.json`, `generated/readmes_delta.json` | `generated/readmes.json` | `npx tsx zzz_mergeReadmes.ts [basePath] [deltaPath] [outputPath]` |
| `zzz_neo4jLoader.ts` | `neo4jLoader.ts` | Loads generated render graph nodes and edges into a Neo4j database after clearing existing data. Requires `NEO4J_URI`, `NEO4J_USER`, and `NEO4J_PASSWORD`. | Generated render graph JSON, Neo4j connection env vars | Neo4j Project nodes and relationships | `npx tsx zzz_neo4jLoader.ts` |
| `zzz_renderCompression.ts` | `renderCompression.ts` | Converts legacy `render.json` into the compact `render.bin` binary format, with optional gzip and verification modes. | `generated/render.json` | `generated/render.bin`, `generated/render.bin.gz` (optional) | `npx tsx zzz_renderCompression.ts [--gzip] [--verify]` |

## Layout Pipeline

- **Directory:** `layout/`
- **Entrypoint:** `layout/main.ts`
- **Description:** Community-oriented hierarchical force-directed layout pipeline. Kept as a module directory rather than prefixed files because its modules are imported internally.
