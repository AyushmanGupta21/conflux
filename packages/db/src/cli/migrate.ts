import { LOCAL_DEV_ENV } from "@conflux/config";
import { runMigrations } from "../migrate";

const url = process.env["DATABASE_OWNER_URL"] ?? (process.env["NODE_ENV"] === "production" ? undefined : LOCAL_DEV_ENV["DATABASE_OWNER_URL"]);
if (!url) {
  console.error("DATABASE_OWNER_URL is required.");
  process.exit(1);
}
const applied = await runMigrations(url);
console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
