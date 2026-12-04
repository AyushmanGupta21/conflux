import { describe, expect, it } from "vitest";
import type { TeamDependency } from "@conflux/ipc";
import type { AgentRunView, AgentTimelineItem } from "../agent/agentStore";
import type { SessionCard } from "../sessions/sessionsModel";
import type { TeamAgentRow, TeamViewModel, WorkItemRow, WorkSubtaskRow } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";
import { layoutMap } from "./layout";
import { buildAgentsMap, isEmptyMap, nodeDescription, sessionActivity, type AgentsMapInput } from "./mapModel";

const EMPTY: AgentRunView = { activeRun: null, activeTask: null, activeFilePath: null, timeline: [], pendingApproval: null, chainPending: false };

function session(id: string, title: string, over: Partial<SessionCard> = {}): SessionCard {
  return {
    key: `session:${id}`,
    kind: "session",
    id,
    title,
    subtitle: null,
    status: "idle",
    model: "Auto",
    files: [],
    people: [{ id: "u-me", name: "Ada", hue: teammateHue("u-me") }],
    mine: true,
    lastActivity: 0,
    progress: null,
    device: null,
    localAgentId: id,
    ...over,
  };
}

function teamRow(over: Partial<TeamAgentRow>): TeamAgentRow {
  return {
    agentId: "ta",
    name: "Agent",
    role: "general",
    ownerId: "u-bob",
    ownerName: "Bob",
    isMine: false,
    thisDevice: false,
    localAgentId: null,
    state: "idle",
    taskId: null,
    taskTitle: null,
    currentFile: null,
    currentTool: null,
    claimedFiles: [],
    progressNote: null,
    ...over,
  };
}

function subtask(id: string, title: string, state: WorkSubtaskRow["state"], agentId: string | null = null, over: Partial<WorkSubtaskRow> = {}): WorkSubtaskRow {
  return {
    taskId: id,
    title,
    status: state === "done" ? "done" : "in_progress",
    state,
    agent: agentId ? { agentId, name: agentId, ownerName: "Bob", isMine: false, phrase: `Bob's agent ‘${agentId}’` } : null,
    reservedFor: null,
    waitingOn: [],
    description: `${state} description`,
    changeset: null,
    ...over,
  };
}

function work(taskId: string, title: string, subtasks: WorkSubtaskRow[], over: Partial<WorkItemRow> = {}): WorkItemRow {
  const done = subtasks.filter((s) => s.state === "done").length;
  return { taskId, title, status: "in_progress", subtasks, done, total: subtasks.length, progressText: `${done} of ${subtasks.length} done`, messages: [], ...over };
}

function teamModel(agents: TeamAgentRow[], workItems: WorkItemRow[] = []): TeamViewModel {
  const groups = new Map<string, TeamViewModel["groups"][number]>();
  for (const a of agents) {
    const g = groups.get(a.ownerId) ?? { userId: a.ownerId, name: a.ownerName, isMe: a.isMine, agents: [], active: 0 };
    g.agents.push(a);
    groups.set(a.ownerId, g);
  }
  return { groups: [...groups.values()], work: workItems, blocked: [], handoffs: [], ready: [], marks: new Map(), agentCount: agents.length, activeCount: 0 };
}

function dep(id: string, waits: string, on: string, status: TeamDependency["status"]): TeamDependency {
  return { dependency_id: id, source_task_id: waits, target_task_id: on, dependency_type: "blocks", status, target_status: null };
}

function input(over: Partial<AgentsMapInput> = {}): AgentsMapInput {
  return { projectName: "demo", linked: true, sessions: [session("a1", "Agent 1")], team: null, ...over };
}

