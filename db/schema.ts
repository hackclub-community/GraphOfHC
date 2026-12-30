import { integer,real, index, pgTable, varchar, jsonb, boolean,check, halfvec } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
export const projectSearchVector = (table: typeof projects) => sql`(
  setweight(to_tsvector('english', coalesce(${table.name}, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(${table.creator}, '')), 'B') ||
  setweight(to_tsvector('english', coalesce(${table.description}, '')), 'C')
)`;

export const projects = pgTable(
  "projects",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity().notNull(),
    recordId: varchar("rec_id").notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    description: varchar("description").notNull(),
    codeUrl: varchar("code_url").notNull().unique(),
    ysws: jsonb("ysws").notNull(), // In format {"ysws": hrs}
    demoUrl: varchar("demo_url").notNull(),
    embeddingsGenerated: boolean("embeddings_generated").notNull().default(false),
    graphed: boolean("graphed").notNull().default(false),
    creator: varchar("creator").notNull(),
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