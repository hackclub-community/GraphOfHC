import { main } from "./fetch.ts";

main().catch((error) => {
  console.error("Failed to fetch and upsert projects:", error);
  process.exit(1);
}).then(() => {
  console.log("Fetch and upsert completed successfully.");
  process.exit(0);
});
