import { afterEach, describe, expect, it } from "vitest";
import type { CloudPresenceMember, TeamStatus } from "@conflux/ipc";
import { setTeammateHueMembers, teammateHue } from "../shared/teammateColor";
import {
  buildPlan,
  buildTeamPanel,
  deviceLabelOf,
  diffPlanSnapshots,
  DONE_WINDOW_MS,
  firstName,
  LONE_TASKS_ID,
  nextSignalExpiry,
  NO_SIGNALS,
  PICKED_UP_NOTE_MS,
  PICKUP_WINDOW_MS,
  personMeta,
  taskChip,
  taskNumbers,
  verifyLabel,
  waitsOnText,
} from "./planModel";

// The website's story, as real data: Priya, Jonas and Lena are teammates, you are Maya.
const PRIYA = "usr_PRIYA";
const JONAS = "usr_JONAS";
const LENA = "usr_LENA";
const MAYA = "usr_MAYA";
const id = (prefix: string, n: number): string => `${prefix}${String(n).padStart(26, "0")}`;
const WORK = id("task_", 1);
// Subtask ids are ULIDs: creation order. #1..#4 follow it whatever the list order.
const T1 = id("task_", 10);
const T2 = id("task_", 11);
const T3 = id("task_", 12);
const T4 = id("task_", 13);
const REFACTOR = id("agt_", 1);
const RETRY = id("agt_", 2);
const TESTS = id("agt_", 3);
const R1 = id("run_", 1);
const R2 = id("run_", 2);

type Agent = TeamStatus["agents"][number];
function agent(agentId: string, name: string, owner: string, ownerName: string, status: string, extra: Partial<Agent> = {}): Agent {
  return {
    agent_id: agentId,
    name,
    role: "general",
    owner: { user_id: owner, display_name: ownerName },
    this_device: false,
    status,
    online: status !== "offline",
    current_task_id: null,
    current_run_id: null,
    last_heartbeat_at: "2026-12-02T10:00:00.000Z",
    ...extra,
  };
}

function story(): TeamStatus {
  return {
    project_id: "proj_X",
    agents: [
      agent(REFACTOR, "Refactor API", PRIYA, "Priya Nair", "working", { current_task_id: T1, current_run_id: R1 }),
      agent(RETRY, "Retry client", JONAS, "Jonas Weber", "working", { current_task_id: T2, current_run_id: R2 }),
      agent(TESTS, "Write tests", MAYA, "Maya Chen", "waiting", { this_device: true, local_agent_id: "local_tests", current_task_id: T3 }),
    ],
    runs: [
      { run_id: R1, agent_id: REFACTOR, task_id: T1, status: "running", progress_note: null, continues_run_id: null, started_at: "2026-12-02T10:00:00.000Z" },
      { run_id: R2, agent_id: RETRY, task_id: T2, status: "running", progress_note: null, continues_run_id: null, started_at: "2026-12-02T10:00:01.000Z" },
    ],
    claims: [],
    dependencies: [{ dependency_id: id("dep_", 1), source_task_id: T3, target_task_id: T1, dependency_type: "blocks", status: "pending", target_status: "in_progress" }],
    ready_tasks: [],
    handoffs: [],
    // Deliberately not in id order.
    tasks: [
      { task_id: T4, title: "Update API docs", status: "ready", priority: "medium", parent_task_id: WORK },
      { task_id: WORK, title: "Orders API v2", status: "in_progress", priority: "high", parent_task_id: null },
      { task_id: T2, title: "Add retry to API client", status: "in_progress", priority: "high", parent_task_id: WORK, assignee: { type: "agent", id: RETRY } },
      { task_id: T1, title: "Refactor orders API", status: "in_progress", priority: "high", parent_task_id: WORK, assignee: { type: "agent", id: REFACTOR } },
      { task_id: T3, title: "Tests for orders API", status: "ready", priority: "medium", parent_task_id: WORK, assignee: { type: "agent", id: TESTS } },
    ],
    messages: [],
    changesets: [],
  };
}

