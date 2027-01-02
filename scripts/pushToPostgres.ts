import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createReadStream, existsSync } from "fs";
import * as path from "path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { env, exit } from "node:process";
import * as schema from "@constellation/db";

loadEnv();
if (!env.DATABASE_URL) {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "scripts", ".env"),
    path.resolve(process.cwd(), "..", ".env"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    loadEnv({ path: candidate });
    if (env.DATABASE_URL) break;
  }
}

const SHIPS_FILE_PATH = [
  path.resolve(process.cwd(), "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "scripts", "..", "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "..", "generated", "ships.ndjson.gz"),
].find((candidate) => existsSync(candidate));

const pool = postgres(env.DATABASE_URL!, {
  onnotice: (notice) => {
    if (
      notice.code === "54000" &&
      notice.message === "word is too long to be indexed"
    ) {
      return;
    }
    console.log(notice);
  },
});
export const db = drizzle({ client: pool });

const PG_INSERT_BATCH_SIZE = 5000;
const REPLACE = process.argv.includes("--replace");

interface ShipsArchiveEntry {
  id: string;
  name: string | null;
  description: string | null;
  program: {
    id?: string | null;
    name?: string | null;
  } | null;
  code_url: string | null;
  canonical_code_url?: string | null;
  demo_url: string | null;
  archive?: {
    code_url?: string | null;
    demo_url?: string | null;
  } | null;
  author: {
    display_name: string | null;
    github_username: string | null;
  } | null;
  country: {
    name: string | null;
  } | null;
  hours: number | string | null;
  approved_at: string | null;
  created_at: string | null;
  updated_at?: string | null;
}

interface AggregatedProject {
  recordId: string;
  name: string;
  description: string;
  codeUrl: string;
  demoUrl: string;
  creator: string;
  country: string;
  createdAt: Date;
  stacks: Map<string, number>;
  representativeTime: number;
}

const deriveNameFromUrl = (codeUrl: string, fallback: string): string => {
  try {
    const parsed = new URL(codeUrl);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    return segment || parsed.hostname || fallback;
  } catch {
    const parts = codeUrl.split("/").filter(Boolean);
    return parts[parts.length - 1] || fallback;
  }
};

const parseShipTimestamp = (ship: ShipsArchiveEntry): number => {
  const raw = ship.approved_at ?? ship.created_at;
  const time = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(time) ? time : Date.now();
};

const roundHours = (hours: number): number => Math.round(hours * 10) / 10;

const stackToYsws = (stacks: Map<string, number>): Record<string, number> => {
  const ysws: Record<string, number> = {};
  for (const program of [...stacks.keys()].sort((a, b) => a.localeCompare(b))) {
    ysws[program] = roundHours(stacks.get(program)!);
  }
  return ysws;
};

const buildProjectMetadata = (
  ship: ShipsArchiveEntry,
  codeUrl: string,
  createdAt: Date
) => ({
  recordId: ship.id,
  name:
    ship.name?.trim() ||
    deriveNameFromUrl(codeUrl, ship.id) ||
    ship.id,
  description: ship.description ?? "",
  codeUrl,
  demoUrl: ship.demo_url ?? ship.archive?.demo_url ?? "",
  creator: ship.author?.display_name ?? ship.author?.github_username ?? "",
  country: ship.country?.name ?? "",
  createdAt,
});

const main = async () => {
  if (!env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    exit(1);
  }
  if (!SHIPS_FILE_PATH) {
    console.error("Could not find generated/ships.ndjson.gz");
    exit(1);
  }

  console.log(`Reading ${path.basename(SHIPS_FILE_PATH)} archive...`);
  const projectMap = new Map<string, AggregatedProject>();
  let totalShips = 0;
  let skippedNoUrl = 0;
  let skippedInvalidHours = 0;

  const shipsLines = createInterface({
    input: createReadStream(SHIPS_FILE_PATH).pipe(createGunzip()),
    crlfDelay: Infinity,
  });

  for await (const line of shipsLines) {
    if (!line.trim()) continue;
    totalShips++;

    const ship = JSON.parse(line) as ShipsArchiveEntry;
    if (typeof ship.id !== "string" || ship.id.length === 0) continue;

    const codeUrl = ship.code_url?.trim() ?? "";
    if (!codeUrl) {
      skippedNoUrl++;
      continue;
    }

    const timestamp = parseShipTimestamp(ship);
    const createdAt = new Date(timestamp);
    const metadata = buildProjectMetadata(ship, codeUrl, createdAt);

    let project = projectMap.get(codeUrl);
    if (!project) {
      project = {
        ...metadata,
        stacks: new Map<string, number>(),
        representativeTime: timestamp,
      };
      projectMap.set(codeUrl, project);
    } else if (timestamp >= project.representativeTime) {
      // Match fetch's newest-first stacking: newest ship provides project metadata
      Object.assign(project, metadata);
      project.representativeTime = timestamp;
    }

    // Stack every ship's hours into its program, matching fixUpdates.ts
    const programName = ship.program?.name;
    if (!programName) {
      skippedInvalidHours++;
      continue;
    }
    if (ship.hours === null || ship.hours === undefined) {
      skippedInvalidHours++;
      continue;
    }
    const hours = Number(ship.hours);
    if (!Number.isFinite(hours)) {
      skippedInvalidHours++;
      continue;
    }
    project.stacks.set(programName, (project.stacks.get(programName) ?? 0) + hours);
  }

  const projectsToInsert = [...projectMap.values()].map((project) => ({
    recordId: project.recordId,
    name: project.name,
    description: project.description,
    codeUrl: project.codeUrl,
    ysws: stackToYsws(project.stacks),
    demoUrl: project.demoUrl,
    creator: project.creator,
    country: project.country,
    createdAt: project.createdAt,
  }));

  console.log(
    `Parsed ${totalShips} ships -> ${projectsToInsert.length} unique projects ` +
      `(skipped ${skippedNoUrl} ships without code_url, ${skippedInvalidHours} ship contributions with missing/invalid program or hours)`
  );

  if (REPLACE) {
    console.log("--replace set: clearing existing projects data...");
    await pool`
      TRUNCATE TABLE projects RESTART IDENTITY CASCADE
    `;
    console.log("Cleared projects (and cascaded embeddings/graph rows).");
  }

  console.log("Inserting projects into Postgres...");
  const totalBatches = Math.ceil(projectsToInsert.length / PG_INSERT_BATCH_SIZE);
  for (let i = 0; i < projectsToInsert.length; i += PG_INSERT_BATCH_SIZE) {
    const batch = projectsToInsert.slice(i, i + PG_INSERT_BATCH_SIZE);
    const batchNumber = Math.floor(i / PG_INSERT_BATCH_SIZE) + 1;
    console.log(
      `Inserting batch ${batchNumber}/${totalBatches} (${batch.length} projects)...`
    );
    await db
      .insert(schema.projects)
      .values(batch)
      .onConflictDoNothing()
      .execute();
    console.log(`Batch ${batchNumber}/${totalBatches} inserted successfully.`);
  }

  console.log(`Done. Inserted up to ${projectsToInsert.length} projects from archive.`);
};

main()
  .catch((error) => {
    console.error("Failed to push data to Postgres:", error);
    exit(1);
  })
  .finally(async () => {
    await pool.end();
  });
