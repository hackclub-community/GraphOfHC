import postgres from "postgres";
import {drizzle} from "drizzle-orm/postgres-js";
import "dotenv/config";
import {env} from "process";
const sql = postgres(env.DATABASE_URL as string, {
  ssl: "require",
});

export const db = drizzle(sql);