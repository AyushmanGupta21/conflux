import { describe, expect, it } from "vitest";
import type { Agent, AgentRun } from "@conflux/ipc";
import type { AgentRunView, AgentTimelineItem } from "../agent/agentStore";
import type { TeamAgentRow, TeamViewModel, WorkItemRow, WorkSubtaskRow } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";
import {
  buildOwnSessionCards,
  buildTeamCards,
  filesSummary,
  filesTouched,
  selectCards,
  sessionStatus,
  type OwnSessionsInput,
  type SessionCard,
} from "./sessionsModel";

const EMPTY: AgentRunView = { activeRun: null, activeTask: null, activeFilePath: null, timeline: [], pendingApproval: null, chainPending: false };

function agent(id: string, name: string, extra: Partial<Agent> = {}): Agent {
  return {
    agentId: id,
    projectId: "p1",
    name,
    role: "general",
    status: "idle",
    runtimeType: "local",
    capabilities: [],
    permissions: {},
    currentTaskId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...extra,
  };
}

function run(agentId: string, status: AgentRun["status"], startedAt = 5_000): AgentRun {
  return { runId: `run-${agentId}-${startedAt}`, agentId, projectId: "p1", taskId: "t1", status, modelProvider: "mock", modelName: "mock-v1", startedAt, endedAt: null, failureCode: null, failureMessage: null };
}

function item(type: AgentTimelineItem["type"], title: string, timestamp: number, detail?: string): AgentTimelineItem {
  return { id: `${type}-${timestamp}`, type, title, timestamp, ...(detail ? { detail } : {}) };
}

function ownInput(over: Partial<OwnSessionsInput> = {}): OwnSessionsInput {
  return {
    agents: [agent("a1", "Agent 1")],
    selectedAgentId: "a1",
    selectedView: EMPTY,
    views: {},
    history: [],
    modelLabels: { a1: "Auto" },
    me: { id: "u-me", name: "Ada" },
    ...over,
  };
}

describe("sessionStatus", () => {
  it("maps runs, approvals and agent statuses onto the five card states", () => {
    expect(sessionStatus({ status: "idle" }, undefined)).toBe("idle");
    expect(sessionStatus({ status: "idle" }, { ...EMPTY, activeRun: run("a1", "running") })).toBe("working");
    expect(sessionStatus({ status: "working" }, { ...EMPTY, activeRun: run("a1", "running"), pendingApproval: { toolCallId: "c", toolName: "write_file", input: {}, risk: "high" } })).toBe("approval");
    expect(sessionStatus({ status: "idle" }, { ...EMPTY, activeRun: run("a1", "paused") })).toBe("waiting");
    expect(sessionStatus({ status: "idle" }, { ...EMPTY, activeRun: run("a1", "failed") })).toBe("failed");
    expect(sessionStatus({ status: "idle" }, { ...EMPTY, activeRun: run("a1", "completed") })).toBe("idle");
    // Between two runs of a keep-working chain it is still working.
    expect(sessionStatus({ status: "idle" }, { ...EMPTY, activeRun: run("a1", "completed"), chainPending: true })).toBe("working");
    expect(sessionStatus({ status: "waiting_approval" }, EMPTY)).toBe("approval");
    expect(sessionStatus({ status: "blocked" }, EMPTY)).toBe("waiting");
    expect(sessionStatus({ status: "offline" }, EMPTY)).toBe("offline");
  });
});

describe("filesTouched / filesSummary", () => {
  it("keeps each changed path once, most recent last, and ignores live-share rows", () => {
    const timeline = [
      item("file_change", "File created: a.ts", 1, "a.ts"),
      item("file_change", "Shared live", 2, "2 teammates saw it"),
      item("file_change", "File modified: src/b.ts", 3, "src/b.ts"),
      item("file_change", "File modified: a.ts", 4, "a.ts"),
      item("thought", "Agent reasoning", 5, "a.ts"),
    ];
    expect(filesTouched(timeline)).toEqual(["src/b.ts", "a.ts"]);
  });

  it("names the last two files, newest first, and counts the rest", () => {
    expect(filesSummary([])).toBeNull();
    expect(filesSummary(["hello.txt"])).toBe("hello.txt");
    expect(filesSummary(["x/one.ts", "y\\two.ts", "three.ts"])).toBe("three.ts, two.ts +1");
  });
});

