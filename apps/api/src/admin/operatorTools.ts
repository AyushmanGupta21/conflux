import { and, eq, sql } from "drizzle-orm";
import { agentRuns, agents, auditLogs, isId, newId, projects, userIdentities, users, withTenantTx, type Database, type Tx } from "@conflux/db";
import { handOff } from "../agents/agentRoutes";
import { withDeferredEvents } from "../events/eventStore";

/**
 * Operator tools (launch-checklist.md C9; runbook.md 2.4; workos-switch.md A3).
 *
 * Run from the `apps/api/scripts/operator.ts` CLI by an operator with a database URL; there is
 * no HTTP surface. Every operation:
 *   - validates its input and the current state,
 *   - is a dry run unless `apply` is set: the same checks and writes run in a transaction that
 *     is then rolled back, so the plan shown is exactly what `--apply` would do,
 *   - writes an `audit_logs` row (actor type `system`, actor id `operator:<name>`) in the same
 *     transaction as the change, so the change and its audit record commit together.
 */
export interface OperatorContext {
  /** Who is acting, recorded in the audit log (e.g. an email or handle). */
  operator: string;
  /** Why; recorded in the audit log. */
  reason: string;
  /** Write the change. Without it everything is rolled back (dry run). */
  apply: boolean;
}

export class OperatorError extends Error {}

class DryRun extends Error {
  constructor(public readonly plan: unknown) {
    super("dry run");
  }
}

const OPERATOR_RE = /^[A-Za-z0-9._@+-]{2,100}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function checkContext(ctx: OperatorContext): void {
  if (!OPERATOR_RE.test(ctx.operator)) throw new OperatorError("--operator must be 2-100 characters: letters, digits and . _ @ + -");
  const reason = ctx.reason.trim();
  if (reason.length < 5 || reason.length > 500 || CONTROL_RE.test(reason)) throw new OperatorError("--reason must be 5-500 printable characters");
}

async function audit(
  tx: Tx,
  ctx: OperatorContext,
  entry: { action: string; organizationId?: string | null; resourceType: string; resourceId: string; metadata: Record<string, unknown> },
): Promise<void> {
  await tx.insert(auditLogs).values({
    id: newId("audit"),
    organizationId: entry.organizationId ?? null,
    actorType: "system",
    actorId: `operator:${ctx.operator}`,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    status: "success",
    metadata: { ...entry.metadata, reason: ctx.reason.trim() },
  });
}

/** Runs `fn` in `run`, rolling back unless `apply`; returns the plan either way. */
async function planOrApply<T>(apply: boolean, run: (fn: (tx: Tx) => Promise<T>) => Promise<T>, fn: (tx: Tx) => Promise<T>): Promise<T & { applied: boolean }> {
  try {
    const result = await run(async (tx) => {
      const plan = await fn(tx);
      if (!apply) throw new DryRun(plan);
      return plan;
    });
    return { ...result, applied: true };
  } catch (error) {
    if (error instanceof DryRun) return { ...(error.plan as T), applied: false };
    throw error;
  }
}

// ---------------------------------------------------------------- identity linking

export interface LinkIdentityInput {
  /** The CONFLUX user the sign-in should open (`usr_…`), or their email. */
  user: string;
  issuer: string;
  subject: string;
  email?: string | undefined;
  /** Move the identity when it is already linked to another user. */
  relink?: boolean | undefined;
}

export interface LinkIdentityResult {
  action: "linked" | "relinked" | "unchanged";
  identityId: string;
  userId: string;
  userEmail: string;
  previousUserId: string | null;
  issuer: string;
  subject: string;
}

function checkIdentity(input: LinkIdentityInput): void {
  let url: URL;
  try {
    url = new URL(input.issuer);
  } catch {
    throw new OperatorError("--issuer must be the IdP's issuer URL, exactly as it appears in its tokens");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new OperatorError("--issuer must be an https URL (http only for localhost)");
  }
  if (input.subject.length < 1 || input.subject.length > 255 || CONTROL_RE.test(input.subject) || input.subject.trim() !== input.subject) {
    throw new OperatorError("--subject must be the IdP's subject (sub claim), 1-255 printable characters");
  }
  if (input.email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(input.email)) throw new OperatorError("--email is not an email address");
}

/**
 * Links a sign-in identity (issuer + subject) to an existing user, e.g. after switching the
 * IdP (workos-switch.md A3), when sign-in refuses with "An account with this email already
 * exists". Sign-in never links by email on its own (plan §9); this is the operator's
 * deliberate decision. Moving an identity that already opens another account needs `relink`.
 * Uses the owner connection: identities are not tenant data.
 */
