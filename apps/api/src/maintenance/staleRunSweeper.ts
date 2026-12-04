import { eq, sql } from "drizzle-orm";
import { projects, withTenantTx, type Database } from "@conflux/db";
import { AGENT_STALE_MS, reapStaleRuns } from "../agents/agentRoutes";
import { withDeferredEvents } from "../events/eventStore";

/**
 * Hands off server runs whose agent stopped heart-beating (device closed, crashed, offline),
 * without waiting for another agent in the project to ask for work (`next-task` does the same
 * on demand).
 *
 * Two connections, two roles:
 * - discovery on the worker connection (`conflux_worker`, migration 0011): which
 *   (organisation, project) pairs have a running run whose agent's last heartbeat is older than
 *   `AGENT_STALE_MS` — ids and timestamps only;
 * - the handoff itself on the app connection, inside that one organisation's tenant
 *   transaction, through the same `reapStaleRuns` → `handOff` code, events and activity as
 *   next-task (row locks with SKIP LOCKED, so it never races a request doing the same).
 */
export interface StaleRunSweeperOptions {
  /** Worker connection (role `conflux_worker`): discovery only. */
  workerDb: Database;
  /** App connection (role `conflux_app`, RLS): the handoffs, per tenant. */
  appDb: Database;
  intervalMs?: number;
  /** Projects handled per pass. */
  batchSize?: number;
  log?: (level: "info" | "warn", message: string, extra?: Record<string, unknown>) => void;
}

export class StaleRunSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private stopped = true;

  public constructor(private readonly options: StaleRunSweeperOptions) {}

  public start(): void {
    this.stopped = false;
    const loop = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.sweep();
      } catch (error) {
        this.options.log?.("warn", "stale-run sweep failed", { error: error instanceof Error ? error.message : String(error) });
      }
      if (this.stopped) return;
      this.timer = setTimeout(() => void loop(), this.options.intervalMs ?? 60_000);
      this.timer.unref();
    };
    this.timer = setTimeout(() => void loop(), this.options.intervalMs ?? 60_000);
    this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => 0);
  }

  /** One pass; returns how many runs were handed off. */
  public sweep(): Promise<number> {
    if (!this.running) {
      this.running = this.doSweep().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async doSweep(): Promise<number> {
    const due = await this.options.workerDb.execute<{ organization_id: string; project_id: string }>(sql`
      SELECT DISTINCT r.organization_id, r.project_id
      FROM agent_runs r
      JOIN agents a ON a.id = r.agent_id
      WHERE r.status = 'running' AND a.last_heartbeat_at < now() - make_interval(secs => ${AGENT_STALE_MS / 1000})
      LIMIT ${this.options.batchSize ?? 100}`);
    let handedOff = 0;
    for (const { organization_id: organizationId, project_id: projectId } of due.rows) {
      try {
        const n = await withTenantTx(this.options.appDb, { orgIds: [organizationId] }, (tx) => withDeferredEvents(tx, async (tx) => {
          const [project] = await tx
            .select({ id: projects.id, organizationId: projects.organizationId, status: projects.status })
            .from(projects)
            .where(eq(projects.id, projectId))
            .limit(1);
          if (!project) return 0;
          return reapStaleRuns(tx, project, "stale-run-sweep");
        }));
        handedOff += n;
      } catch (error) {
        this.options.log?.("warn", "stale-run handoff failed", { project_id: projectId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (handedOff > 0) this.options.log?.("info", "stale-run sweep", { handed_off: handedOff, projects: due.rows.length });
    return handedOff;
  }
}
