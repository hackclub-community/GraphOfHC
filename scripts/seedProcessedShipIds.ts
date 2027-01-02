import { config as loadEnv } from "dotenv";
import postgres from "postgres";
import { createReadStream, existsSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { env, exit } from "node:process";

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

// Must match datagen/src/fetch.ts
const SHIPS_LAST_X_MONTHS = 2;
const SHIPS_SYNC_METADATA_KEY = "ships_sync_processed_ids";

const SHIPS_FILE_PATH = [
  path.resolve(process.cwd(), "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "scripts", "..", "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "..", "generated", "ships.ndjson.gz"),
].find((candidate) => existsSync(candidate));

interface ArchiveShip {
  id?: string;
  code_url?: string | null;
  approved_at?: string | null;
  created_at?: string | null;
}

interface DbProjectRow {
  rec_id: string;
  code_url: string | null;
}

const calculateDate = () => {
  const currentDate = new Date();
  const dateXMonthsAgo = new Date(
    currentDate.setMonth(currentDate.getMonth() - SHIPS_LAST_X_MONTHS)
  );
  return dateXMonthsAgo.toISOString().split("T")[0];
};

const normalizeStoredIds = (value: unknown): string[] => {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((id): id is string => typeof id === "string");
};

const main = async () => {
  if (!env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    exit(1);
  }
  if (!SHIPS_FILE_PATH) {
    console.error("Could not find generated/ships.ndjson.gz");
    exit(1);
  }

  const replaceExisting = process.argv.slice(2).includes("--replace");

  const sql = postgres(env.DATABASE_URL, {
    max: 2,
    prepare: false,
    connect_timeout: 30,
  });
  try {
    const snapshotRows = (await sql`
      SELECT to_char(MAX(created_at), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS latest_created_at
      FROM projects
    `) as Array<{ latest_created_at: string | null }>;
    const latestCreatedAt = snapshotRows[0]?.latest_created_at;
    if (!latestCreatedAt) {
      throw new Error("Could not determine latest project created_at from database");
    }
    const snapshotMs = Date.parse(latestCreatedAt);
    if (!Number.isFinite(snapshotMs)) {
      throw new Error(`Invalid latest project created_at: ${latestCreatedAt}`);
    }

    const cutoffDate = calculateDate();
    const cutoffMs = Date.parse(`${cutoffDate}T00:00:00Z`);
    const recentShips: Array<{ id: string; codeUrl: string }> = [];
    let totalShips = 0;

    console.log(
      `DB snapshot from latest project.createdAt: ${latestCreatedAt}`
    );
    console.log(
      `Reading ${path.basename(SHIPS_FILE_PATH)} (ships from ${cutoffDate} through ${latestCreatedAt})...`
    );
    const lines = createInterface({
      input: createReadStream(SHIPS_FILE_PATH).pipe(createGunzip()),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!line.trim()) continue;
      totalShips++;
      const ship = JSON.parse(line) as ArchiveShip;
      if (typeof ship.id !== "string" || ship.id.length === 0) continue;

      const approvedAt = ship.approved_at ?? ship.created_at;
      if (!approvedAt) continue;
      const approvedMs = Date.parse(approvedAt);
      if (!Number.isFinite(approvedMs)) continue;
      if (approvedMs < cutoffMs || approvedMs > snapshotMs) continue;
      recentShips.push({
        id: ship.id,
        codeUrl: (ship.code_url ?? "").trim(),
      });
    }

    console.log(
      `Found ${recentShips.length} ships in the current window (${cutoffDate} to ${latestCreatedAt}) out of ${totalShips} archive ships`
    );

    const rows = (await sql`
      SELECT rec_id, code_url
      FROM projects
    `) as DbProjectRow[];

    const dbRecIds = new Set<string>();
    const dbCodeUrls = new Set<string>();
    for (const row of rows) {
      if (row.rec_id) dbRecIds.add(row.rec_id);
      if (row.code_url) dbCodeUrls.add(row.code_url);
    }

    const matchedIds = new Set<string>();
    for (const ship of recentShips) {
      if (dbRecIds.has(ship.id) || (ship.codeUrl && dbCodeUrls.has(ship.codeUrl))) {
        matchedIds.add(ship.id);
      }
    }

    const existingRows = (await sql`
      SELECT value
      FROM graph_metadata
      WHERE key = ${SHIPS_SYNC_METADATA_KEY}
    `) as Array<{ value: unknown }>;
    const existingIds = replaceExisting
      ? []
      : normalizeStoredIds(existingRows[0]?.value);
    const mergedIds = [...new Set([...existingIds, ...matchedIds])];

    await sql`
      INSERT INTO graph_metadata (key, value)
      VALUES (${SHIPS_SYNC_METADATA_KEY}, ${JSON.stringify(mergedIds)}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;

    console.log(
      `Seeded ${matchedIds.size} matched ship IDs from the current window ` +
        `(${recentShips.length - matchedIds.size} archive ships had no matching DB project). ` +
        `Total IDs stored: ${mergedIds.length}` +
        `${replaceExisting ? " (replaced existing metadata)" : ""}`
    );
  } finally {
    await sql.end();
  }
};

main().catch((error) => {
  console.error("Failed to seed processed ship IDs:", error);
  exit(1);
});
