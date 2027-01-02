import { main } from "./fetch.ts";

main().catch((error) => {
  console.error("Failed to fetch and upsert projects:", error);
  process.exit(1);
});
