import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEventData } from "@conflux/ipc";

/**
 * Several agents run at once on one device (seen in the live two-person test: Alice's planner
 * and her QA agent, Bob's two agents). Each agent keeps its own run, timeline and approval;
 * selecting an agent shows its own.
 */
const startRun = vi.fn();
const approveToolCall = vi.fn();
const createAgent = vi.fn();
const renameAgent = vi.fn();
const closeAgent = vi.fn();
(globalThis as unknown as { window: unknown }).window = {
  conflux: {
    agent: {
      startRun,
      approveToolCall,
      createAgent,
      renameAgent,
      closeAgent,
      listAgents: vi.fn(async () => ({ ok: true, data: { agents: [] } })),
      getRunHistory: vi.fn(async () => ({ ok: true, data: { runs: [] } })),
    },
  },
};
const { useAgentStore } = await import("./agentStore");

const run = (runId: string, agentId: string) => ({ runId, agentId, status: "running", keepWorking: false }) as never;
const event = (runId: string, agentId: string, data: Record<string, unknown>) =>
  useAgentStore.getState().handleAgentEvent({ runId, agentId, data: { timestamp: 1, ...data } as unknown as AgentEventData });

describe("agent store: one view per agent", () => {
  beforeEach(async () => {
    useAgentStore.setState({ workspaceId: "ws", selectedAgentId: "a", views: {}, activeRun: null, activeTask: null, timeline: [], pendingApproval: null, chainPending: false });
    startRun.mockReset();
    approveToolCall.mockReset();
    startRun.mockImplementation(async (req: { agentId: string }) => ({ ok: true, data: { run: run(`run-${req.agentId}`, req.agentId), task: null } }));
    approveToolCall.mockResolvedValue({ ok: true, data: { success: true } });
    const s = useAgentStore.getState();
    await s.startRun("Plan the work");
    s.selectAgent("b");
    // Agent b is idle: its composer shows (no run), even though agent a is running.
    expect(useAgentStore.getState().activeRun).toBeNull();
    await useAgentStore.getState().startRun("Review");
    useAgentStore.getState().selectAgent("a");
  });

  it("keeps each agent's events, thoughts and approval in its own view", async () => {
    event("run-a", "a", { type: "thought.token", text: "Plan" });
    event("run-a", "a", { type: "thought.token", text: "ning the" });
    event("run-a", "a", { type: "thought.token", text: " work." });
    event("run-b", "b", { type: "thought.token", text: "Reading README.md" });
    event("run-b", "b", { type: "tool.requested", toolCallId: "call-b1", toolName: "run_command", input: { command: "npm test" }, risk: "high", requiresApproval: true });

    let s = useAgentStore.getState();
    expect(s.activeRun).toMatchObject({ runId: "run-a" });
    // The session's conversation: the person's task, then the streamed tokens joined as they
    // came into one item; nothing of agent b's run is shown.
    expect(s.timeline.map((t) => [t.type, t.type === "user_task" ? t.title : t.detail])).toEqual([
      ["user_task", "Plan the work"],
      ["thought", "Planning the work."],
    ]);
    expect(s.pendingApproval).toBeNull();
    expect(s.views["b"]!.pendingApproval).toMatchObject({ toolCallId: "call-b1", toolName: "run_command" });
    expect(s.views["b"]!.timeline.map((t) => t.type)).toEqual(["user_task", "thought", "tool_call"]);

    // Selecting b shows b's run and its approval; approving answers b's run.
    s.selectAgent("b");
    s = useAgentStore.getState();
    expect(s.activeRun).toMatchObject({ runId: "run-b" });
    expect(s.timeline[0]).toMatchObject({ type: "user_task", title: "Review" });
    expect(s.timeline[1]!.detail).toBe("Reading README.md");
    expect(await s.approveToolCall("call-b1", true)).toBe(true);
    expect(approveToolCall).toHaveBeenCalledWith({ workspaceId: "ws", runId: "run-b", toolCallId: "call-b1", approved: true });
    expect(useAgentStore.getState().pendingApproval).toBeNull();
    // The selected agent's view is never kept as a stale copy.
    expect(useAgentStore.getState().views["b"]).toBeUndefined();

    // Back to a: its timeline is where it was, and a's later events still reach it.
    s.selectAgent("a");
    event("run-a", "a", { type: "run.completed", summary: "Planned." });
    s = useAgentStore.getState();
    expect(s.timeline[1]!.detail).toBe("Planning the work.");
    expect(s.timeline.at(-1)!.title).toMatch(/completed/i);
    expect(s.views["b"]!.activeRun).toMatchObject({ runId: "run-b" });
  });

  it("shows which model Auto chose and why, and says so plainly when it is the offline mock", () => {
    event("run-a", "a", {
      type: "model.selected",
      provider: "groq",
      model: "openai/gpt-oss-120b",
      tier: "strong",
      reason: "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”.",
      offline: false,
    });
    event("run-a", "a", { type: "model.retrying", message: "GPT-OSS 120B on Groq reached its rate limit; Auto continues this turn on Nemotron 3 Ultra on NVIDIA.", retryInMs: 0 });
    event("run-b", "b", {
      type: "model.selected",
      provider: "mock",
      model: "mock-v1",
      tier: "fast",
      reason: "No model key is set, so Auto is using the offline mock.",
      offline: true,
    });
    const s = useAgentStore.getState();
    expect(s.timeline.map((t) => [t.title, t.detail])).toEqual([
      ["Plan the work", undefined],
      ["Auto chose the model", "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”."],
      ["Switched model", "GPT-OSS 120B on Groq reached its rate limit; Auto continues this turn on Nemotron 3 Ultra on NVIDIA."],
    ]);
    expect(s.views["b"]!.timeline.map((t) => [t.title, t.detail])).toEqual([
      ["Review", undefined],
      ["Auto is using the offline mock", "No model key is set, so Auto is using the offline mock."],
    ]);
  });

  it("an agent started elsewhere (keep working, Pick up) gets its own view", () => {
    event("run-c", "c", { type: "run.started" });
    event("run-c", "c", { type: "thought.token", text: "Taking the next task" });
    const s = useAgentStore.getState();
    expect(s.timeline.some((t) => t.detail === "Taking the next task")).toBe(false);
    expect(s.views["c"]!.timeline.map((t) => t.title)).toEqual(["Run started", "Agent reasoning"]);
  });
});

