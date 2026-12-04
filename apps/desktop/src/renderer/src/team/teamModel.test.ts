import { describe, it, expect } from "vitest";
import type { CloudPresenceMember, TeamStatus } from "@conflux/ipc";
import {
  agentEditAuthor,
  localAgentEditAuthor,
  agentEditText,
  agentState,
  buildTeamModel,
  cap,
  cleanPath,
  dependencyText,
  describeMark,
  groupSummary,
  handoffBy,
  handoffText,
  markedFolders,
  othersMarkOn,
  trustedPresence,
  buildWorkItems,
  describeChangeset,
} from "./teamModel";

const ALICE = "usr_ALICE";
const BOB = "usr_BOB";
const id = (prefix: string, n: number): string => `${prefix}${String(n).padStart(26, "0")}`;
const A1 = id("agt_", 1);
const A2 = id("agt_", 2);
const B1 = id("agt_", 3);
const B2 = id("agt_", 4);
const T_API = id("task_", 1);
const T_TESTS = id("task_", 2);
const T_SCREEN = id("task_", 3);
const T_DESIGN = id("task_", 4);
const T_ORDERS = id("task_", 5);
const R_B1 = id("run_", 1);
const R_A1 = id("run_", 2);
const R_OLD = id("run_", 3);

function agent(agentId: string, name: string, owner: string, ownerName: string | null, status: string, extra: Partial<TeamStatus["agents"][number]> = {}): TeamStatus["agents"][number] {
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
    last_heartbeat_at: "2026-11-27T10:00:00.000Z",
    ...extra,
  };
}

function baseStatus(): TeamStatus {
  return {
    project_id: "proj_X",
    agents: [
      agent(B2, "Docs Agent", BOB, "Bob", "idle"),
      agent(A1, "Backend Agent", ALICE, "Alice", "working", { this_device: true, current_task_id: T_TESTS, current_run_id: R_A1 }),
      agent(B1, "Refactor API", BOB, "Bob", "working", { current_task_id: T_API, current_run_id: R_B1 }),
      agent(A2, "QA Agent", ALICE, "Alice", "offline", { online: false }),
    ],
    runs: [
      { run_id: R_B1, agent_id: B1, task_id: T_API, status: "running", progress_note: "Split the router.\nNext: validation.", continues_run_id: null, started_at: "2026-11-27T09:00:00.000Z" },
      { run_id: R_A1, agent_id: A1, task_id: T_TESTS, status: "running", progress_note: null, continues_run_id: null, started_at: "2026-11-27T09:30:00.000Z" },
    ],
    claims: [
      { claim_id: id("clm_", 1), resource_key: "src/api/orders.ts", agent: { agent_id: B1, name: "Refactor API", owner_user_id: BOB }, run_id: R_B1, task: { task_id: T_API, title: "Refactor the order API" }, expires_at: "" },
      { claim_id: id("clm_", 2), resource_key: "checkout.ts", agent: { agent_id: B1, name: "Refactor API", owner_user_id: BOB }, run_id: R_B1, task: { task_id: T_API, title: "Refactor the order API" }, expires_at: "" },
    ],
    dependencies: [
      { dependency_id: id("dep_", 1), source_task_id: T_SCREEN, target_task_id: T_DESIGN, dependency_type: "blocks", status: "pending", target_status: "in_progress" },
      { dependency_id: id("dep_", 2), source_task_id: T_SCREEN, target_task_id: T_API, dependency_type: "blocks", status: "pending", target_status: "in_progress" },
      { dependency_id: id("dep_", 3), source_task_id: T_TESTS, target_task_id: T_DESIGN, dependency_type: "blocks", status: "satisfied", target_status: "done" },
    ],
    ready_tasks: [
      { task_id: T_SCREEN, title: "Build the payments screen", status: "ready", priority: "urgent" },
      { task_id: T_ORDERS, title: "Add orders endpoint", status: "ready", priority: "medium" },
      { task_id: id("task_", 9), title: "Write the changelog", status: "ready", priority: "low" },
    ],
    handoffs: [
      { run_id: R_OLD, agent_id: B2, task_id: T_ORDERS, status: "handed_off", progress_note: "Skeleton done; validation missing.", continues_run_id: null, started_at: "", ended_at: "2026-11-27T08:00:00.000Z" },
    ],
    tasks: [
      { task_id: T_API, title: "Refactor the order API", status: "in_progress", priority: "high" },
      { task_id: T_TESTS, title: "Test the orders endpoint", status: "in_progress", priority: "medium" },
      { task_id: T_DESIGN, title: "Design the payments API", status: "in_progress", priority: "medium" },
    ],
    messages: [],
    changesets: [],
  };
}