function member(userId: string, name: string, extra: Partial<CloudPresenceMember> = {}): CloudPresenceMember {
  return {
    connection_id: `conn_${userId}`,
    user_id: userId,
    display_name: name,
    project_id: "proj_X",
    status: "active",
    active_file: null,
    cursor: null,
    selection: null,
    last_seen: "2026-12-02T10:00:00.000Z",
    ...extra,
  };
}

const presence = (): CloudPresenceMember[] => [
  member(PRIYA, "Priya Nair", { device_label: "Desktop · Bengaluru" } as Partial<CloudPresenceMember>),
  member(JONAS, "Jonas Weber"),
  member(LENA, "Lena Ortiz", { active_file: "src/api/orders.ts" }),
  member(MAYA, "Maya Chen"),
];

afterEach(() => setTeammateHueMembers(null));

describe("taskNumbers (G1)", () => {
  it("numbers subtasks per work item in ULID order and gives lone tasks their own sequence", () => {
    const s = story();
    const LONE_B = id("task_", 31);
    const LONE_A = id("task_", 30);
    s.ready_tasks = [
      { task_id: LONE_B, title: "Write the changelog", status: "ready", priority: "low" },
      { task_id: LONE_A, title: "Bump the version", status: "ready", priority: "low" },
    ];
    const n = taskNumbers(s);
    expect([n.get(T1), n.get(T2), n.get(T3), n.get(T4)]).toEqual([1, 2, 3, 4]);
    expect([n.get(LONE_A), n.get(LONE_B)]).toEqual([1, 2]);
    // The work item itself has no number.
    expect(n.has(WORK)).toBe(false);
  });

  it("keeps a task's number when others finish and gives a new task the next one", () => {
    const s = story();
    s.tasks = s.tasks.map((t) => (t.task_id === T1 ? { ...t, status: "done" } : t));
    s.tasks.push({ task_id: id("task_", 14), title: "Ship it", status: "ready", priority: "low", parent_task_id: WORK });
    const n = taskNumbers(s);
    expect(n.get(T1)).toBe(1);
    expect(n.get(T4)).toBe(4);
    expect(n.get(id("task_", 14))).toBe(5);
  });

  it("treats a work item created here without subtasks as a work item, not a lone task", () => {
    const s = story();
    const EMPTY = id("task_", 50);
    s.tasks.push({ task_id: EMPTY, title: "New work", status: "ready", priority: "medium", parent_task_id: null });
    expect(taskNumbers(s).has(EMPTY)).toBe(true);
    expect(taskNumbers(s, [EMPTY]).has(EMPTY)).toBe(false);
  });
});

