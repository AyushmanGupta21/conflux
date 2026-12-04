import pg from "pg";
import { runMigrations } from "./migrate";

/** Connection strings for the integration database (infra/compose, database `conflux_test`). */
export const TEST_OWNER_URL =
  process.env["CONFLUX_TEST_DATABASE_OWNER_URL"] ?? "postgres://conflux_owner:conflux_owner_dev@127.0.0.1:5432/conflux_test";
export const TEST_APP_URL =
  process.env["CONFLUX_TEST_DATABASE_URL"] ?? "postgres://conflux_app:conflux_app_dev@127.0.0.1:5432/conflux_test";

/** Drops and recreates the public schema, then applies all migrations. Test databases only. */
export async function resetTestDatabase(ownerUrl = TEST_OWNER_URL): Promise<void> {
  if (!/\/conflux_test(\?|$)/.test(ownerUrl)) throw new Error("resetTestDatabase only runs against conflux_test");
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  } finally {
    await client.end();
  }
  await runMigrations(ownerUrl);
}