function member(userId: string, name: string, agents: CloudPresenceMember["agents"], lastSeen = "2026-11-27T10:00:00.000Z"): CloudPresenceMember {
  return {
    connection_id: `conn-${userId}-${lastSeen}`,
    user_id: userId,
    display_name: name,
    project_id: "proj_X",
    status: "active",
    active_file: null,
    cursor: null,
    selection: null,
    ...(agents ? { agents } : {}),
    last_seen: lastSeen,
  };
}

describe("team view model: grouping", () => {
  it("groups agents by person with your own group first, active agents first", () => {
    const model = buildTeamModel({ status: baseStatus(), presence: [], me: ALICE });
    expect(model.groups.map((g) => [g.name, g.isMe])).toEqual([
      ["Alice", true],
      ["Bob", false],
    ]);
    expect(model.groups[0]!.agents.map((a) => [a.name, a.state])).toEqual([
      ["Backend Agent", "working"],
      ["QA Agent", "offline"],
    ]);
    expect(model.groups[1]!.agents.map((a) => a.name)).toEqual(["Refactor API", "Docs Agent"]);
    expect(model.agentCount).toBe(4);
    expect(model.activeCount).toBe(2);
    expect(groupSummary(model.groups[1]!)).toBe("2 agents · 1 active");
  });

  it("puts the other person first when you are Bob, and copes with no signed-in user", () => {
    expect(buildTeamModel({ status: baseStatus(), presence: [], me: BOB }).groups[0]!.name).toBe("Bob");
    const anonymous = buildTeamModel({ status: baseStatus(), presence: [], me: null });
    expect(anonymous.groups.every((g) => !g.isMe)).toBe(true);
    expect(anonymous.groups.map((g) => g.name)).toEqual(["Alice", "Bob"]);
  });

  it("names the task, claims and last progress note of each agent", () => {
    const model = buildTeamModel({ status: baseStatus(), presence: [], me: ALICE });
    const refactor = model.groups[1]!.agents[0]!;
    expect(refactor.taskTitle).toBe("Refactor the order API");
    expect(refactor.claimedFiles).toEqual(["checkout.ts", "src/api/orders.ts"]);
    expect(refactor.progressNote).toBe("Split the router.\nNext: validation.");
    expect(model.groups[0]!.agents[0]!.thisDevice).toBe(true);
    // Idle and offline agents have no current task, even if the server row still had one.
    expect(model.groups[1]!.agents[1]!.taskTitle).toBeNull();
  });

  it("links only your own agents on this device to their local agent (Open run)", () => {
    const status = baseStatus();
    status.agents[1] = { ...status.agents[1]!, local_agent_id: "agent-local-1" };
    // A teammate's agent that claims this device and a local id is never linked.
    status.agents[2] = { ...status.agents[2]!, this_device: true, local_agent_id: "agent-local-1" };
    status.agents[3] = { ...status.agents[3]!, this_device: false, local_agent_id: "agent-local-2" };
    const model = buildTeamModel({ status, presence: [], me: ALICE });
    const byName = new Map(model.groups.flatMap((g) => g.agents).map((a) => [a.name, a.localAgentId]));
    expect(byName.get("Backend Agent")).toBe("agent-local-1");
    expect(byName.get("Refactor API")).toBeNull();
    expect(byName.get("QA Agent")).toBeNull();
    // An older main process sends no local id.
    expect(buildTeamModel({ status: baseStatus(), presence: [], me: ALICE }).groups[0]!.agents[0]!.localAgentId).toBeNull();
  });

  it("lists ready tasks and handoffs with the shared task id a pick-up starts on", () => {
    const model = buildTeamModel({ status: baseStatus(), presence: [], me: ALICE });
    expect(model.handoffs.map((h) => [h.taskId, h.taskTitle])).toEqual([[T_ORDERS, "Add orders endpoint"]]);
    expect(model.ready.map((r) => r.taskId)).toEqual([id("task_", 9)]);
  });

  it("falls back to presence names, then 'A teammate', when the server has no display name", () => {
    const status = baseStatus();
    status.agents = [agent(B1, "Refactor API", BOB, null, "working")];
    expect(buildTeamModel({ status, presence: [member(BOB, "Bob P.", [])], me: ALICE }).groups[0]!.name).toBe("Bob P.");
    expect(buildTeamModel({ status, presence: [], me: ALICE }).groups[0]!.name).toBe("A teammate");
  });

  it("maps server statuses onto view states; offline wins", () => {
    expect(agentState({ status: "working", online: true })).toBe("working");
    expect(agentState({ status: "waiting", online: true })).toBe("waiting");
    expect(agentState({ status: "blocked", online: true })).toBe("blocked");
    expect(agentState({ status: "idle", online: true })).toBe("idle");
    expect(agentState({ status: "working", online: false })).toBe("offline");
    expect(agentState({ status: "something-new", online: true })).toBe("idle");
  });
});