describe("buildPlan", () => {
  it("draws the website's plan: numbered cards, agents with owners, a waits-on note, x/n done", () => {
    const plan = buildPlan({ status: story(), presence: presence(), me: MAYA, now: 0 });
    expect(plan.groups).toEqual([{ id: WORK, title: "Orders API v2", done: 0, total: 4 }]);
    expect(plan.selectedId).toBe(WORK);
    expect(plan.work?.taskId).toBe(WORK);
    expect(plan.done).toBe(0);
    expect(plan.total).toBe(4);
    const rows = plan.rows.map((r) => ({ n: r.n, title: r.title, label: r.label, tag: r.agent?.tag ?? null, mine: r.agent?.isMine ?? null, note: r.note?.text ?? null }));
    expect(rows).toEqual([
      { n: 1, title: "Refactor orders API", label: "Working", tag: "Refactor API · Priya", mine: false, note: null },
      { n: 2, title: "Add retry to API client", label: "Working", tag: "Retry client · Jonas", mine: false, note: null },
      { n: 3, title: "Tests for orders API", label: "Waiting", tag: "Write tests · Maya", mine: true, note: "waits on #1" },
      { n: 4, title: "Update API docs", label: "Ready", tag: null, mine: null, note: null },
    ]);
    expect(plan.rows[0]!.agent!.ownerId).toBe(PRIYA);
    expect(plan.rows[0]!.agent!.hue).toBe(teammateHue(PRIYA));
    expect(plan.rows[3]!.canPickUp).toBe(true);
    expect(plan.rows[2]!.canPickUp).toBe(false);
  });

  it("reads a task that waits on others as Ready, with no note, until an agent waits to take it (website chapters 01 and 03)", () => {
    // Chapter 01: #3 waits on #1, but no agent is on it or waiting for it yet.
    const s = story();
    s.agents = s.agents.map((a) => (a.agent_id === TESTS ? { ...a, status: "idle", current_task_id: null } : a));
    s.tasks = s.tasks.map((t) => (t.task_id === T3 ? { ...t, assignee: null } : t));
    const before = buildPlan({ status: s, presence: [], me: MAYA }).rows[2]!;
    expect(before).toMatchObject({ n: 3, tone: "ready", label: "Ready", note: null, agent: null, canPickUp: false });
    // Chapter 03: Maya's agent waits to take #3 (G6): Waiting, "· waits on #1", and the agent line.
    s.agents = s.agents.map((a) => (a.agent_id === TESTS ? { ...a, status: "waiting", waiting_task_id: T3 } : a));
    const after = buildPlan({ status: s, presence: [], me: MAYA }).rows[2]!;
    expect(after).toMatchObject({ tone: "waiting", label: "Waiting", note: { text: "waits on #1", tone: "warn" } });
    expect(after.agent?.tag).toBe("Write tests · Maya");
    // An offline agent is not waiting for anything.
    s.agents = s.agents.map((a) => (a.agent_id === TESTS ? { ...a, status: "offline", online: false } : a));
    expect(buildPlan({ status: s, presence: [], me: MAYA }).rows[2]).toMatchObject({ label: "Ready", note: null });
  });

  it("shows a task being verified, then done (muted, counted), and drops the note once the dependency is satisfied", () => {
    const s = story();
    s.agents = s.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, status: "verifying" } : a));
    expect(buildPlan({ status: s, presence: [], me: MAYA }).rows[0]).toMatchObject({ tone: "verifying", label: "Verifying" });

    s.tasks = s.tasks.map((t) => (t.task_id === T1 ? { ...t, status: "done" } : t));
    s.runs = s.runs.filter((r) => r.run_id !== R1);
    s.agents = s.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, status: "idle", current_task_id: null, current_run_id: null } : a));
    s.dependencies = s.dependencies.map((d) => ({ ...d, status: "satisfied" as const, target_status: "done" }));
    const plan = buildPlan({ status: s, presence: [], me: MAYA });
    expect(plan.rows[0]).toMatchObject({ n: 1, done: true, tone: "done", label: "Done" });
    expect(plan.rows[0]!.agent?.tag).toBe("Refactor API · Priya");
    expect(plan.rows[2]!.note).toBeNull();
    expect(plan.done).toBe(1);
  });

  it("shows the agent's own state on a task it is on (waiting for approval) and leaves cancelled tasks out", () => {
    const s = story();
    s.agents = s.agents.map((a) => (a.agent_id === RETRY ? { ...a, status: "waiting" } : a));
    s.tasks = s.tasks.map((t) => (t.task_id === T4 ? { ...t, status: "cancelled" } : t));
    const plan = buildPlan({ status: s, presence: [], me: MAYA });
    expect(plan.rows.find((r) => r.taskId === T2)).toMatchObject({ tone: "waiting", label: "Waiting" });
    expect(plan.rows.map((r) => r.n)).toEqual([1, 2, 3]);
    expect(plan.total).toBe(3);
  });

  it("notes 'picked up next' for about 3 s after a pick-up was seen", () => {
    const signals = { pickedUpNext: { [T4]: { agentId: REFACTOR, fromTaskId: T1, at: 1_000 } }, justDone: {} };
    const s = story();
    s.tasks = s.tasks.map((t) => (t.task_id === T4 ? { ...t, status: "in_progress", assignee: { type: "agent", id: REFACTOR } } : t));
    expect(buildPlan({ status: s, presence: [], me: MAYA, signals, now: 2_000 }).rows[3]!.note).toEqual({ text: "picked up next", tone: "warn" });
    expect(buildPlan({ status: s, presence: [], me: MAYA, signals, now: 1_000 + PICKED_UP_NOTE_MS }).rows[3]!.note).toBeNull();
  });

  it("switches between work items, keeps the choice, and falls back when it is gone", () => {
    const s = story();
    const OTHER = id("task_", 2);
    const O1 = id("task_", 20);
    s.tasks.push(
      { task_id: OTHER, title: "Checkout", status: "in_progress", priority: "medium", parent_task_id: null },
      { task_id: O1, title: "Pay button", status: "ready", priority: "medium", parent_task_id: OTHER },
    );
    const auto = buildPlan({ status: s, presence: [], me: MAYA });
    // Oldest first in the switcher; by default the newest unfinished work item.
    expect(auto.groups.map((g) => g.id)).toEqual([WORK, OTHER]);
    expect(auto.selectedId).toBe(OTHER);
    expect(auto.rows.map((r) => [r.n, r.title])).toEqual([[1, "Pay button"]]);
    expect(buildPlan({ status: s, presence: [], me: MAYA, selectedId: WORK }).rows).toHaveLength(4);
    expect(buildPlan({ status: s, presence: [], me: MAYA, selectedId: "task_GONE" }).selectedId).toBe(OTHER);
  });

  it("lists tasks outside any work item under their own entry, last", () => {
    const s = story();
    s.ready_tasks = [{ task_id: id("task_", 40), title: "Write the changelog", status: "ready", priority: "low" }];
    const plan = buildPlan({ status: s, presence: [], me: MAYA, selectedId: LONE_TASKS_ID });
    expect(plan.groups.map((g) => g.id)).toEqual([WORK, LONE_TASKS_ID]);
    expect(plan.groups[1]!.title).toBe("Other tasks");
    expect(plan.work).toBeNull();
    expect(plan.rows).toMatchObject([{ n: 1, title: "Write the changelog", tone: "ready", canPickUp: true }]);
  });

  it("is empty without work, and cleans teammate text", () => {
    const empty = { ...story(), tasks: [], dependencies: [], agents: [], runs: [] };
    expect(buildPlan({ status: empty, presence: [], me: MAYA })).toMatchObject({ groups: [], selectedId: null, rows: [], done: 0, total: 0 });
    const s = story();
    s.tasks = s.tasks.map((t) => (t.task_id === T1 ? { ...t, title: "Refactor\u0000 <b>API</b>" } : t));
    expect(buildPlan({ status: s, presence: [], me: MAYA }).rows[0]!.title).toBe("Refactor  <b>API</b>");
  });
});

