import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamStatus } from "@conflux/ipc";
import { useTeamStore } from "./teamStore";
import { FOLLOW_UP_MS, usePlanStore, watchPlanSignals } from "./planStore";
import { PICKUP_WINDOW_MS } from "./planModel";

/**
 * "picked up next" (G10) for a teammate's agent: the pick-up must be seen in snapshots at most
 * 10 s apart. When a snapshot shows an agent done with no task yet, the team is fetched again
 * shortly, so the pick-up is seen even if the live event that would refresh the team is missed.
 */
const PROJECT = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT = "agt_01ARZ3NDEKTSV4RRFFQ69G5FAA";
const T1 = "task_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const T4 = "task_01ARZ3NDEKTSV4RRFFQ69G5FA4";

function snapshot(current: string | null, t1: string): TeamStatus {
  return {
    project_id: PROJECT,
    agents: [
      {
        agent_id: AGENT,
        name: "Agent 1",
        role: "general",
        owner: { user_id: "usr_ALICE", display_name: "Alice" },
        this_device: false,
        status: "working",
        online: true,
        current_task_id: current,
        current_run_id: current ? `run_${current}` : null,
        last_heartbeat_at: "2026-12-03T10:00:00.000Z",
      },
    ],
    runs: [],
    claims: [],
    dependencies: [],
    ready_tasks: [],
    handoffs: [],
    tasks: [
      { task_id: T1, title: "Write orders.ts", status: t1, priority: "urgent", parent_task_id: null },
      { task_id: T4, title: "Write README.md", status: current === T4 ? "in_progress" : "ready", priority: "high", parent_task_id: null },
    ],
    messages: [],
    changesets: [],
  } as TeamStatus;
}

describe("watchPlanSignals: the follow-up fetch after a finish (G10)", () => {
  let now = 0;
  let stop: () => void = () => undefined;
  const refresh = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000_000;
    refresh.mockClear();
    useTeamStore.setState({ projectId: PROJECT, status: snapshot(T1, "in_progress"), refresh });
    usePlanStore.setState({ signals: { pickedUpNext: {}, justDone: {} } });
    stop = watchPlanSignals(() => now);
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
    useTeamStore.setState({ projectId: null, status: null });
  });

  it("fetches again shortly after an agent is seen done, again while nothing new shows, then sees its pick-up and stops", async () => {
    // The agent verified for 30 s with no event; then it finished: done, no task yet.
    now += 30_000;
    useTeamStore.setState({ status: snapshot(null, "done") });
    expect(usePlanStore.getState().signals.justDone[AGENT]).toMatchObject({ taskId: T1 });
    expect(refresh).not.toHaveBeenCalled();
    now += FOLLOW_UP_MS;
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    // That fetch failed or showed nothing new: it looks again.
    now += FOLLOW_UP_MS;
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    // The next snapshot: it took #4.
    useTeamStore.setState({ status: snapshot(T4, "done") });
    expect(usePlanStore.getState().signals.pickedUpNext[T4]).toMatchObject({ agentId: AGENT, fromTaskId: T1 });
    // Nothing left to look for: at most the fetch already planned, then no more.
    now += FOLLOW_UP_MS * 2;
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 2);
    const calls = refresh.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(3);
    now += FOLLOW_UP_MS * 4;
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 4);
    expect(refresh).toHaveBeenCalledTimes(calls);
  });

  it("stops looking once the 10 s window has passed without a pick-up", async () => {
    now += 30_000;
    useTeamStore.setState({ status: snapshot(null, "done") });
    for (let i = 0; i < 12; i++) {
      now += FOLLOW_UP_MS;
      await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    }
    const calls = refresh.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(Math.ceil(PICKUP_WINDOW_MS / FOLLOW_UP_MS) + 1);
    now += FOLLOW_UP_MS * 4;
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 4);
    expect(refresh).toHaveBeenCalledTimes(calls);
  });

  it("does not fetch again when nothing finished", async () => {
    now += 2_000;
    useTeamStore.setState({ status: snapshot(T1, "in_progress") });
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 3);
    expect(refresh).not.toHaveBeenCalled();
  });
});