describe("team view model: presence", () => {
  it("merges the file and tool an agent is on into its row and the file marks", () => {
    const presence = [member(BOB, "Bob", [{ agent_id: B1, current_file: "src\\api\\router.ts", current_tool: "write_file" }])];
    const model = buildTeamModel({ status: baseStatus(), presence, me: ALICE });
    const refactor = model.groups[1]!.agents[0]!;
    expect([refactor.currentFile, refactor.currentTool]).toEqual(["src/api/router.ts", "write_file"]);
    const mark = model.marks.get("src/api/router.ts")![0]!;
    expect([mark.agentName, mark.ownerName, mark.editing, mark.claimed, mark.taskTitle]).toEqual(["Refactor API", "Bob", true, false, "Refactor the order API"]);
    expect(describeMark(mark)).toBe("Bob's agent ‘Refactor API’ is on this file (write_file) · Refactor the order API");
  });

  it("ignores a spoofed entry: another member's agent reported on my connection", () => {
    // Alice's connection claims Bob's agent is in a file; only Bob may report Bob's agents.
    const spoof = [member(ALICE, "Alice", [{ agent_id: B1, current_file: "secrets/plan.md", current_tool: "write_file" }])];
    const model = buildTeamModel({ status: baseStatus(), presence: spoof, me: BOB });
    expect(model.groups.flatMap((g) => g.agents).find((a) => a.agentId === B1)!.currentFile).toBeNull();
    expect(model.marks.has("secrets/plan.md")).toBe(false);
    expect(trustedPresence(baseStatus(), spoof).size).toBe(0);
  });

  it("ignores an agent id the server registry does not know", () => {
    const unknown = id("agt_", 99);
    const presence = [member(BOB, "Bob", [{ agent_id: unknown, current_file: "src/ghost.ts", current_tool: "read_file" }])];
    const model = buildTeamModel({ status: baseStatus(), presence, me: ALICE });
    expect(model.agentCount).toBe(4);
    expect(model.marks.has("src/ghost.ts")).toBe(false);
    expect(trustedPresence(baseStatus(), presence).has(unknown)).toBe(false);
  });

  it("lets canonical state win: no presence file for an idle or offline agent", () => {
    const presence = [
      member(BOB, "Bob", [{ agent_id: B2, current_file: "docs/readme.md", current_tool: "read_file" }]),
      member(ALICE, "Alice", [{ agent_id: A2, current_file: "src/qa.ts", current_tool: "write_file" }]),
    ];
    const model = buildTeamModel({ status: baseStatus(), presence, me: ALICE });
    expect(model.marks.has("docs/readme.md")).toBe(false);
    expect(model.marks.has("src/qa.ts")).toBe(false);
  });

  it("drops absolute, traversing and oversized paths, and tool names that are not identifiers", () => {
    const presence = [member(BOB, "Bob", [{ agent_id: B1, current_file: "C:/Users/bob/.ssh/id_rsa", current_tool: "<img src=x onerror=alert(1)>" }])];
    expect(trustedPresence(baseStatus(), presence).get(B1)).toEqual({ file: null, tool: null });
    expect(cleanPath("../etc/passwd")).toBeNull();
    expect(cleanPath("/etc/passwd")).toBeNull();
    expect(cleanPath("src/./a.ts")).toBeNull();
    expect(cleanPath(`src/${"a".repeat(600)}.ts`)).toBeNull();
    expect(cleanPath("./src\\a.ts")).toBe("src/a.ts");
  });

  it("uses the most recent connection when a person has two devices", () => {
    const presence = [
      member(BOB, "Bob", [{ agent_id: B1, current_file: "new.ts", current_tool: "write_file" }], "2026-11-27T10:05:00.000Z"),
      member(BOB, "Bob", [{ agent_id: B1, current_file: "old.ts", current_tool: "read_file" }], "2026-11-27T10:00:00.000Z"),
    ];
    expect(trustedPresence(baseStatus(), presence).get(B1)!.file).toBe("new.ts");
  });
});

