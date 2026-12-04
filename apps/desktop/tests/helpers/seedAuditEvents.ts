import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface SeedEvent {
  category: string;
  action: string;
  actor: { type: string; id: string; name: string };
  status: string;
  resourceId: string;
  resourceType: string;
  metadata: Record<string, unknown>;
}

/** One event per audit category (TASK-AUDIT-002..009). */
const events: SeedEvent[] = [
  {
    category: "auth",
    action: "auth.token_minted",
    actor: { type: "system", id: "auth_service", name: "System Auth" },
    status: "success",
    resourceId: "tok_service_abc",
    resourceType: "token",
    metadata: { role: "agent", expires: "24h" },
  },
  {
    category: "policy",
    action: "policy.branch_protection_updated",
    actor: { type: "user", id: "usr_alice", name: "Alice Security" },
    status: "success",
    resourceId: "main",
    resourceType: "branch",
    metadata: { requireReviewers: 2, enforceAdmins: true },
  },
  {
    category: "approval",
    action: "approval.approved",
    actor: { type: "user", id: "usr_bob", name: "Bob Lead" },
    status: "success",
    resourceId: "appr_gate_prod_101",
    resourceType: "approval",
    metadata: { environment: "production" },
  },
  {
    category: "tool",
    action: "tool.invoked",
    actor: { type: "agent", id: "agent_runner_1", name: "Lead Agent" },
    status: "success",
    resourceId: "mcp_github_create_pr",
    resourceType: "tool",
    metadata: { durationMs: 245, params: { repo: "conflux" } },
  },
  {
    category: "git",
    action: "git.push_succeeded",
    actor: { type: "user", id: "usr_alice", name: "Alice Developer" },
    status: "success",
    resourceId: "commit-sha-987654321",
    resourceType: "commit",
    metadata: { branch: "main", remote: "origin" },
  },
  {
    category: "deployment",
    action: "deployment.promoted",
    actor: { type: "user", id: "usr_alice", name: "Alice Lead" },
    status: "success",
    resourceId: "dep_prod_release_v2",
    resourceType: "deployment",
    metadata: { targetEnvironment: "production", version: "v2.0.0" },
  },
  {
    category: "secret",
    action: "secret.credential_stored",
    actor: { type: "user", id: "usr_admin", name: "Admin" },
    status: "success",
    resourceId: "AWS_PROD_ACCESS_KEY",
    resourceType: "credential",
    metadata: { provider: "aws", encrypted: true },
  },
  {
    category: "agent",
    action: "agent.checkpointed",
    actor: { type: "agent", id: "agent_runner_1", name: "Lead Agent" },
    status: "success",
    resourceId: "chk_step_42",
    resourceType: "checkpoint",
    metadata: { stepIndex: 42, tokensUsed: 12500 },
  },
];

/** The app's audit chain hash: SHA-256 over the `::`-joined fields (TASK-AUDIT-001). */
function chainHash(
  prevHash: string | null,
  eventId: string,
  workspaceId: string,
  event: SeedEvent,
  metadataJson: string,
  timestamp: number,
): string {
  const payload = [
    prevHash ?? "GENESIS",
    eventId,
    workspaceId,
    event.category,
    event.action,
    `${event.actor.type}:${event.actor.id}`,
    event.status,
    metadataJson,
    timestamp.toString(),
  ].join("::");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Writes eight hash-chained audit events (one per category) into a profile database that
 * `seedWorkspaceInDb` has already created, before the app starts. Uses Node's built-in
 * `node:sqlite`. Without `workspaceId`, the profile's first workspace is used.
 */
export async function seedAuditEventsInDb(userDataDir: string, workspaceId?: string): Promise<void> {
  const db = new DatabaseSync(join(userDataDir, "db", "conflux.sqlite"));
  try {
    const firstWorkspace = () =>
      (db.prepare("SELECT workspace_id FROM project_workspaces LIMIT 1").get() as { workspace_id?: string } | undefined)
        ?.workspace_id;
    const wsId: string = workspaceId || firstWorkspace() || "ws-audit-e2e";

    // Same shape as the app's audit_events migration.
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES project_workspaces(workspace_id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT,
        status TEXT NOT NULL,
        resource_id TEXT,
        resource_type TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        hash TEXT NOT NULL,
        prev_hash TEXT,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS audit_events_workspace_time_idx ON audit_events (workspace_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS audit_events_category_time_idx ON audit_events (workspace_id, category, timestamp DESC);
      CREATE INDEX IF NOT EXISTS audit_events_action_idx ON audit_events (workspace_id, action);
      CREATE INDEX IF NOT EXISTS audit_events_actor_idx ON audit_events (workspace_id, actor_type, actor_id);
    `);

    const insert = db.prepare(
      `INSERT INTO audit_events
         (event_id, workspace_id, category, action, actor_type, actor_id, actor_name, status, resource_id, resource_type, metadata_json, hash, prev_hash, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let prevHash: string | null = null;
    const baseTimestamp = Date.now() - 60_000;
    events.forEach((event, i) => {
      const eventId = randomUUID();
      const timestamp = baseTimestamp + i * 5000;
      const metadataJson = JSON.stringify(event.metadata);
      const hash = chainHash(prevHash, eventId, wsId, event, metadataJson, timestamp);
      insert.run(
        eventId,
        wsId,
        event.category,
        event.action,
        event.actor.type,
        event.actor.id,
        event.actor.name,
        event.status,
        event.resourceId,
        event.resourceType,
        metadataJson,
        hash,
        prevHash,
        timestamp,
      );
      prevHash = hash;
    });
  } finally {
    db.close();
  }
}
