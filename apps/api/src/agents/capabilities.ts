import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { tasks } from "@conflux/db";

/**
 * Task requirements and capability-aware pickup (docs/plans/multi-device-agents.md, slice 8).
 *
 * The vocabulary is the desktop's agent capability strings: what its tools require
 * (`apps/desktop/src-tauri/src/domains/agent/tools.rs`, `domains/mcp`) and what its agents
 * are granted (`domains/agent/repo.rs`). A task lists the ones doing it takes; `next-task`
 * offers an agent only tasks whose requirements are a subset of the capabilities its device
 * declared. An agent without declared capabilities (older desktops) matches every task.
 */
export const AGENT_CAPABILITIES = ["fs:read", "fs:write", "exec:run", "git:read", "git:write", "mcp:invoke"] as const;
export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

export const MAX_TASK_REQUIREMENTS = 8;
export const MAX_AGENT_CAPABILITIES = 16;

/**
 * A failed run's agent does not get that task again from `next-task` for this long, so
 * another capable agent takes it first (a model that cannot do it does not loop on it).
 * Explicit starts (Pick up) are not affected.
 */
export const FAILED_RETRY_COOLDOWN_MS = 10 * 60_000;

const known = new Set<string>(AGENT_CAPABILITIES);
const sortUnique = (values: readonly string[]) => [...new Set(values)].sort();

/** A task's requirement: known capabilities only (anything else is a 400), sorted, unique. */
export const requiredCapabilitiesSchema = z
  .array(z.enum(AGENT_CAPABILITIES))
  .max(MAX_TASK_REQUIREMENTS)
  .transform((v) => sortUnique(v));

/**
 * What a device declares for an agent. Well-formed strings are accepted (a desktop may know
 * capabilities this server does not, e.g. a newer build); only the known vocabulary is
 * stored, since only it can match a requirement. Sorted, unique.
 */
export const agentCapabilitiesSchema = z
  .array(z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_-]*:[a-z][a-z0-9_-]*$/, "must look like fs:write"))
  .max(MAX_AGENT_CAPABILITIES)
  .transform((v) => sortUnique(v.filter((c) => known.has(c))));

/** Requirements of `required` the agent lacks (none when it declared no capabilities). */
export function missingCapabilities(required: readonly string[], agentCapabilities: readonly string[] | null): string[] {
  if (agentCapabilities === null) return [];
  const has = new Set(agentCapabilities);
  return required.filter((c) => !has.has(c));
}

/** SQL: the task (row of `tasks` in the outer query) is something `agentId` can do. */
export function agentCanDo(agentId: string): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM agents ca
    WHERE ca.id = ${agentId} AND ca.capabilities IS NOT NULL AND NOT (${tasks.requiredCapabilities} <@ ca.capabilities))`;
}

/** SQL: `agentId` did not fail the task (outer `tasks` row) within FAILED_RETRY_COOLDOWN_MS. */
export function notFailedRecentlyBy(agentId: string, now = Date.now()): SQL {
  const since = new Date(now - FAILED_RETRY_COOLDOWN_MS).toISOString();
  return sql`NOT EXISTS (
    SELECT 1 FROM agent_runs fr
    WHERE fr.agent_id = ${agentId} AND fr.task_id = ${tasks.id} AND fr.status = 'failed'
      AND fr.ended_at > ${since}::timestamptz)`;
}