describe("plan helpers", () => {
  it("chips, notes and names", () => {
    expect(taskChip({ state: "other", status: "backlog" }, null)).toEqual(["idle", "Backlog"]);
    expect(taskChip({ state: "other", status: "blocked" }, null)).toEqual(["waiting", "Blocked"]);
    expect(taskChip({ state: "working", status: "in_progress" }, "verifying")).toEqual(["verifying", "Verifying"]);
    expect(taskChip({ state: "other", status: "needs_triage" }, null)).toEqual(["idle", "Needs triage"]);
    const numbers = new Map([[T1, 1]]);
    expect(waitsOnText([{ taskId: T1, title: "A", status: null }, { taskId: "task_OUT", title: "Design", status: null }], numbers)).toBe("waits on #1, “Design”");
    expect(firstName("Priya Nair")).toBe("Priya");
  });
});

describe("diffPlanSnapshots (G10)", () => {
  const finished = (): TeamStatus => {
    const s = story();
    s.tasks = s.tasks.map((t) => (t.task_id === T1 ? { ...t, status: "done" } : t));
    s.runs = s.runs.filter((r) => r.run_id !== R1);
    return s;
  };

  it("sees an agent finish one task and take the next", () => {
    const next = finished();
    next.agents = next.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4, current_run_id: "run_NEW" } : a));
    const signals = diffPlanSnapshots(story(), next, 2_000, 50_000);
    expect(signals.pickedUpNext[T4]).toEqual({ agentId: REFACTOR, fromTaskId: T1, at: 50_000 });
  });

  it("sees 'done, picking next' first, then the pick-up in the following snapshot", () => {
    const between = finished();
    between.agents = between.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: null, current_run_id: null } : a));
    const first = diffPlanSnapshots(story(), between, 1_000, 10_000);
    expect(first.justDone[REFACTOR]).toEqual({ taskId: T1, at: 10_000 });
    expect(first.pickedUpNext).toEqual({});

    const after = finished();
    after.agents = after.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4, current_run_id: "run_NEW" } : a));
    const second = diffPlanSnapshots(between, after, 1_000, 11_000, first);
    expect(second.pickedUpNext[T4]).toMatchObject({ agentId: REFACTOR, fromTaskId: T1 });
    expect(second.justDone[REFACTOR]).toBeUndefined();
  });

  it("tells nothing when the snapshots are too far apart, and forgets old entries", () => {
    const next = finished();
    next.agents = next.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4 } : a));
    expect(diffPlanSnapshots(story(), next, PICKUP_WINDOW_MS + 1, 50_000)).toEqual(NO_SIGNALS);
    const kept = { pickedUpNext: { [T4]: { agentId: REFACTOR, fromTaskId: T1, at: 0 } }, justDone: {} };
    expect(diffPlanSnapshots(story(), story(), 500, PICKUP_WINDOW_MS + 1, kept).pickedUpNext).toEqual({});
  });

  it("sees a finish across a live-poll gap (the agent's state did not change for a while), then the pick-up within the window", () => {
    // The snapshot before the finish is 30 s old (no event while the agent verified): the finish
    // is still told, as "done, picking next" from now on.
    const between = finished();
    between.agents = between.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: null, current_run_id: null } : a));
    const first = diffPlanSnapshots(story(), between, 30_000, 100_000);
    expect(first.justDone[REFACTOR]).toEqual({ taskId: T1, at: 100_000 });
    const after = finished();
    after.agents = after.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4, current_run_id: "run_NEW" } : a));
    expect(diffPlanSnapshots(between, after, 1_500, 101_500, first).pickedUpNext[T4]).toEqual({ agentId: REFACTOR, fromTaskId: T1, at: 101_500 });
    // The pick-up itself is not told from snapshots further apart than the window.
    expect(diffPlanSnapshots(between, after, PICKUP_WINDOW_MS + 1, 100_500, first).pickedUpNext).toEqual({});
    // Across a gap longer than DONE_WINDOW_MS (a window whose polls paused), a finish counts only
    // when the agent's last sign of life (set at the finish) is recent on the server's clock.
    expect(diffPlanSnapshots(story(), between, DONE_WINDOW_MS + 1, 200_000).justDone[REFACTOR]).toEqual({ taskId: T1, at: 200_000 });
    const old = { ...between, agents: between.agents.map((a) => (a.agent_id === RETRY ? { ...a, last_heartbeat_at: "2026-12-02T10:00:30.000Z" } : a)) };
    expect(diffPlanSnapshots(story(), old, DONE_WINDOW_MS + 1, 200_000)).toEqual(NO_SIGNALS);
  });

  it("tells a pick-up across a long gap only when its run started just now, on the server's clock", () => {
    // Finish and next start both landed between snapshots 30 s apart (the agent verified quietly).
    const next = finished();
    const startedAt = "2026-12-02T10:05:00.000Z";
    next.agents = next.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4, current_run_id: "run_NEW", last_heartbeat_at: startedAt } : a));
    next.runs = [...next.runs, { run_id: "run_NEW", agent_id: REFACTOR, task_id: T4, status: "running", progress_note: null, continues_run_id: null, started_at: startedAt }];
    expect(diffPlanSnapshots(story(), next, 30_000, 80_000).pickedUpNext[T4]).toEqual({ agentId: REFACTOR, fromTaskId: T1, at: 80_000 });
    // The same start, but the snapshot knows of things 20 s later: it is old news.
    const later = { ...next, agents: next.agents.map((a) => (a.agent_id === RETRY ? { ...a, last_heartbeat_at: "2026-12-02T10:05:20.000Z" } : a)) };
    expect(diffPlanSnapshots(story(), later, 30_000, 80_000).pickedUpNext).toEqual({});
  });

  it("does not call a task switch 'picked up next' when the first task is not done", () => {
    const next = story();
    next.agents = next.agents.map((a) => (a.agent_id === REFACTOR ? { ...a, current_task_id: T4 } : a));
    expect(diffPlanSnapshots(story(), next, 500, 1_000).pickedUpNext).toEqual({});
  });

  it("knows when the next note expires", () => {
    const signals = { pickedUpNext: { [T4]: { agentId: REFACTOR, fromTaskId: T1, at: 1_000 } }, justDone: { [RETRY]: { taskId: T2, at: 2_000 } } };
    expect(nextSignalExpiry(signals, 1_500)).toBe(1_000 + PICKED_UP_NOTE_MS);
    expect(nextSignalExpiry(signals, 1_000 + PICKED_UP_NOTE_MS)).toBe(2_000 + PICKUP_WINDOW_MS);
    expect(nextSignalExpiry(NO_SIGNALS, 0)).toBeNull();
  });
});