describe("team view model: files, dependencies and handoffs", () => {
  it("marks claimed files with agent, owner and task, and the folders that contain them", () => {
    const model = buildTeamModel({ status: baseStatus(), presence: [], me: ALICE });
    const mark = model.marks.get("checkout.ts")![0]!;
    expect(describeMark(mark)).toBe("Bob's agent ‘Refactor API’ is editing this file · Refactor the order API");
    expect([...markedFolders(model.marks)].sort()).toEqual(["src", "src/api"]);
    expect(othersMarkOn(model.marks, "checkout.ts")!.agentId).toBe(B1);
    expect(othersMarkOn(model.marks, "README.md")).toBeNull();
    // Your own agents are not "another person's agent".
    expect(othersMarkOn(buildTeamModel({ status: baseStatus(), presence: [], me: BOB }).marks, "checkout.ts")).toBeNull();
    expect(describeMark({ ...mark, isMine: true })).toBe("Your agent ‘Refactor API’ is editing this file · Refactor the order API");
  });

  it("lists blocked tasks with what they wait on; satisfied dependencies do not block", () => {
    const model = buildTeamModel({ status: baseStatus(), presence: [], me: ALICE });
    expect(model.blocked).toHaveLength(1);
    const row = model.blocked[0]!;
    expect(row.title).toBe("Build the payments screen");
    expect(row.text).toBe("waiting on “Design the payments API” (in progress), “Refactor the order API” (in progress)");
    expect(dependencyText([{ taskId: "t", title: "another task", status: null }])).toBe("waiting on “another task” (unknown)");
  });

  it("shows a handoff that is ready for pickup with its note, once per task", () => {
    const status = baseStatus();
    status.handoffs = [...status.handoffs, { ...status.handoffs[0]!, run_id: id("run_", 7), progress_note: "older note" }];
    const model = buildTeamModel({ status, presence: [], me: ALICE });
    expect(model.handoffs).toHaveLength(1);
    const h = model.handoffs[0]!;
    expect(h.text).toBe("Bob's agent ‘Docs Agent’ handed off “Add orders endpoint”");
    expect(h.byText).toBe("Bob's agent ‘Docs Agent’ handed it off");
    expect(h.note).toBe("Skeleton done; validation missing.");
    // The handed-back task is not listed twice (handoff and ready).
    expect(model.ready.map((r) => r.title)).toEqual(["Write the changelog"]);
  });

  it("hides a handoff once someone picked the task up or it is done", () => {
    const picked = baseStatus();
    picked.runs.push({ run_id: id("run_", 8), agent_id: A2, task_id: T_ORDERS, status: "running", progress_note: null, continues_run_id: R_OLD, started_at: "" });
    expect(buildTeamModel({ status: picked, presence: [], me: ALICE }).handoffs).toHaveLength(0);
    const done = baseStatus();
    done.tasks.push({ task_id: T_ORDERS, title: "Add orders endpoint", status: "done", priority: "medium" });
    done.ready_tasks = done.ready_tasks.filter((t) => t.task_id !== T_ORDERS);
    expect(buildTeamModel({ status: done, presence: [], me: ALICE }).handoffs).toHaveLength(0);
  });

  it("words each kind of handoff", () => {
    const h = { agentName: "Refactor API", ownerName: "Bob", isMine: false, taskTitle: "X" };
    expect(handoffText({ ...h, status: "abandoned" })).toBe("Bob's agent ‘Refactor API’ went offline on “X”");
    expect(handoffText({ ...h, status: "cancelled" })).toBe("Bob's agent ‘Refactor API’ stopped on “X”");
    expect(handoffText({ ...h, status: "failed", isMine: true })).toBe("Your agent ‘Refactor API’ could not finish “X”");
    expect(handoffText({ ...h, ownerName: "James", status: "handed_off" })).toBe("James' agent ‘Refactor API’ handed off “X”");
    expect(handoffBy({ ...h, status: "abandoned" })).toBe("Bob's agent ‘Refactor API’ went offline");
    expect(handoffBy({ ...h, status: "something-new" }, false)).toBe("An agent left it");
  });

  it("works with an older main process that sends no handoffs or tasks", () => {
    const status = baseStatus() as Partial<TeamStatus>;
    delete status.handoffs;
    delete status.tasks;
    const model = buildTeamModel({ status: status as TeamStatus, presence: [], me: ALICE });
    expect(model.handoffs).toEqual([]);
    // Titles still come from claims and ready tasks.
    expect(model.groups[1]!.agents[0]!.taskTitle).toBe("Refactor the order API");
    expect(model.blocked[0]!.text).toContain("“another task”");
  });
});

