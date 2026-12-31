import 'dotenv/config';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createReadStream, readFileSync } from 'fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { env, exit } from 'node:process';
import * as schema from "@constellation/db";
const pool = postgres(env.DATABASE_URL!, {
  
  onnotice: (notice) => {
    if (notice.code === "54000" && notice.message === "word is too long to be indexed") return;
    console.log(notice);
  },
});
export const db = drizzle({ client: pool });

const YSWS_FILE_PATH = "../generated/ysws_entries.json";
const SHIPS_FILE_PATH = "../generated/ships.ndjson.gz";
const PG_INSERT_BATCH_SIZE = 5000;
interface YswsEntry {
  id: number;
  ysws: string;
  code_url: string | null;
  description: string;
  demo_url: string;
  hours: string;
  name: string;
}

interface ShipsArchiveEntry {
  id: string;
  code_url: string | null;
  author: {
    display_name: string | null;
    github_username: string | null;
  } | null;
  country: {
    name: string;
  } | null;
  approved_at: string | null;
  created_at: string | null;
}

interface ShipData {
  creator: string;
  country: string;
  createdAt: string;
}

const main = async () => {
  let yswsEntries: YswsEntry[] = [];
  console.log("Reading ysws_entries.json file...");
  try {
    const data = readFileSync(YSWS_FILE_PATH, 'utf-8');
    yswsEntries = JSON.parse(data);
  } catch (error) {
    console.error("Error reading or parsing the JSON file:", error);
    exit(1);
  }
  console.log("YSWS Entries parsed successfully");

  console.log("Reading ships.ndjson.gz archive...");
  const shipsById = new Map<string, ShipData>();
  const shipsByUrl = new Map<string, ShipData>();
  const entriesById = new Set(yswsEntries.map((entry) => String(entry.id)));
  const entriesByUrl = new Set(
    yswsEntries
      .map((entry) => entry.code_url?.trim())
      .filter((url): url is string => Boolean(url))
  );

  const shipsLines = createInterface({
    input: createReadStream(SHIPS_FILE_PATH).pipe(createGunzip()),
    crlfDelay: Infinity,
  });

  for await (const line of shipsLines) {
    if (!line.trim()) continue;

    const ship = JSON.parse(line) as ShipsArchiveEntry;
    const url = ship.code_url?.trim() ?? "";
    const matchesById = entriesById.has(ship.id);
    const matchesByUrl = Boolean(url) && entriesByUrl.has(url);
    if (!matchesById && !matchesByUrl) continue;

    const shipData: ShipData = {
      creator: ship.author?.display_name ?? ship.author?.github_username ?? "",
      country: ship.country?.name ?? "",
      createdAt: ship.approved_at ?? ship.created_at ?? "",
    };

    if (matchesById && !shipsById.has(ship.id)) {
      shipsById.set(ship.id, shipData);
    }
    if (matchesByUrl && !shipsByUrl.has(url)) {
      shipsByUrl.set(url, shipData);
    }
  }

  console.log(`Ships archive loaded: ${shipsById.size} matched by id, ${shipsByUrl.size} matched by code URL`);
  console.log("Inserting data into Postgres...");
  //Batch insert into Postgres 
  for (let i = 0; i < yswsEntries.length; i += PG_INSERT_BATCH_SIZE) {
    const data = yswsEntries.slice(i, i + PG_INSERT_BATCH_SIZE)
    let dataToInsert = []
    /* id: integer("id").primaryKey().generatedAlwaysAsIdentity().notNull(),
    recordId: varchar("rec_id").notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    description: varchar("description").notNull(),
    codeUrl: varchar("code_url").notNull().unique(),
    ysws: jsonb("ysws").notNull(), // In format {"ysws": hrs}
    demoUrl: varchar("demo_url").notNull(),
    embeddingsGenerated: boolean("embeddings_generated").notNull().default(false),
    graphed: boolean("graphed").notNull().default(false),
    rendered: boolean("rendered").notNull().default(false),
    creator: varchar("creator").notNull(),
    country: varchar("country").notNull(),
    createdAt: timestamp("created_at").notNull(), */
    console.log(`Inserting batch ${Math.floor(i / PG_INSERT_BATCH_SIZE) + 1} of ${Math.ceil(yswsEntries.length / PG_INSERT_BATCH_SIZE)} into Postgres...`)
    for (const entry of data) {
      const shipData =
        shipsById.get(String(entry.id)) ??
        shipsByUrl.get(entry.code_url?.trim() ?? "");
      const pgEntry = {
        recordId: String(entry.id),
        name: entry.name,
        ysws: { [entry.ysws]: entry.hours },
        codeUrl: entry.code_url ?? "",
        description: entry.description,
        demoUrl: entry.demo_url,
        creator: shipData?.creator ?? "",
        country: shipData?.country ?? "",
        createdAt: new Date(shipData?.createdAt || Date.now())
      }
      dataToInsert.push(pgEntry)
    }
    await db.insert(schema.projects).values(dataToInsert).onConflictDoNothing().execute();
    console.log(`Batch ${Math.floor(i / PG_INSERT_BATCH_SIZE) + 1} inserted successfully.`);
  }
}

main().catch((error) => {
  console.error("Failed to push data to Postgres:", error);
  exit(1);
});