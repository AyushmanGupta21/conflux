import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const migrationsDir = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "src-tauri", "migrations");

/**
 * Pre-populates a profile's database as if the app had already opened `localPath` once, so
 * E2E tests can exercise workspace restoration without the native folder picker.
 *
 * It applies the app's real first migration (`src-tauri/migrations/0001_init.sql`), records
 * it in `_migrations`, and inserts the workspace; the app applies every later migration on
 * start-up exactly as it would for a real profile. Uses Node's built-in `node:sqlite`.
 */
export async function seedWorkspaceInDb(
  userDataDir: string,
  input: { localPath: string; workspaceName: string; gitRoot: string | null },
): Promise<void> {
  const dbDir = join(userDataDir, "db");
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, "conflux.sqlite"));
  try {
    db.exec(readFileSync(join(migrationsDir, "0001_init.sql"), "utf8"));
    db.exec("CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);");
    const now = Date.now();
    const projectId = randomUUID();
    // The app stores canonical paths; seed the same form so it finds this row on restore.
    const localPath = realpathSync.native(input.localPath);
    db.prepare("INSERT INTO _migrations (id, applied_at) VALUES ('0001_init', ?)").run(now);
    db.prepare("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES (?, 'local', ?, ?)").run(
      projectId,
      input.workspaceName,
      now,
    );
    db.prepare(
      `INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, git_root, created_at, last_opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), projectId, localPath, input.workspaceName, input.gitRoot, now, now);
  } finally {
    db.close();
  }
}