describe("team view model: untrusted text", () => {
  it("caps names, titles and notes and strips control characters", () => {
    const status = baseStatus();
    status.agents[2] = { ...status.agents[2]!, name: `Evil\u0000\u001b[31m${"x".repeat(500)}` };
    status.runs[0] = { ...status.runs[0]!, progress_note: "n".repeat(10_000) };
    status.tasks[0] = { ...status.tasks[0]!, title: "t".repeat(1000) };
    const model = buildTeamModel({ status, presence: [], me: ALICE });
    const row = model.groups[1]!.agents[0]!;
    expect(row.name.length).toBeLessThanOrEqual(80);
    expect(row.name).not.toMatch(/[\u0000-\u001f]/);
    expect(row.progressNote!.length).toBeLessThanOrEqual(4000);
    expect(row.taskTitle!.length).toBeLessThanOrEqual(300);
    expect(cap("a\nb", 10, true)).toBe("a\nb");
    expect(cap("a\nb", 10)).toBe("a b");
    expect(cap(null, 10)).toBe("");
  });

  it("keeps markup as plain text (rendered by React as text, never as HTML)", () => {
    const status = baseStatus();
    status.agents[2] = { ...status.agents[2]!, name: "<script>alert(1)</script>" };
    const model = buildTeamModel({ status, presence: [], me: ALICE });
    expect(model.groups[1]!.agents[0]!.name).toBe("<script>alert(1)</script>");
  });
});

