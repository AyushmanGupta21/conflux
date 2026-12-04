import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamStatus } from "@conflux/ipc";

const toastFn = vi.hoisted(() => Object.assign(vi.fn(), { dismiss: vi.fn() }));
vi.mock("../components/ui/toaster", () => ({ toast: toastFn }));

import { arrivalText, nextInPlan, numbersText, secondsText, useTeamSignals, verifiedText, waitingText, wakeText } from "./teamSignals";
import { handleTeamAgentEvent, handleTeamVerified, resetTeamToasts } from "./teamToasts";
import { useTeamStore } from "./teamStore";
import { useAgentStore } from "../agent/agentStore";
import { useAccountStore } from "../account/accountStore";

const T = (n: number) => `task_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
const nums = new Map([[T(1), 1], [T(2), 2], [T(3), 3], [T(4), 4]]);

describe("team toast text (only measured or known facts)", () => {
  it("names tasks by their plan number", () => {
    expect(numbersText([T(1)], nums)).toBe("#1");
    expect(numbersText([T(2), T(1), T(1)], nums)).toBe("#1 and #2");
    expect(numbersText([T(4), T(1), T(2)], nums)).toBe("#1, #2 and #4");
    expect(numbersText(["task_unknown"], nums)).toBeNull();
  });

  it("waiting: 'Write tests · Maya is waiting on #1'", () => {
    expect(waitingText("Write tests", "Maya", [T(1)], nums)).toEqual({ title: "Write tests · Maya is waiting on #1", body: "It wakes up by itself when #1 is done." });
    expect(waitingText("Write tests", "", [], nums).title).toBe("Write tests is waiting");
  });

  it("wake: a latency only when measured, never estimated", () => {
    expect(wakeText("Write tests", [T(1)], { taskId: T(3), title: "Tests" }, nums, 600)).toEqual({ title: "#1 is done · Write tests woke up", body: "Picked up 0.6 s after #1 landed here." });
    expect(wakeText("Write tests", [T(1)], { taskId: T(3), title: "Tests for orders API" }, nums)).toEqual({ title: "#1 is done · Write tests woke up", body: "It took #3 Tests for orders API." });
    expect(secondsText(12_400)).toBe("12 s");
  });

  it("verified: exactly the checks that ran, else says none ran or which failed", () => {
    expect(verifiedText([{ taskType: "typecheck", passed: true }, { taskType: "test", passed: true }], 3, 4)).toEqual({ tone: "success", title: "Verified: typecheck, tests", body: "#3 is done. The plan moves on to #4." });
    expect(verifiedText([{ taskType: "test", passed: true }], 3, null).title).toBe("Verified: tests");
    expect(verifiedText([], 3, 4)).toMatchObject({ tone: "info", title: "#3 is done" });
    expect(verifiedText([{ taskType: "typecheck", passed: false }, { taskType: "test", passed: true }], 3, 4)).toMatchObject({ tone: "warn", title: "Checks failed: typecheck" });
    // Running out of time is not a failure of the code: it says so, and is never "verified".
    expect(verifiedText([{ taskType: "typecheck", passed: false, timedOut: true }, { taskType: "test", passed: true }], 3, 4)).toMatchObject({
      tone: "info",
      title: "Checks timed out: typecheck",
    });
    expect(verifiedText([{ taskType: "typecheck", passed: false, timedOut: true }, { taskType: "test", passed: false }], 3, 4).title).toBe("Checks failed: tests");
  });

  it("arrivals: honest about merged versus clean applies", () => {
    expect(arrivalText("Priya", [{ outcome: "applied" }, { outcome: "merged" }, { outcome: "applied" }])).toEqual({ title: "3 files arrived from Priya's machine", body: "Applied with a 3-way merge. Your own edits were kept." });
    expect(arrivalText("Jonas", [{ outcome: "applied" }]).title).toBe("1 file arrived from Jonas' machine");
  });

  it("the plan moves on to the lowest open number of the same work item", () => {
    const task = (n: number, status: string, parent: string | null = "task_parent") => ({ task_id: T(n), title: `t${n}`, status, priority: "high", parent_task_id: parent });
    const status = { tasks: [task(1, "done"), task(2, "in_progress"), task(3, "done"), task(4, "ready"), task(5, "ready", null)], ready_tasks: [] } as unknown as TeamStatus;
    expect(nextInPlan(status, new Map([...nums, [T(5), 1]]), T(3))).toBe(2);
  });
});

describe("agent events into toasts, once each", () => {
  beforeEach(() => {
    toastFn.mockClear();
    resetTeamToasts();
    useTeamSignals.getState().reset();
    useAgentStore.setState({ agents: [{ agentId: "local_1", name: "Write tests" }] as never });
    useAccountStore.setState({ state: { status: "signed_in", user: { id: "usr_m", email: "", display_name: "Maya Chen", avatar_url: null } } as never });
    const status = {
      project_id: "proj_x",
      agents: [{ agent_id: "agt_1", name: "Write tests", role: "", owner: { user_id: "usr_m", display_name: "Maya Chen" }, this_device: true, local_agent_id: "local_1", status: "working", online: true, current_task_id: T(3), current_run_id: null, last_heartbeat_at: "" }],
      runs: [], claims: [], dependencies: [], handoffs: [], messages: [], changesets: [],
      ready_tasks: [],
      tasks: [1, 2, 3, 4].map((n) => ({ task_id: T(n), title: `Task ${n}`, status: n === 1 ? "done" : "ready", priority: "high", parent_task_id: "task_parent" })),
    } as unknown as TeamStatus;
    useTeamStore.setState({ status, localWorkItems: [] });
  });

  const ev = (data: Record<string, unknown>, runId = "run_a") => handleTeamAgentEvent({ runId, agentId: "local_1", data: { timestamp: 1, ...data } } as never);

  it("waiting, then a wake that names the measured latency, then a verified toast with only the checks that ran", () => {
    ev({ type: "agent.waiting", message: "", waitingFor: [], waitingForTaskIds: [T(1)], targetTaskIds: [T(3)] });
    ev({ type: "agent.waiting", message: "", waitingFor: [], waitingForTaskIds: [T(1)], targetTaskIds: [T(3)] });
    expect(toastFn).toHaveBeenCalledTimes(1);
    expect(toastFn.mock.calls[0]![0]).toBe("Write tests · Maya is waiting on #1");

    ev({ type: "run.continued", sharedTaskId: T(3), step: 2, maxSteps: 5, wokeAfterMs: 640, run: {}, task: {} }, "run_a");
    expect(toastFn.mock.calls[1]![0]).toBe("#1 is done · Write tests woke up");

    ev({ type: "run.started" }, "run_b");
    ev({ type: "verification.started", taskType: "typecheck" }, "run_b");
    ev({ type: "verification.completed", status: "passed", output: "", taskType: "typecheck", ran: true }, "run_b");
    ev({ type: "verification.started", taskType: "test" }, "run_b");
    ev({ type: "verification.completed", status: "passed", output: "", taskType: "test", ran: false }, "run_b");
    ev({ type: "run.completed", summary: "" }, "run_b");
    expect(toastFn.mock.calls[2]![0]).toBe("Verified: typecheck");
    // The status bar says "#3 verified" for a few seconds.
    expect(useTeamSignals.getState().verified?.label).toBe("#3 verified");
  });

  it("no wake toast for keep working that never waited", () => {
    ev({ type: "run.continued", sharedTaskId: T(3), step: 2, maxSteps: 5, run: {}, task: {} });
    expect(toastFn).not.toHaveBeenCalled();
  });

  it("arrivals: only applied and merged files, with the Explorer chip", () => {
    ev({ type: "team.changes", direction: "received", changesetId: "chs_1", from: "Bob's agent", message: "", files: [{ path: "src/a.ts", outcome: "applied" }, { path: "src/b.ts", outcome: "conflict" }] });
    // A conflict: the chapter 05 toast instead (the applied file still gets its chip).
    expect(toastFn.mock.calls[0]![0]).toBe("b.ts was kept safe");
    expect(toastFn.mock.calls[0]![1].description.props.body).toBe("A teammate's change overlaps your edit, so your file was not overwritten. a.ts was applied.");
    expect(Object.keys(useTeamSignals.getState().arrivals)).toEqual(["src/a.ts"]);
    // Named from the team's record of the changeset.
    useTeamStore.setState({ status: { ...useTeamStore.getState().status!, changesets: [{ changeset_id: "chs_2", agent: { agent_id: "agt_p", name: "Refactor API", owner_user_id: "usr_p", owner_name: "Priya Nair" } }] } as never });
    ev({ type: "team.changes", direction: "received", changesetId: "chs_2", from: "x", message: "", files: [{ path: "src/b.ts", outcome: "merged" }, { path: "src/c.ts", outcome: "applied" }] });
    expect(toastFn.mock.calls[1]![0]).toBe("2 files arrived from Priya's machine");
    expect(useTeamSignals.getState().arrivals["src/b.ts"]).toMatchObject({ fromUserId: "usr_p", fromName: "Priya" });
  });

  it("a teammate's task verified (every check that ran passed): '#n verified' in the status bar; failed or unreported checks say nothing", () => {
    useTeamStore.setState({ projectId: "proj_x" });
    handleTeamVerified({ projectId: "proj_x", verified: [{ taskId: T(2), checks: [{ passed: true }, { passed: false }] }] });
    expect(useTeamSignals.getState().verified).toBeNull();
    handleTeamVerified({ projectId: "proj_other", verified: [{ taskId: T(1), checks: [{ passed: true }] }] });
    handleTeamVerified({ projectId: "proj_x" });
    handleTeamVerified({ projectId: "proj_x", verified: [{ taskId: "task_not_in_the_plan", checks: [{ passed: true }] }] });
    expect(useTeamSignals.getState().verified).toBeNull();
    handleTeamVerified({ projectId: "proj_x", verified: [{ taskId: T(1), checks: [{ passed: true }, { passed: true }] }] });
    expect(useTeamSignals.getState().verified?.label).toBe("#1 verified");
    expect(toastFn).not.toHaveBeenCalled();
  });
});