describe("buildAgentsMap", () => {
  it("local only: the project and this device's sessions, with model and activity", () => {
    const graph = buildAgentsMap(
      input({
        linked: false,
        sessions: [session("a1", "Agent 1", { status: "approval", subtitle: "Create hello.txt" }), session("a2", "Agent 2", { status: "working" })],
        activity: { a2: "Running npm test" },
        // A team model from before the folder was unlinked is not shown.
        team: teamModel([teamRow({ agentId: "bob1" })]),
      }),
    );
    expect(graph.nodes.map((n) => n.key)).toEqual(["project", "session:a1", "session:a2"]);
    const [project, a1, a2] = graph.nodes;
    expect(project).toMatchObject({ kind: "project", title: "demo", label: "Local only", activity: "2 agents · 2 working", parent: null });
    expect(a1).toMatchObject({ kind: "agent", parent: "project", status: "approval", model: "Auto", activity: "Create hello.txt", label: "Ada · this device", open: { kind: "session", agentId: "a1" } });
    expect(a1!.owner).toEqual({ id: "u-me", name: "Ada", hue: teammateHue("u-me") });
    expect(a2).toMatchObject({ status: "running", activity: "Running npm test" });
    expect(graph.edges).toEqual([
      { key: "tree:session:a1", from: "project", to: "session:a1", kind: "tree" },
      { key: "tree:session:a2", from: "project", to: "session:a2", kind: "tree" },
    ]);
  });

  it("is empty with no session and no team", () => {
    expect(isEmptyMap(buildAgentsMap(input({ sessions: [] })))).toBe(true);
    expect(isEmptyMap(buildAgentsMap(input()))).toBe(false);
  });

  it("linked: work → subtasks → the agents on them; teammates' agents in their colour", () => {
    const team = teamModel(
      [
        teamRow({ agentId: "here", ownerId: "u-me", ownerName: "Ada", isMine: true, thisDevice: true, localAgentId: "a1", state: "working", taskId: "s2" }),
        teamRow({ agentId: "bob1", name: "API", state: "working", taskId: "s1", currentFile: "src/api.ts", currentTool: "write_file" }),
        teamRow({ agentId: "cy1", name: "Docs", ownerId: "u-cy", ownerName: "Cy", state: "idle" }),
      ],
      [work("w1", "Discounts", [subtask("s2", "Write tests", "working", "here"), subtask("s1", "Add endpoint", "working", "bob1"), subtask("s3", "Old", "cancelled")])],
    );
    const graph = buildAgentsMap(input({ team }));
    // Titles in order (not status), work and subtasks before agents, depth first.
    expect(graph.nodes.map((n) => n.key)).toEqual(["project", "work:w1", "task:s1", "agent:bob1", "task:s2", "session:a1", "agent:cy1"]);
    const node = (key: string) => graph.nodes.find((n) => n.key === key)!;
    // Your agent on this device is the session node, hung under its subtask.
    expect(node("session:a1")).toMatchObject({ parent: "task:s2", model: "Auto", open: { kind: "session", agentId: "a1" } });
    expect(node("agent:bob1")).toMatchObject({
      parent: "task:s1",
      label: "Bob · another device",
      status: "running",
      activity: "write_file · src/api.ts",
      model: null,
      open: { kind: "team", testId: "team-agent-bob1" },
    });
    expect(node("agent:bob1").owner).toEqual({ id: "u-bob", name: "Bob", hue: teammateHue("u-bob") });
    expect(node("agent:cy1")).toMatchObject({ parent: "project", status: "idle" });
    expect(node("task:s1")).toMatchObject({ kind: "subtask", parent: "work:w1", status: "running", open: { kind: "team", testId: "team-subtask-s1" } });
    expect(node("task:s1").owner).toMatchObject({ id: "u-bob" });
    expect(node("work:w1")).toMatchObject({ status: "running", activity: "0 of 3 done", open: { kind: "team", testId: "team-work-w1" } });
    expect(node("project")).toMatchObject({ label: "Shared project", activity: "1 work item · 3 agents · 1 working" });
  });

  it("dependency edges between tasks on the map: dashed while blocked, solid once satisfied", () => {
    const team = teamModel([], [work("w1", "Feature", [subtask("s1", "API", "working"), subtask("s2", "UI", "waiting"), subtask("s3", "Docs", "ready")])]);
    const graph = buildAgentsMap(
      input({
        team,
        dependencies: [dep("d1", "s2", "s1", "pending"), dep("d2", "s3", "s1", "satisfied"), dep("d3", "s2", "elsewhere", "pending"), dep("d1", "s2", "s1", "pending")],
      }),
    );
    const deps = graph.edges.filter((e) => e.kind !== "tree");
    expect(deps).toEqual([
      { key: "dep:d1", from: "task:s1", to: "task:s2", kind: "blocked" },
      { key: "dep:d2", from: "task:s1", to: "task:s3", kind: "dependency" },
    ]);
  });

  it("no team edges or nodes when not linked, even with dependencies", () => {
    const team = teamModel([], [work("w1", "Feature", [subtask("s1", "API", "working"), subtask("s2", "UI", "waiting")])]);
    const graph = buildAgentsMap(input({ linked: false, team, dependencies: [dep("d1", "s2", "s1", "pending")] }));
    expect(graph.nodes.map((n) => n.kind)).toEqual(["project", "agent"]);
    expect(graph.edges.every((e) => e.kind === "tree")).toBe(true);
  });

  it("a status change alone moves nothing (same order, same parents, same layout)", () => {
    const before = teamModel([teamRow({ agentId: "bob1", state: "working", taskId: "s1" })], [work("w1", "Feature", [subtask("s1", "API", "working", "bob1"), subtask("s2", "UI", "ready")])]);
    const after = teamModel([teamRow({ agentId: "bob1", state: "waiting", taskId: "s1" })], [work("w1", "Feature", [subtask("s2", "UI", "working"), subtask("s1", "API", "working", "bob1")])]);
    const g1 = buildAgentsMap(input({ team: before, sessions: [session("a1", "Agent 1", { status: "idle" })] }));
    const g2 = buildAgentsMap(input({ team: after, sessions: [session("a1", "Agent 1", { status: "working" })], previousParents: g1.parents }));
    const shape = (g: typeof g1) => g.nodes.map((n) => ({ key: n.key, parent: n.parent, kind: n.kind }));
    expect(shape(g2)).toEqual(shape(g1));
    expect([...layoutMap(shape(g2)).boxes]).toEqual([...layoutMap(shape(g1)).boxes]);
    expect(g2.nodes.find((n) => n.key === "agent:bob1")!.status).toBe("waiting");
  });

  it("an agent that leaves its task stays beside it (previous parent) instead of jumping to the project", () => {
    const on = teamModel([teamRow({ agentId: "bob1", state: "working", taskId: "s1" })], [work("w1", "Feature", [subtask("s1", "API", "working", "bob1")])]);
    const g1 = buildAgentsMap(input({ team: on }));
    expect(g1.parents.get("agent:bob1")).toBe("task:s1");
    // Finished: idle, and the done subtask no longer names it (unassigned).
    const off = teamModel([teamRow({ agentId: "bob1", state: "idle" })], [work("w1", "Feature", [subtask("s1", "API", "done")])]);
    expect(buildAgentsMap(input({ team: off })).parents.get("agent:bob1")).toBe("project");
    expect(buildAgentsMap(input({ team: off, previousParents: g1.parents })).parents.get("agent:bob1")).toBe("task:s1");
    // Its current task always wins over where it was.
    const moved = teamModel([teamRow({ agentId: "bob1", state: "working", taskId: "s2" })], [work("w1", "Feature", [subtask("s1", "API", "done"), subtask("s2", "UI", "working", "bob1")])]);
    expect(buildAgentsMap(input({ team: moved, previousParents: g1.parents })).parents.get("agent:bob1")).toBe("task:s2");
    // A previous parent that is gone is ignored.
    expect(buildAgentsMap(input({ team: teamModel([teamRow({ agentId: "bob1" })]), previousParents: g1.parents })).parents.get("agent:bob1")).toBe("project");
  });

  it("an agent done with a subtask hangs from it when it is on nothing else", () => {
    const team = teamModel([teamRow({ agentId: "bob1", state: "idle" })], [work("w1", "Feature", [subtask("s1", "API", "done", "bob1")])]);
    const graph = buildAgentsMap(input({ team }));
    expect(graph.parents.get("agent:bob1")).toBe("task:s1");
    expect(graph.nodes.find((n) => n.key === "task:s1")!.status).toBe("done");
    expect(graph.nodes.find((n) => n.key === "work:w1")!.status).toBe("done");
  });

  it("your agents on another device are yours; this device's without a session are left out", () => {
    const team = teamModel([
      teamRow({ agentId: "laptop", name: "Laptop", ownerId: "u-me", ownerName: "Ada", isMine: true }),
      teamRow({ agentId: "ghost", ownerId: "u-me", ownerName: "Ada", isMine: true, thisDevice: true, localAgentId: "closed" }),
    ]);
    const graph = buildAgentsMap(input({ team }));
    expect(graph.nodes.map((n) => n.key)).toEqual(["project", "session:a1", "agent:laptop"]);
    expect(graph.nodes.find((n) => n.key === "agent:laptop")).toMatchObject({ label: "You · another device" });
  });

  it("describes a node for assistive tech", () => {
    const graph = buildAgentsMap(input({ sessions: [session("a1", "Agent 1", { status: "working" })], activity: { a1: "Editing a.ts" } }));
    expect(nodeDescription(graph.nodes[1]!)).toBe("agent · Running · Ada · this device · Auto · Editing a.ts");
    expect(nodeDescription(graph.nodes[0]!)).toBe("project · 1 agent · 1 working");
  });
});