describe("live agent edits: who made a change (slice 5)", () => {
  it("names the agent only when the team registry says it belongs to the member who sent it", () => {
    const status = baseStatus();
    const author = agentEditAuthor(status, [], { agentId: B1, userId: BOB }, ALICE);
    expect(author).toMatchObject({
      agentId: B1,
      agentName: "Refactor API",
      ownerName: "Bob",
      isMine: false,
      phrase: "Bob's agent ‘Refactor API’",
      tag: "Refactor API · Bob",
      taskTitle: "Refactor the order API",
    });
    expect(agentEditText(author!, { first: 12, last: 12 })).toBe("Bob's agent ‘Refactor API’ changed line 12");
    expect(agentEditText(author!, { first: 3, last: 5 })).toBe("Bob's agent ‘Refactor API’ changed lines 3–5");
    expect(agentEditText(author!, null)).toBe("Bob's agent ‘Refactor API’ changed this file");
    // A full display name shows as its first name in the pointer pill, as on the website.
    const full = { ...status, agents: status.agents.map((a) => (a.agent_id === B1 ? { ...a, owner: { ...a.owner, display_name: "Bob Reviewer" } } : a)) };
    expect(agentEditAuthor(full, [], { agentId: B1, userId: BOB }, ALICE)?.tag).toBe("Refactor API · Bob");
    // Your own agent (e.g. on another of your devices).
    expect(agentEditAuthor(status, [], { agentId: A1, userId: ALICE }, ALICE)).toMatchObject({ isMine: true, phrase: "Your agent ‘Backend Agent’", tag: "Backend Agent · you" });
  });

  it("labels this device's own agent as yours, with its name capped and a fallback", () => {
    expect(localAgentEditAuthor("local_1", "Agent 1")).toEqual({
      agentId: "local_1",
      agentName: "Agent 1",
      ownerName: "you",
      isMine: true,
      phrase: "Your agent ‘Agent 1’",
      tag: "Agent 1 · you",
      taskTitle: null,
    });
    expect(localAgentEditAuthor("local_1", "").tag).toBe("Agent · you");
    expect(localAgentEditAuthor("local_1", "x".repeat(500)).agentName.length).toBeLessThanOrEqual(80);
  });

  it("does not attribute a change to an agent the sender does not own, or that is not registered", () => {
    const status = baseStatus();
    // Bob's connection claims Alice's agent made his edit: not believed.
    expect(agentEditAuthor(status, [], { agentId: A1, userId: BOB }, ALICE)).toBeNull();
    expect(agentEditAuthor(status, [], { agentId: id("agt_", 99), userId: BOB }, ALICE)).toBeNull();
    expect(agentEditAuthor(status, [], null, ALICE)).toBeNull();
    expect(agentEditAuthor(status, [], undefined, ALICE)).toBeNull();
  });

  it("caps and cleans teammate names, falling back to presence for the owner", () => {
    const status = baseStatus();
    status.agents[2] = { ...status.agents[2]!, name: `Evil\u0007${"x".repeat(200)}`, owner: { user_id: BOB, display_name: null } };
    const author = agentEditAuthor(status, [member(BOB, "Bob from presence", undefined)], { agentId: B1, userId: BOB }, ALICE)!;
    expect(author.agentName.length).toBeLessThanOrEqual(80);
    expect(author.agentName).not.toMatch(/[\u0000-\u001f]/);
    expect(author.ownerName).toBe("Bob from presence");
    const nobody = agentEditAuthor(status, [], { agentId: B1, userId: BOB }, ALICE)!;
    expect(nobody.phrase.startsWith("A teammate's agent")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------- slice 6

const W = id("task_", 20);
const S_TYPES = id("task_", 21);
const S_API = id("task_", 22);
const S_UI = id("task_", 23);
const S_TESTS = id("task_", 24);
const R_API = id("run_", 20);

/** "Add order discounts": types (done by Alice's agent) → API (Bob's agent on it) → UI and tests (waiting). */
function workStatus(): TeamStatus {
  const status = baseStatus();
  status.tasks = [
    ...(status.tasks ?? []),
    { task_id: W, title: "Add order discounts", status: "backlog", priority: "medium", parent_task_id: null, assignee: null },
    { task_id: S_TYPES, title: "Add the discount types", status: "done", priority: "high", parent_task_id: W, assignee: { type: "agent", id: A1 } },
    { task_id: S_API, title: "Add the discount API", status: "in_progress", priority: "medium", parent_task_id: W, assignee: { type: "agent", id: B2 } },
    { task_id: S_UI, title: "Show discounts in the cart", status: "ready", priority: "high", parent_task_id: W, assignee: null },
    { task_id: S_TESTS, title: "Test the discount API", status: "ready", priority: "medium", parent_task_id: W, assignee: { type: "agent", id: B1 } },
  ];
  status.runs = [...status.runs, { run_id: R_API, agent_id: B2, task_id: S_API, status: "running", progress_note: null, continues_run_id: null, started_at: "" }];
  status.dependencies = [
    ...status.dependencies,
    { dependency_id: id("dep_", 20), source_task_id: S_API, target_task_id: S_TYPES, dependency_type: "blocks", status: "satisfied", target_status: "done" },
    { dependency_id: id("dep_", 21), source_task_id: S_UI, target_task_id: S_API, dependency_type: "blocks", status: "pending", target_status: "in_progress" },
    { dependency_id: id("dep_", 22), source_task_id: S_TESTS, target_task_id: S_API, dependency_type: "blocks", status: "pending", target_status: "in_progress" },
  ];
  status.ready_tasks = [
    ...status.ready_tasks,
    { task_id: S_UI, title: "Show discounts in the cart", status: "ready", priority: "high", parent_task_id: W, assignee: null },
    { task_id: S_TESTS, title: "Test the discount API", status: "ready", priority: "medium", parent_task_id: W, assignee: { type: "agent", id: B1 } },
  ];
  status.messages = [
    // Newest first, as the server sends them.
    {
      message_id: id("msg_", 2),
      from: { type: "human", agent_id: null, agent_name: null, user_id: ALICE, user_name: "Alice" },
      to_agent: null,
      work_task_id: W,
      task_id: null,
      message_type: "note",
      body: "Use the shared money formatter.",
      delivered_at: null,
      created_at: "2026-11-27T10:02:00.000Z",
    },
    {
      message_id: id("msg_", 1),
      from: { type: "agent", agent_id: B2, agent_name: "Docs Agent", user_id: BOB, user_name: "Bob" },
      to_agent: { agent_id: A1, name: "Backend Agent", owner_user_id: ALICE, owner_name: "Alice" },
      work_task_id: W,
      task_id: S_API,
      message_type: "dependency_notice",
      body: "POST /orders/:id/discount returns { total }.\nSecond line.",
      delivered_at: "2026-11-27T10:01:30.000Z",
      created_at: "2026-11-27T10:01:00.000Z",
    },
  ];
  return status;
}

describe("team view model: shared work items (slice 6)", () => {
  it("shows a work item with each subtask's state, the agent on it or that did it, and what it waits on", () => {
    const [work, ...rest] = buildWorkItems(workStatus(), [], ALICE);
    expect(rest).toEqual([]);
    expect(work).toMatchObject({ taskId: W, title: "Add order discounts", done: 1, total: 4, progressText: "1 of 4 done" });
    const byId = new Map(work!.subtasks.map((s) => [s.taskId, s]));
    expect(byId.get(S_TYPES)).toMatchObject({ state: "done", description: "done · Your agent ‘Backend Agent’" });
    expect(byId.get(S_API)).toMatchObject({ state: "working", description: "Bob's agent ‘Docs Agent’ is on it" });
    expect(byId.get(S_UI)).toMatchObject({ state: "waiting", description: "waiting on “Add the discount API” (in progress)", reservedFor: null });
    expect(byId.get(S_TESTS)!.reservedFor).toMatchObject({ agentId: B1, phrase: "Bob's agent ‘Refactor API’" });
    expect(byId.get(S_TESTS)!.description).toBe("waiting on “Add the discount API” (in progress) · for Bob's agent ‘Refactor API’");
    // The work flows in order: on it, then waiting, then done.
    expect(work!.subtasks.map((s) => s.state)).toEqual(["working", "waiting", "waiting", "done"]);
  });

  it("lists the messages about the work oldest first, naming senders only from the registry", () => {
    const [work] = buildWorkItems(workStatus(), [], ALICE);
    expect(work!.messages.map((m) => [m.from, m.to, m.kind])).toEqual([
      ["Bob's agent ‘Docs Agent’", "Your agent ‘Backend Agent’", "dependency_notice"],
      ["You", "everyone on this work", "note"],
    ]);
    expect(work!.messages[0]!.text).toBe("POST /orders/:id/discount returns { total }.\nSecond line.");
    // A message claiming to be from an agent its sender does not own is not attributed to it.
    const status = workStatus();
    status.messages[1] = { ...status.messages[1]!, from: { type: "agent", agent_id: A1, agent_name: "Backend Agent", user_id: BOB, user_name: "Bob" } };
    expect(buildWorkItems(status, [], ALICE)[0]!.messages[0]!.from).toBe("Bob's agent");
  });

  it("keeps subtasks out of Blocked and Ready (they show under their work item); other tasks stay", () => {
    const model = buildTeamModel({ status: workStatus(), presence: [], me: ALICE });
    expect(model.work).toHaveLength(1);
    const listed = [...model.blocked.map((b) => b.taskId), ...model.ready.map((r) => r.taskId)];
    for (const sub of [S_TYPES, S_API, S_UI, S_TESTS]) expect(listed).not.toContain(sub);
    expect(model.blocked.map((b) => b.taskId)).toEqual([T_SCREEN]);
    expect(model.ready.map((r) => r.taskId)).toContain(id("task_", 9));
  });

  it("finished work says so; a work item just created here shows before it has subtasks", () => {
    const status = workStatus();
    status.tasks = status.tasks.map((t) => (t.parent_task_id === W ? { ...t, status: "done" } : t));
    status.runs = status.runs.filter((r) => r.task_id !== S_API);
    status.dependencies = status.dependencies.map((d) => (d.target_task_id === S_API ? { ...d, status: "satisfied" as const, target_status: "done" } : d));
    status.ready_tasks = status.ready_tasks.filter((t) => t.parent_task_id !== W);
    expect(buildWorkItems(status, [], ALICE)[0]).toMatchObject({ done: 4, total: 4, progressText: "All 4 done" });

    const fresh = id("task_", 30);
    status.tasks = [...status.tasks, { task_id: fresh, title: "Gift cards", status: "backlog", priority: "medium", parent_task_id: null, assignee: null }];
    expect(buildWorkItems(status, [], ALICE).map((w) => w.taskId)).toEqual([W]);
    const withLocal = buildWorkItems(status, [], ALICE, [fresh, id("task_", 99)]);
    // Unfinished work first; unknown ids are ignored.
    expect(withLocal.map((w) => [w.taskId, w.progressText])).toEqual([
      [fresh, "No subtasks yet"],
      [W, "All 4 done"],
    ]);
  });

  it("caps and cleans teammate text in work items and messages", () => {
    const status = workStatus();
    status.tasks = status.tasks.map((t) => (t.task_id === S_UI ? { ...t, title: `UI\u0007${"x".repeat(400)}` } : t));
    status.messages[0] = { ...status.messages[0]!, body: `hi\u0000there ${"y".repeat(5000)}` };
    const [work] = buildWorkItems(status, [], ALICE);
    const ui = work!.subtasks.find((s) => s.taskId === S_UI)!;
    expect(ui.title.length).toBeLessThanOrEqual(300);
    expect(ui.title).not.toMatch(/[\u0000-\u001f]/);
    const last = work!.messages[work!.messages.length - 1]!;
    expect(last.text.length).toBeLessThanOrEqual(2000);
    expect(last.text.startsWith("hi there")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------- slice 7

const CS = id("chs_", 1);

function changeset(extra: Partial<TeamStatus["changesets"][number]> = {}): TeamStatus["changesets"][number] {
  return {
    changeset_id: CS,
    run_id: id("run_", 40),
    task_id: S_API,
    work_task_id: W,
    agent: { agent_id: B2, name: "Docs Agent", owner_user_id: BOB, owner_name: "Bob" },
    kind: "complete",
    file_count: 3,
    withheld_count: 0,
    withheld: [],
    created_at: "2026-11-30T10:00:00.000Z",
    expires_at: null,
    expired: false,
    local: null,
    ...extra,
  };
}

const local = (extra: Partial<NonNullable<TeamStatus["changesets"][number]["local"]>> = {}) => ({
  status: "done" as const,
  applied: 3,
  merged: 0,
  already: 0,
  conflicts: 0,
  refused: 0,
  applied_at: 1,
  ...extra,
});

describe("team view model: changesets between devices (slice 7)", () => {
  it("shows the code a subtask's run shared, and how it stands on this device", () => {
    const status = workStatus();
    status.changesets = [changeset()];
    const api = buildWorkItems(status, [], ALICE)[0]!.subtasks.find((s) => s.taskId === S_API)!;
    expect(api.changeset).toMatchObject({ changesetId: CS, state: "not_applied", text: "3 files · not applied here", byMe: false, canApply: true, by: "Bob's agent ‘Docs Agent’" });
    // Subtasks without a changeset have none.
    expect(buildWorkItems(status, [], ALICE)[0]!.subtasks.find((s) => s.taskId === S_UI)!.changeset).toBeNull();
  });

  it("words each state: applied, merged, conflicts, partly applied, yours, expired, withheld", () => {
    const cases: Array<[Partial<TeamStatus["changesets"][number]>, string | null, string, string, boolean]> = [
      [{ local: local() }, ALICE, "applied", "3 files · applied here", false],
      [{ local: local({ merged: 1, applied: 2 }) }, ALICE, "merged", "3 files · merged", false],
      [{ local: local({ conflicts: 2, applied: 1 }) }, ALICE, "conflict", "3 files · 2 conflicts", true],
      [{ local: local({ status: "incomplete", refused: 1 }) }, ALICE, "incomplete", "3 files · partly applied", true],
      [{}, BOB, "yours", "3 files · shared by you", false],
      [{ expired: true }, ALICE, "expired", "3 files · no longer kept", false],
      [{ withheld_count: 1, file_count: 2 }, ALICE, "not_applied", "2 files · not applied here · 1 not shared", true],
      [{ file_count: 1, withheld_count: 1 }, null, "not_applied", "1 file · not applied here · 1 not shared", true],
      [{ file_count: 0, withheld_count: 1 }, ALICE, "empty", "No files · nothing shared · 1 not shared", false],
    ];
    for (const [extra, me, state, text, canApply] of cases) {
      expect(describeChangeset(changeset(extra), me), JSON.stringify(extra)).toMatchObject({ state, text, canApply });
    }
  });

  it("prefers the completed run's changeset over a handed-off partial one", () => {
    const status = workStatus();
    status.changesets = [changeset({ changeset_id: id("chs_", 2), kind: "partial", file_count: 1 }), changeset({ kind: "complete" })];
    const api = buildWorkItems(status, [], ALICE)[0]!.subtasks.find((s) => s.taskId === S_API)!;
    expect(api.changeset!.changesetId).toBe(CS);
    status.changesets = [changeset({ changeset_id: id("chs_", 2), kind: "partial", file_count: 1 })];
    expect(buildWorkItems(status, [], ALICE)[0]!.subtasks.find((s) => s.taskId === S_API)!.changeset).toMatchObject({ kind: "partial", text: "1 file · not applied here" });
  });

  it("works with an older main process that sends no changesets, and caps teammate names", () => {
    const status = workStatus();
    delete (status as Partial<TeamStatus>).changesets;
    expect(buildWorkItems(status, [], ALICE)[0]!.subtasks.every((s) => s.changeset === null)).toBe(true);
    const long = describeChangeset(changeset({ agent: { agent_id: B2, name: `X\u0007${"n".repeat(200)}`, owner_user_id: BOB, owner_name: null } }), ALICE, "Bob");
    expect(long.by.length).toBeLessThan(120);
    expect(long.by).not.toMatch(/[\u0000-\u001f]/);
    expect(long.by.startsWith("Bob's agent")).toBe(true);
  });
});