describe("buildOwnSessionCards", () => {
  it("one card per session: name, last task, status, model, files and you as owner", () => {
    const cards = buildOwnSessionCards(
      ownInput({
        agents: [agent("a1", "Agent 1"), agent("a2", "Reviewer", { status: "working" })],
        selectedView: { ...EMPTY, timeline: [item("user_task", "Create hello.txt", 7_000), item("file_change", "File created: hello.txt", 7_100, "hello.txt")] },
        views: { a2: { ...EMPTY, activeRun: run("a2", "running", 8_000), activeTask: { taskId: "t2", projectId: "p1", title: "Review the API", description: "", status: "in_progress", assignedAgentId: "a2", createdAt: 8_000, updatedAt: 8_000 } } },
        modelLabels: { a1: "Auto", a2: "GPT-OSS 120B" },
      }),
    );
    expect(cards).toHaveLength(2);
    const [a1, a2] = cards as [SessionCard, SessionCard];
    expect(a1).toMatchObject({ key: "session:a1", kind: "session", title: "Agent 1", subtitle: "Create hello.txt", status: "idle", model: "Auto", files: ["hello.txt"], mine: true, localAgentId: "a1" });
    expect(a1.people).toEqual([{ id: "u-me", name: "Ada", hue: teammateHue("u-me") }]);
    expect(a1.lastActivity).toBe(7_000);
    expect(a2).toMatchObject({ key: "session:a2", subtitle: "Review the API", status: "working", model: "GPT-OSS 120B" });
    expect(a2.lastActivity).toBe(8_000);
  });

  it("a session never given a task has no subtitle; past runs count as activity; signed out = neutral owner", () => {
    const [card] = buildOwnSessionCards(ownInput({ history: [run("a1", "completed", 9_000), run("a1", "completed", 4_000)], me: { id: null, name: "You" }, modelLabels: {} }));
    expect(card).toMatchObject({ subtitle: null, model: null, lastActivity: 9_000 });
    expect(card!.people).toEqual([{ id: null, name: "You", hue: null }]);
  });

  it("streamed events do not change a session's activity time (the grid does not reorder while it works)", () => {
    const base = { ...EMPTY, timeline: [item("user_task", "Task", 7_000)] };
    const later = { ...base, timeline: [...base.timeline, item("thought", "Agent reasoning", 9_999, "...")] };
    const [before] = buildOwnSessionCards(ownInput({ selectedView: base }));
    const [after] = buildOwnSessionCards(ownInput({ selectedView: later }));
    expect(after!.lastActivity).toBe(before!.lastActivity);
  });
});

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

function subtask(id: string, state: WorkSubtaskRow["state"], agentId: string | null): WorkSubtaskRow {
  return {
    taskId: id,
    title: id,
    status: state === "done" ? "done" : "in_progress",
    state,
    agent: agentId ? { agentId, name: agentId, ownerName: "x", isMine: false, phrase: "" } : null,
    reservedFor: null,
    waitingOn: [],
    description: "",
    changeset: null,
  };
}

function work(over: Partial<WorkItemRow>): WorkItemRow {
  return { taskId: "w1", title: "Discounts", status: "in_progress", subtasks: [], done: 0, total: 0, progressText: "No subtasks yet", messages: [], ...over };
}

function teamModel(groups: TeamViewModel["groups"], workItems: WorkItemRow[] = []): TeamViewModel {
  return { groups, work: workItems, blocked: [], handoffs: [], ready: [], marks: new Map(), agentCount: 0, activeCount: 0 } as unknown as TeamViewModel;
}