const agent = (agentId: string, name: string) => ({ agentId, name, role: "general", status: "idle" }) as never;

describe("agent sessions: new, rename, close, and a conversation per session", () => {
  beforeEach(() => {
    useAgentStore.setState({
      workspaceId: "ws",
      agents: [agent("a", "Agent 1")],
      selectedAgentId: "a",
      views: {},
      activeRun: null,
      activeTask: null,
      timeline: [],
      pendingApproval: null,
      chainPending: false,
      error: null,
    });
    for (const f of [startRun, createAgent, renameAgent, closeAgent]) f.mockReset();
  });

  it("opens a new general session and selects it, with an empty conversation", async () => {
    useAgentStore.setState({ timeline: [{ id: "x", type: "thought", title: "Thought", timestamp: 1 }] });
    createAgent.mockResolvedValue({ ok: true, data: { agent: agent("b", "Agent 2") } });
    expect(await useAgentStore.getState().newSession()).toBe(true);
    expect(createAgent).toHaveBeenCalledWith({ workspaceId: "ws" });
    const s = useAgentStore.getState();
    expect(s.agents.map((a) => a.name)).toEqual(["Agent 1", "Agent 2"]);
    expect(s.selectedAgentId).toBe("b");
    expect(s.timeline).toEqual([]);
    // Agent 1's conversation is kept for when it is selected again.
    expect(s.views["a"]!.timeline).toHaveLength(1);
  });

  it("renames, and says plainly when the app refuses", async () => {
    renameAgent.mockResolvedValueOnce({ ok: true, data: { agent: agent("a", "Planner") } });
    expect(await useAgentStore.getState().renameSession("a", "  Planner ")).toEqual({ ok: true });
    expect(renameAgent).toHaveBeenCalledWith({ workspaceId: "ws", agentId: "a", name: "Planner" });
    expect(useAgentStore.getState().agents[0]!.name).toBe("Planner");
    renameAgent.mockResolvedValueOnce({ ok: false, error: { code: "VALIDATION_ERROR", message: "name must be 1-60 characters." } });
    expect(await useAgentStore.getState().renameSession("a", "x".repeat(61))).toEqual({ ok: false, error: "name must be 1-60 characters." });
    expect(useAgentStore.getState().agents[0]!.name).toBe("Planner");
  });

  it("closes the selected session and shows the next one's own view", async () => {
    useAgentStore.setState({
      agents: [agent("a", "Agent 1"), agent("b", "Agent 2")],
      views: { b: { activeRun: null, activeTask: null, activeFilePath: null, timeline: [{ id: "t", type: "user_task", title: "Review", timestamp: 1 }], pendingApproval: null, chainPending: false } },
    });
    closeAgent.mockResolvedValue({ ok: true, data: { agents: [agent("b", "Agent 2")] } });
    expect(await useAgentStore.getState().closeSession("a")).toEqual({ ok: true });
    const s = useAgentStore.getState();
    expect(s.agents.map((a) => a.agentId)).toEqual(["b"]);
    expect(s.selectedAgentId).toBe("b");
    expect(s.timeline.map((t) => t.title)).toEqual(["Review"]);
    expect(s.views["a"]).toBeUndefined();
  });

  it("a refused close changes nothing", async () => {
    closeAgent.mockResolvedValue({ ok: false, error: { code: "VALIDATION_ERROR", message: "This agent is working. Stop its run before closing the session." } });
    expect(await useAgentStore.getState().closeSession("a")).toEqual({ ok: false, error: "This agent is working. Stop its run before closing the session." });
    expect(useAgentStore.getState().agents.map((a) => a.agentId)).toEqual(["a"]);
    expect(useAgentStore.getState().selectedAgentId).toBe("a");
  });

  it("keeps earlier tasks above a follow-up; a task that never started is not kept", async () => {
    startRun.mockResolvedValueOnce({ ok: true, data: { run: run("run-1", "a"), task: null } });
    await useAgentStore.getState().startRun("Add order discounts", "percent or fixed");
    event("run-1", "a", { type: "run.completed", summary: "Done." });
    startRun.mockResolvedValueOnce({ ok: false, error: { code: "INTERNAL_ERROR", message: "No model key is set." } });
    expect(await useAgentStore.getState().startRun("Now add tests")).toBe(false);
    let asked = useAgentStore.getState().timeline.filter((t) => t.type === "user_task");
    expect(asked.map((t) => [t.title, t.detail])).toEqual([["Add order discounts", "percent or fixed"]]);
    startRun.mockResolvedValueOnce({ ok: true, data: { run: run("run-2", "a"), task: null } });
    expect(await useAgentStore.getState().startRun("Now add tests")).toBe(true);
    const timeline = useAgentStore.getState().timeline;
    asked = timeline.filter((t) => t.type === "user_task");
    expect(asked.map((t) => t.title)).toEqual(["Add order discounts", "Now add tests"]);
    expect(timeline.findIndex((t) => t.title === "Now add tests")).toBeGreaterThan(timeline.findIndex((t) => /completed/i.test(t.title)));
  });
});