describe("buildTeamPanel", () => {
  it("draws the website's team: n online, join order with you last, metas and agent lines", () => {
    // Join order: Priya, Jonas, Lena, Maya.
    setTeammateHueMembers([
      { user_id: MAYA, joined_at: "2026-11-04T00:00:00Z" },
      { user_id: PRIYA, joined_at: "2026-11-01T00:00:00Z" },
      { user_id: LENA, joined_at: "2026-11-03T00:00:00Z" },
      { user_id: JONAS, joined_at: "2026-11-02T00:00:00Z" },
    ]);
    const team = buildTeamPanel({ status: story(), presence: presence(), me: MAYA, meName: "Maya Chen" });
    expect(team.onlineCount).toBe(4);
    expect(team.people.map((p) => [p.name, p.isMe, p.meta])).toEqual([
      ["Priya Nair", false, "Desktop · Bengaluru"],
      ["Jonas Weber", false, "Here"],
      ["Lena Ortiz", false, "Viewing orders.ts"],
      ["Maya Chen", true, "This machine"],
    ]);
    // G11: the website's colours (amber, sky, green, orchid).
    expect(team.people.map((p) => p.hue)).toEqual([0, 3, 1, 2]);
    const lines = team.people.map((p) => p.agents.map((a) => [a.name, a.doing, a.label]));
    expect(lines).toEqual([
      [["Refactor API", "#1 Refactor orders API", "Working"]],
      [["Retry client", "#2 Add retry to API client", "Working"]],
      [],
      [["Write tests", "Waiting on #1 · wakes when done", "Waiting"]],
    ]);
    // Your agent on this device opens its run; teammates' agents are followed.
    expect(team.people[3]!.agents[0]).toMatchObject({ isMine: true, localAgentId: "local_tests" });
    expect(team.people[0]!.agents[0]).toMatchObject({ isMine: false, localAgentId: null });
  });

  it("reads an idle agent as ready for work, a verifying one as verifying, and a finished one as picking next", () => {
    const s = story();
    s.agents = [
      agent(REFACTOR, "Refactor API", PRIYA, "Priya Nair", "working"),
      agent(RETRY, "Retry client", JONAS, "Jonas Weber", "verifying", { current_task_id: T2 }),
      agent(TESTS, "Write tests", MAYA, "Maya Chen", "idle"),
    ];
    const signals = { pickedUpNext: {}, justDone: { [REFACTOR]: { taskId: T1, at: 1_000 } } };
    const team = buildTeamPanel({ status: s, presence: presence(), me: MAYA, signals, now: 2_000 });
    const byName = new Map(team.people.flatMap((p) => p.agents).map((a) => [a.name, a]));
    expect(byName.get("Refactor API")).toMatchObject({ doing: "#1 done · picking next", tone: "done", label: "Done" });
    expect(byName.get("Retry client")).toMatchObject({ doing: "#2 Add retry to API client", tone: "verifying" });
    expect(byName.get("Write tests")).toMatchObject({ doing: "Ready for work", tone: "idle", label: "Idle" });
    // After the window it is just working.
    const later = buildTeamPanel({ status: s, presence: presence(), me: MAYA, signals, now: 1_000 + PICKUP_WINDOW_MS + 1 });
    expect(later.people.flatMap((p) => p.agents).find((a) => a.name === "Refactor API")).toMatchObject({ doing: "Working", tone: "working" });
  });

  it("leaves offline agents out, shows an agent's owner without presence as away, and counts only who is here", () => {
    const s = story();
    s.agents.push(agent(id("agt_", 9), "Old agent", LENA, "Lena Ortiz", "offline", { online: false }));
    const team = buildTeamPanel({ status: s, presence: [member(MAYA, "Maya Chen")], me: MAYA });
    expect(team.people.find((p) => p.userId === LENA)).toBeUndefined();
    const priya = team.people.find((p) => p.userId === PRIYA)!;
    expect(priya).toMatchObject({ meta: "Away", online: false });
    expect(team.onlineCount).toBe(1);
    expect(team.people.at(-1)!.isMe).toBe(true);
  });

  it("collapses a person's connections and keeps their device label plain and short", () => {
    const long = "A".repeat(80);
    const team = buildTeamPanel({
      status: { ...story(), agents: [] },
      presence: [member(JONAS, "Jonas", { status: "away", last_seen: "1" }), member(JONAS, "Jonas", { status: "active", last_seen: "2", device_label: long } as Partial<CloudPresenceMember>)],
      me: null,
    });
    expect(team.people).toHaveLength(1);
    expect(team.people[0]!.meta.length).toBeLessThanOrEqual(32);
    expect(deviceLabelOf(member(JONAS, "J", { device_label: 42 } as unknown as Partial<CloudPresenceMember>))).toBeNull();
    expect(personMeta(member(JONAS, "J", { status: "idle" }), false)).toBe("Away");
    expect(personMeta(member(JONAS, "J"), false)).toBe("Here");
    expect(personMeta(undefined, true)).toBe("This machine");
  });
});

