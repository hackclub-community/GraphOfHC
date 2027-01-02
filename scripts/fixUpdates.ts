import { config as loadEnv } from "dotenv";
import postgres from "postgres";
import { createReadStream, existsSync } from "fs";
import * as path from "path";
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

const SHIPS_FILE_PATH = [
  path.resolve(process.cwd(), "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "scripts", "..", "generated", "ships.ndjson.gz"),
  path.resolve(process.cwd(), "..", "generated", "ships.ndjson.gz"),
].find((candidate) => existsSync(candidate));

// Keep each UPDATE statement comfortably below Postgres parameter/message limits.
const UPDATE_BATCH_SIZE = 6000;
const DRY_RUN = process.argv.includes("--dry-run");

interface DbRow {
  id: number;
  rec_id: string;
  code_url: string | null;
  ysws: unknown;
}

interface ShipRecord {
  id: string;
  code_url: string | null;
  program: { name?: string | null } | null;
  hours: number | string | null;
}

const RETRYABLE_CODES = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableError = (error: any): boolean => {
  const codes = [error?.code, error?.cause?.code];
  if (codes.some((code) => typeof code === "string" && RETRYABLE_CODES.has(code))) {
    return true;
  }
  return codes.some(
    (code) => typeof code === "string" && code.includes("ERR_SSL_DECRYPTION")
  );
};

const withRetry = async <T>(
  label: string,
  operation: () => Promise<T>,
  attempts = 5
): Promise<T> => {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error: any) {
      if (attempt === attempts || !isRetryableError(error)) throw error;
      const delay = Math.min(10_000, 1000 * 2 ** (attempt - 1));
      console.warn(
        `${label} failed (attempt ${attempt}/${attempts}): ${error?.code ?? error?.message}. Retrying in ${delay}ms...`
      );
      await sleep(delay);
    }
  }
  throw new Error(`${label} failed unexpectedly`);
};

const normalizeYsws = (value: unknown): Record<string, number> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const num = Number(raw);
    result[key] = Number.isFinite(num) ? num : (raw as number);
  }
  return result;
};

const sameYsws = (current: Record<string, number>, next: Record<string, number>) => {
  const currentKeys = Object.keys(current).sort();
  const nextKeys = Object.keys(next).sort();
  if (currentKeys.length !== nextKeys.length) return false;
  return currentKeys.every(
    (key, index) => key === nextKeys[index] && Object.is(current[key], next[key])
  );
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

  // Prisma's pooled endpoint runs through PgBouncer, so avoid server-side
  // prepared statements and retry transient TLS/connection drops.
  const sql = postgres(env.DATABASE_URL, {
    max: 2,
    prepare: false,
    connect_timeout: 30,
  });
  try {
    console.log("Reading all projects from Postgres (single query)...");
    const rows = (await withRetry(
      "Initial project read",
      () => sql`
        SELECT id, rec_id, code_url, ysws
        FROM projects
      `
    )) as DbRow[];
    console.log(`Loaded ${rows.length} projects`);

    const rowByRecId = new Map<string, DbRow>();
    const rowsByCodeUrl = new Map<string, DbRow[]>();
    for (const row of rows) {
      if (row.rec_id) rowByRecId.set(row.rec_id, row);
      if (row.code_url) {
        const existing = rowsByCodeUrl.get(row.code_url);
        if (existing) existing.push(row);
        else rowsByCodeUrl.set(row.code_url, [row]);
      }
    }

    console.log(`Reading ${path.basename(SHIPS_FILE_PATH)}...`);
    const stackedByRowId = new Map<number, Map<string, number>>();
    const lines = createInterface({
      input: createReadStream(SHIPS_FILE_PATH).pipe(createGunzip()),
      crlfDelay: Infinity,
    });

    let shipCount = 0;
    let matchedShipCount = 0;
    for await (const line of lines) {
      if (!line.trim()) continue;
      const ship = JSON.parse(line) as ShipRecord;
      shipCount++;

      let targets: DbRow[] | undefined;
      const byRecId = rowByRecId.get(ship.id);
      if (byRecId) {
        targets = [byRecId];
      } else if (typeof ship.code_url === "string" && ship.code_url.length > 0) {
        targets = rowsByCodeUrl.get(ship.code_url);
      }
      if (!targets || targets.length === 0) continue;

      const programName = ship.program?.name;
      if (!programName) continue;
      if (ship.hours === null || ship.hours === undefined) continue;
      const hours = Number(ship.hours);
      if (!Number.isFinite(hours)) continue;

      matchedShipCount++;
      for (const row of targets) {
        let programs = stackedByRowId.get(row.id);
        if (!programs) {
          programs = new Map<string, number>();
          stackedByRowId.set(row.id, programs);
        }
        programs.set(programName, (programs.get(programName) ?? 0) + hours);
      }
    }

    console.log(
      `Loaded ${shipCount} ships, matched ${matchedShipCount} ships to ${stackedByRowId.size} projects`
    );

    const updates: Array<{ id: number; ysws: Record<string, number> }> = [];
    let unchangedCount = 0;
    let unmatchedProjectCount = 0;

    for (const row of rows) {
      const programs = stackedByRowId.get(row.id);
      if (!programs || programs.size === 0) {
        unmatchedProjectCount++;
        continue;
      }

      const next: Record<string, number> = {};
      for (const program of [...programs.keys()].sort((a, b) => a.localeCompare(b))) {
        next[program] = programs.get(program)!;
      }

      const current = normalizeYsws(row.ysws);
      if (sameYsws(current, next)) {
        unchangedCount++;
        continue;
      }
      updates.push({ id: row.id, ysws: next });
    }

    console.log(
      `Projects to update: ${updates.length}, already up to date: ${unchangedCount}, no matching ships: ${unmatchedProjectCount}`
    );
    if (updates.length > 0) {
      console.log("Sample updates:");
      for (const update of updates.slice(0, 5)) {
        const oldRow = rows.find((row) => row.id === update.id);
        console.log(
          `  #${update.id} (${oldRow?.rec_id ?? "unknown"}): ${JSON.stringify(oldRow?.ysws)} -> ${JSON.stringify(update.ysws)}`
        );
      }
    }

    if (DRY_RUN) {
      console.log("Dry run enabled; no batches were written.");
      return;
    }

    if (updates.length === 0) {
      console.log("Nothing to update.");
      return;
    }

    const batchCount = Math.ceil(updates.length / UPDATE_BATCH_SIZE);
    for (let i = 0; i < updates.length; i += UPDATE_BATCH_SIZE) {
      const batch = updates.slice(i, i + UPDATE_BATCH_SIZE);
      const batchNumber = Math.floor(i / UPDATE_BATCH_SIZE) + 1;
      console.log(
        `Updating batch ${batchNumber}/${batchCount} (${batch.length} projects)...`
      );
      await withRetry(`Batch ${batchNumber}`, () => sql`
        UPDATE projects AS p
        SET ysws = data.ysws
        FROM jsonb_to_recordset(${batch}::jsonb) AS data(id integer, ysws jsonb)
        WHERE p.id = data.id
      `);
    }
    console.log(`Updated ${updates.length} projects in ${batchCount} batches.`);
  } finally {
    await sql.end();
  }
};

main().catch((error) => {
  console.error("Failed to fix updated ships:", error);
  exit(1);
});
