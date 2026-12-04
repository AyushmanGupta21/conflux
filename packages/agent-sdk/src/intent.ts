import { z } from "zod";

/**
 * Agent Intent SDK (TASK-SDK-AGENT-002)
 *
 * Models structured intent goals, step breakdowns, and dynamic goal satisfaction
 * during autonomous agent executions.
 */

export const goalStatusSchema = z.enum(["pending", "active", "completed", "failed"]);
export type GoalStatus = z.infer<typeof goalStatusSchema>;

export const intentGoalSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  priority: z.number().int().default(1),
  status: goalStatusSchema.default("pending"),
  result: z.string().optional(),
});

export type IntentGoal = z.infer<typeof intentGoalSchema>;

export const intentStatusSchema = z.enum(["planning", "executing", "completed", "failed"]);
export type IntentStatus = z.infer<typeof intentStatusSchema>;

export class AgentIntent {
  public readonly id: string;
  public readonly title: string;
  public status: IntentStatus;
  private goals: Map<string, IntentGoal> = new Map();

  constructor(id: string, title: string, initialGoals: string[] = []) {
    this.id = id;
    this.title = title;
    this.status = "planning";

    initialGoals.forEach((desc, idx) => {
      this.addGoal({
        id: `goal-${idx + 1}`,
        description: desc,
        priority: idx + 1,
        status: "pending",
      });
    });
  }

  public addGoal(goal: IntentGoal): void {
    const validated = intentGoalSchema.parse(goal);
    this.goals.set(validated.id, validated);
  }

  public listGoals(): IntentGoal[] {
    return Array.from(this.goals.values()).sort((a, b) => a.priority - b.priority);
  }

  public getGoal(id: string): IntentGoal | null {
    return this.goals.get(id) ?? null;
  }

  public startGoal(id: string): void {
    const goal = this.goals.get(id);
    if (!goal) throw new Error(`Goal not found: ${id}`);
    goal.status = "active";
    this.status = "executing";
  }

  public completeGoal(id: string, result?: string): void {
    const goal = this.goals.get(id);
    if (!goal) throw new Error(`Goal not found: ${id}`);
    goal.status = "completed";
    if (result) goal.result = result;

    if (this.isAllGoalsSatisfied()) {
      this.status = "completed";
    }
  }

  public failGoal(id: string, reason?: string): void {
    const goal = this.goals.get(id);
    if (!goal) throw new Error(`Goal not found: ${id}`);
    goal.status = "failed";
    if (reason) goal.result = reason;
    this.status = "failed";
  }

  public isAllGoalsSatisfied(): boolean {
    const all = Array.from(this.goals.values());
    if (all.length === 0) return false;
    return all.every((g) => g.status === "completed");
  }

  public toJSON() {
    return {
      id: this.id,
      title: this.title,
      status: this.status,
      goals: this.listGoals(),
    };
  }
}

export function createIntent(id: string, title: string, goals: string[] = []): AgentIntent {
  return new AgentIntent(id, title, goals);
}