function tl(type: AgentTimelineItem["type"], over: Partial<AgentTimelineItem> = {}): AgentTimelineItem {
  return { id: `${type}-${Math.random()}`, type, title: type, timestamp: 1, ...over };
}

describe("sessionActivity", () => {
  it("says what the session is doing from its latest row", () => {
    expect(sessionActivity(undefined)).toBeNull();
    expect(sessionActivity(EMPTY)).toBeNull();
    expect(sessionActivity({ ...EMPTY, timeline: [tl("user_task", { title: "Do it" })] })).toBeNull();
    expect(sessionActivity({ ...EMPTY, timeline: [tl("thought")] })).toBe("Thinking");
    expect(sessionActivity({ ...EMPTY, timeline: [tl("tool_call", { toolName: "write_file", input: { relativePath: "a.ts" }, status: "running" })] })).toBe("Editing a.ts");
    expect(sessionActivity({ ...EMPTY, timeline: [tl("tool_call", { toolName: "write_file", input: { relativePath: "a.ts" }, status: "completed" })] })).toBe("Edited a.ts");
    expect(sessionActivity({ ...EMPTY, timeline: [tl("tool_call", { toolName: "read_file", input: { relativePath: "README.md" }, status: "completed" })] })).toBe("Read README.md");
    expect(sessionActivity({ ...EMPTY, timeline: [tl("run_status", { title: "Run completed" }), tl("run_status", { title: "Run started" })] })).toBe("Run completed");
  });

  it("an approval wins", () => {
    const view = { ...EMPTY, timeline: [tl("thought")], pendingApproval: { toolCallId: "t", toolName: "write_file", input: {}, risk: "high" as const } };
    expect(sessionActivity(view)).toBe("Approve write_file");
  });

  it("is a single capped line of text", () => {
    const view = { ...EMPTY, timeline: [tl("tool_call", { toolName: "write_file", input: { relativePath: `x\n${"a".repeat(400)}` }, status: "running" })] };
    const line = sessionActivity(view)!;
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThanOrEqual(140);
  });
});