describe("waiting to take a task (G6)", () => {
  it("shows the waiting agent on the task it will take and says what it waits on", () => {
    const s = story();
    // Keep working: no run, the task it takes next is recorded on the agent.
    s.agents = s.agents.map((a) => (a.agent_id === TESTS ? ({ ...a, status: "idle", current_task_id: null, waiting_task_id: T3 } as typeof a) : a));
    s.tasks = s.tasks.map((t) => (t.task_id === T3 ? { ...t, assignee: null } : t));
    const plan = buildPlan({ status: s, presence: [], me: MAYA });
    expect(plan.rows[2]!.agent).toMatchObject({ tag: "Write tests · Maya", isMine: true });
    expect(plan.rows[2]!.note?.text).toBe("waits on #1");
    const team = buildTeamPanel({ status: s, presence: [], me: MAYA });
    expect(team.people.flatMap((p) => p.agents).find((a) => a.agentId === TESTS)).toMatchObject({ doing: "Waiting on #1 · wakes when done", tone: "waiting" });
  });
});

describe("verifyLabel", () => {
  it("names the task being verified", () => {
    const s = story();
    expect(verifyLabel(s)).toBeNull();
    s.agents = s.agents.map((a) => (a.agent_id === RETRY ? { ...a, status: "verifying" } : a));
    expect(verifyLabel(s)).toBe("Verifying #2…");
  });
});