export async function linkIdentity(db: Database, input: LinkIdentityInput, ctx: OperatorContext): Promise<LinkIdentityResult & { applied: boolean }> {
  checkContext(ctx);
  checkIdentity(input);
  return planOrApply(ctx.apply, (fn) => db.transaction(fn), async (tx) => {
    const byId = isId("user", input.user);
    const matches = await tx
      .select()
      .from(users)
      .where(byId ? eq(users.id, input.user) : sql`lower(${users.email}) = ${input.user.toLowerCase()}`)
      .limit(2);
    if (matches.length > 1) throw new OperatorError(`More than one user has the email ${input.user}; pass the user id (usr_…).`);
    const user = matches[0];
    if (!user) throw new OperatorError(`No user ${input.user}.`);
    if (user.status !== "active") throw new OperatorError(`User ${user.id} is ${user.status}; reactivate the account first.`);

    const [existing] = await tx
      .select()
      .from(userIdentities)
      .where(and(eq(userIdentities.issuer, input.issuer), eq(userIdentities.subject, input.subject)))
      .for("update")
      .limit(1);
    const base = { userId: user.id, userEmail: user.email, issuer: input.issuer, subject: input.subject };
    if (existing && existing.userId === user.id) {
      return { ...base, action: "unchanged" as const, identityId: existing.id, previousUserId: null };
    }
    if (existing && !input.relink) {
      throw new OperatorError(`This identity already opens user ${existing.userId}. Re-run with --relink to move it to ${user.id}.`);
    }

    let identityId: string;
    let action: "linked" | "relinked";
    if (existing) {
      await tx.update(userIdentities).set({ userId: user.id, email: input.email ?? existing.email }).where(eq(userIdentities.id, existing.id));
      identityId = existing.id;
      action = "relinked";
    } else {
      identityId = newId("identity");
      await tx.insert(userIdentities).values({ id: identityId, userId: user.id, issuer: input.issuer, subject: input.subject, email: input.email ?? user.email });
      action = "linked";
    }
    await audit(tx, ctx, {
      action: `admin.identity.${action === "linked" ? "link" : "relink"}`,
      resourceType: "user_identity",
      resourceId: identityId,
      metadata: { user_id: user.id, previous_user_id: existing?.userId ?? null, issuer: input.issuer, subject: input.subject },
    });
    return { ...base, action, identityId, previousUserId: existing?.userId ?? null };
  });
}

// ---------------------------------------------------------------- forced run handoff

export interface ForceHandoffResult {
  runId: string;
  projectId: string;
  organizationId: string;
  taskId: string;
  agentId: string;
  agentName: string;
  previousStatus: string;
  status: "handed_off";
  lastHeartbeatAt: string | null;
}

/**
 * Hands off a stuck `running` agent run (runbook 2.4) the same way the app does: run ends as
 * `handed_off`, its claims are released, the task goes back to `ready` and unassigned, the agent
 * goes idle, and a `task.handoff` event reaches every device. It runs in the run's organization
 * tenant scope (RLS applies to the app role), with the event written through the event store.
 *
 * `lookupDb` finds the run's organization (any role that can read `agent_runs`, e.g. the owner);
 * `appDb` performs the change (normally `DATABASE_URL`, the app role).
 */
export async function forceHandoff(
  lookupDb: Database,
  appDb: Database,
  input: { runId: string; note?: string | undefined },
  ctx: OperatorContext,
): Promise<ForceHandoffResult & { applied: boolean }> {
  checkContext(ctx);
  if (!isId("run", input.runId)) throw new OperatorError("--run must be a run id (run_…)");
  if (input.note !== undefined && (input.note.length > 2000 || CONTROL_RE.test(input.note.replace(/\n/g, "")))) {
    throw new OperatorError("--note must be at most 2000 printable characters");
  }
  const [found] = await lookupDb.select({ organizationId: agentRuns.organizationId }).from(agentRuns).where(eq(agentRuns.id, input.runId)).limit(1);
  if (!found) throw new OperatorError(`No running run ${input.runId}.`);

  return planOrApply(
    ctx.apply,
    (fn) => withTenantTx(appDb, { orgIds: [found.organizationId] }, (tx) => withDeferredEvents(tx, fn)),
    async (tx) => {
      const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, input.runId)).for("update").limit(1);
      if (!run) throw new OperatorError(`No run ${input.runId}.`);
      if (run.status !== "running") throw new OperatorError(`Run ${run.id} is already ${run.status}; nothing to hand off.`);
      const [agent] = await tx.select().from(agents).where(eq(agents.id, run.agentId)).limit(1);
      const [project] = await tx
        .select({ id: projects.id, organizationId: projects.organizationId, status: projects.status })
        .from(projects)
        .where(eq(projects.id, run.projectId))
        .limit(1);
      if (!agent || !project) throw new OperatorError(`Run ${run.id} has no agent or project visible in its organization.`);

      const note = input.note?.trim() || `An operator handed this task off: ${ctx.reason.trim()}`;
      await handOff(tx, project, run, agent, "handed_off", { note, correlationId: `operator-handoff:${run.id}` });
      await audit(tx, ctx, {
        action: "admin.run.handoff",
        organizationId: project.organizationId,
        resourceType: "agent_run",
        resourceId: run.id,
        metadata: { project_id: project.id, task_id: run.taskId, agent_id: agent.id, previous_status: run.status, handoff_note: note },
      });
      return {
        runId: run.id,
        projectId: project.id,
        organizationId: project.organizationId,
        taskId: run.taskId,
        agentId: agent.id,
        agentName: agent.name,
        previousStatus: run.status,
        status: "handed_off" as const,
        lastHeartbeatAt: agent.lastHeartbeatAt?.toISOString() ?? null,
      };
    },
  );
}
