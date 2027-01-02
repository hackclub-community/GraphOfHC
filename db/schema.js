import { integer,real, index, uniqueIndex, pgTable, varchar,timestamp, jsonb, boolean,check, halfvec } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
export const projectSearchVector = (table) => sql`(
  setweight(to_tsvector('english', coalesce(${table.name}, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(${table.creator}, '')), 'B') ||
  setweight(to_tsvector('english', coalesce(${table.description}, '')), 'C')
)`;

export const projects = pgTable(
  "projects",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity().notNull(),
    recordId: varchar("rec_id").notNull().unique(),
    name: varchar("name").notNull(),
    description: varchar("description").notNull(),
    codeUrl: varchar("code_url").notNull(),
    ysws: jsonb("ysws").notNull(), // In format {"ysws": hrs}
    demoUrl: varchar("demo_url").notNull(),
    embeddingsGenerated: boolean("embeddings_generated").notNull().default(false),
    graphed: boolean("graphed").notNull().default(false),
    rendered: boolean("rendered").notNull().default(false),
    creator: varchar("creator").notNull(),
    country: varchar("country").notNull(),
    createdAt: timestamp("created_at", {}).notNull(),
  },
  (table) => [
    index("projects_search_idx").using(
      "gin",
      sql`(
        setweight(to_tsvector('english', coalesce(${table.name}, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(${table.creator}, '')), 'B') ||
        setweight(to_tsvector('english', coalesce(${table.description}, '')), 'C')
      )`
    ),
    index("projects_name_creator_trgm_idx").using(
      "gin",
      sql`(${table.name} || ' ' || ${table.creator}) gin_trgm_ops`
    ),
    // code_url can be very long (e.g. encoded Strudel programs), so index its hash
    // instead of the raw value to stay within Postgres's btree size limit.
    uniqueIndex("projects_code_url_hash_unique").on(sql`md5(${table.codeUrl})`),
  ]
);
export const embeddings = pgTable("embeddings", {
    id: integer("id").notNull().primaryKey().references(() => projects.id, { onDelete: "cascade" }), //Points to project table, Deletes ones the original is deleted
    embeddings: halfvec("embeddings", { dimensions: 1024 }).notNull() //MRL with pplx-embed-4b, switch to 2048 once hack club sponsors
})
export const graph = pgTable("graph",{
    nodeId: integer("node_id").notNull().primaryKey().references(() => projects.id, { onDelete: "cascade" }), //Points to project table, Deletes ones the original is deleted
    neighbors: integer("neighbors").array().notNull(), //Max 60
    weights: real("weights").array().notNull() //Max 60

},
(table) => [
    check("neighbors_weights_length_check", sql`array_length(${table.neighbors}, 1) = array_length(${table.weights}, 1)`),
    check("neighbors_length_check", sql`array_length(${table.neighbors}, 1) <= 60`),
    //Weight lenght is inferred duh
])
export const graphMetadata = pgTable("graph_metadata",{
    key: varchar("key").notNull().primaryKey(),
    value: jsonb("value")
})
export const logs = pgTable("logs",{
  timestamp: timestamp("timestamp", {}).notNull().primaryKey().defaultNow(),
  message: varchar("message").notNull()
})