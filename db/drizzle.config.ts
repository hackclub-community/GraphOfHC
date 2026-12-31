import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./drizzle",
  schema: "./schema.js",
  dialect: "postgresql", // 'postgresql' | 'mysql' | 'sqlite' | 'turso' | 'singlestore' | 'mssql' | 'cockroachdb'
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