describe("buildTeamCards", () => {
  it("is empty without a team (not linked or signed out)", () => {
    expect(buildTeamCards({ model: null })).toEqual([]);
  });

  it("teammates' agents in their colour, your other-device agents as yours, this device's agents left out", () => {
    const model = teamModel([
      { userId: "u-me", name: "Ada", isMe: true, active: 0, agents: [teamRow({ agentId: "here", ownerId: "u-me", isMine: true, thisDevice: true, localAgentId: "a1" }), teamRow({ agentId: "laptop", name: "Laptop agent", ownerId: "u-me", isMine: true })] },
      { userId: "u-bob", name: "Bob", isMe: false, active: 1, agents: [teamRow({ agentId: "bob1", name: "API", state: "working", taskTitle: "Add endpoint", currentFile: "src/api.ts", claimedFiles: ["src/api.ts", "src/db.ts"] })] },
    ]);
    const cards = buildTeamCards({ model, heartbeats: new Map([["bob1", 42]]) });
    expect(cards.map((c) => c.key)).toEqual(["agent:laptop", "agent:bob1"]);
    const [laptop, bob] = cards as [SessionCard, SessionCard];
    expect(laptop).toMatchObject({ kind: "teammate", mine: true, device: "Another device", status: "idle" });
    expect(laptop.people[0]).toMatchObject({ name: "You", hue: teammateHue("u-me") });
    expect(bob).toMatchObject({ kind: "teammate", mine: false, title: "API", subtitle: "Add endpoint", status: "working", files: ["src/api.ts", "src/db.ts"], lastActivity: 42 });
    expect(bob.people).toEqual([{ id: "u-bob", name: "Bob", hue: teammateHue("u-bob") }]);
  });

  it("shared work in progress with its progress and contributors; finished work is left out", () => {
    const model = teamModel(
      [
        { userId: "u-bob", name: "Bob", isMe: false, active: 1, agents: [teamRow({ agentId: "bob1" })] },
        { userId: "u-cy", name: "Cy", isMe: false, active: 0, agents: [teamRow({ agentId: "cy1", ownerId: "u-cy", ownerName: "Cy" })] },
      ],
      [
        work({ taskId: "w1", subtasks: [subtask("s1", "done", "bob1"), subtask("s2", "working", "cy1"), subtask("s3", "ready", null), subtask("s4", "done", "bob1"), subtask("s5", "done", "bob1")], done: 3, total: 5, progressText: "3 of 5 done" }),
        work({ taskId: "w2", status: "done", done: 2, total: 2 }),
        work({ taskId: "w3", status: "in_progress", subtasks: [subtask("x", "done", null)], done: 1, total: 1 }),
      ],
    );
    const workCards = buildTeamCards({ model }).filter((c) => c.kind === "work");
    expect(workCards).toHaveLength(1);
    expect(workCards[0]).toMatchObject({ key: "work:w1", subtitle: "3/5 done", status: "working", progress: { done: 3, total: 5 }, mine: false });
    expect(workCards[0]!.people.map((p) => p.name)).toEqual(["Bob", "Cy"]);
  });
});

describe("selectCards", () => {
  const card = (key: string, title: string, over: Partial<SessionCard> = {}): SessionCard => ({
    key,
    kind: "session",
    id: key,
    title,
    subtitle: null,
    status: "idle",
    model: null,
    files: [],
    people: [{ id: null, name: "You", hue: null }],
    mine: true,
    lastActivity: 0,
    progress: null,
    device: null,
    localAgentId: null,
    ...over,
  });
  const cards = [
    card("s1", "Agent 10", { lastActivity: 300, status: "idle", subtitle: "Write the docs" }),
    card("s2", "agent 2", { lastActivity: 100, status: "approval" }),
    card("t1", "API", { kind: "teammate", mine: false, lastActivity: 200, status: "working", people: [{ id: "u-bob", name: "Bob", hue: 1 }] }),
    card("w1", "Discounts", { kind: "work", mine: false, status: "waiting", subtitle: "1/3 done" }),
  ];

  it("filters All / Mine / Team", () => {
    expect(selectCards(cards, { filter: "all", sort: "name", search: "" })).toHaveLength(4);
    expect(selectCards(cards, { filter: "mine", sort: "name", search: "" }).map((c) => c.key)).toEqual(["s2", "s1"]);
    expect(selectCards(cards, { filter: "team", sort: "name", search: "" }).map((c) => c.key)).toEqual(["t1", "w1"]);
  });

  it("sorts by last activity, by name (natural, case-insensitive) and by status", () => {
    expect(selectCards(cards, { filter: "all", sort: "activity", search: "" }).map((c) => c.key)).toEqual(["s1", "t1", "s2", "w1"]);
    expect(selectCards(cards, { filter: "all", sort: "name", search: "" }).map((c) => c.key)).toEqual(["s2", "s1", "t1", "w1"]);
    expect(selectCards(cards, { filter: "all", sort: "status", search: "" }).map((c) => c.key)).toEqual(["s2", "t1", "w1", "s1"]);
  });

  it("searches titles, tasks and people, case-insensitively, without mutating the input", () => {
    const before = cards.map((c) => c.key);
    expect(selectCards(cards, { filter: "all", sort: "name", search: "  DOCS " }).map((c) => c.key)).toEqual(["s1"]);
    expect(selectCards(cards, { filter: "all", sort: "name", search: "bob" }).map((c) => c.key)).toEqual(["t1"]);
    expect(selectCards(cards, { filter: "mine", sort: "name", search: "discounts" })).toEqual([]);
    expect(cards.map((c) => c.key)).toEqual(before);
  });
});