describe("agent store: what the conversation reads from each event", () => {
  beforeEach(async () => {
    useAgentStore.setState({ workspaceId: "ws", selectedAgentId: "a", views: {}, activeRun: null, activeTask: null, timeline: [], pendingApproval: null, chainPending: false });
    startRun.mockReset();
    startRun.mockResolvedValueOnce({ ok: true, data: { run: { ...(run("run-1", "a") as object), modelName: "mock-v1" }, task: null } });
    await useAgentStore.getState().startRun("Run the tests");
  });

  it("tags rows with their event, times tool calls without editing earlier states, and names the answer's model", () => {
    const at = (timestamp: number, data: Record<string, unknown>) =>
      useAgentStore.getState().handleAgentEvent({ runId: "run-1", agentId: "a", data: { ...data, timestamp } as unknown as AgentEventData });
    at(10, { type: "run.started" });
    at(11, { type: "tool.requested", toolCallId: "c1", toolName: "run_command", input: { command: "npm" }, risk: "high", requiresApproval: false });
    const requested = useAgentStore.getState().timeline.at(-1)!;
    at(12, { type: "tool.executing", toolCallId: "c1", toolName: "run_command" });
    at(15, { type: "tool.completed", toolCallId: "c1", toolName: "run_command", output: { exitCode: 0 } });
    at(16, { type: "run.completed", summary: "All green." });

    const timeline = useAgentStore.getState().timeline;
    expect(timeline.map((t) => t.event)).toEqual([undefined, "run.started", "tool.requested", "run.completed"]);
    expect(timeline[2]).toMatchObject({ status: "completed", startedAt: 12, completedAt: 15, output: { exitCode: 0 } });
    // The row as first requested is untouched (memoized rows compare items by reference).
    expect(requested).toMatchObject({ status: "running" });
    expect(requested.completedAt).toBeUndefined();
    expect(timeline[3]).toMatchObject({ title: "Run completed", detail: "All green.", model: "mock-v1" });
  });
});
