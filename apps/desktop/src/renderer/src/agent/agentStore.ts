import { create } from "zustand";
import type { Agent, AgentEventData, AgentRun, AgentStatus, AgentTask, AgentToolCall } from "@conflux/ipc";

export interface AgentTimelineItem {
  id: string;
  /** `user_task`: what the person asked this session (one per task, like a chat message). */
  type: "user_task" | "thought" | "tool_call" | "file_change" | "verification" | "run_status";
  title: string;
  detail?: string;
  toolCallId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  error?: string | null | undefined;
  requiresApproval?: boolean;
  status?: "pending" | "approved" | "rejected" | "running" | "completed" | "failed" | "timed_out";
  timestamp: number;
  /** The run event this row came from (absent on rows the panel adds itself, like `user_task`). */
  event?: AgentEventData["type"];
  /** `run.completed`: the model that ran the turn (the active run's), for the answer label. */
  model?: string;
  /** `tool_call`: when it began executing and when it finished, for its duration. */
  startedAt?: number;
  completedAt?: number;
}

export interface PendingApproval {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  risk: "low" | "medium" | "high" | "critical";
  approvalId?: string;
  parametersHash?: string;
  expiresAt?: number;
}

export interface AgentRunDetail {
  run: AgentRun;
  task: AgentTask | null;
  agent: Agent | null;
  toolCalls: AgentToolCall[];
}

export interface StartRunOptions {
  /** "When done, take the next ready task" (shared projects only). */
  keepWorking?: boolean;
  /** At most this many tasks taken automatically. */
  keepWorkingMaxTasks?: number;
}

/**
 * What the panel shows for one agent: its run on this device, its timeline, its approval.
 * Every agent of the workspace has its own; the selected agent's is the top-level state.
 */
export interface AgentRunView {
  activeRun: AgentRun | null;
  activeTask: AgentTask | null;
  activeFilePath: string | null;
  timeline: AgentTimelineItem[];
  pendingApproval: PendingApproval | null;
  chainPending: boolean;
}

const EMPTY_VIEW: AgentRunView = { activeRun: null, activeTask: null, activeFilePath: null, timeline: [], pendingApproval: null, chainPending: false };

function viewOf(s: AgentRunView): AgentRunView {
  return {
    activeRun: s.activeRun,
    activeTask: s.activeTask,
    activeFilePath: s.activeFilePath,
    timeline: s.timeline,
    pendingApproval: s.pendingApproval,
    chainPending: s.chainPending,
  };
}

interface AgentState extends AgentRunView {
  workspaceId: string | null;
  agents: Agent[];
  selectedAgentId: string | null;
  activeRun: AgentRun | null;
  activeTask: AgentTask | null;
  activeFilePath: string | null;
  timeline: AgentTimelineItem[];
  pendingApproval: PendingApproval | null;
  history: AgentRun[];
  isLoading: boolean;
  error: string | null;
  runDetailOpen: boolean;
  runDetail: AgentRunDetail | null;
  runDetailLoading: boolean;
  runDetailError: string | null;
  /**
   * Keep working: the active run completed and its agent is asking the team for the next
   * ready task. Cleared by `run.continued` (a new run started) or `agent.idle`.
   */
  chainPending: boolean;
  /**
   * The other agents' views (the selected agent's view is the top-level state). Several
   * agents run at once on one device: each keeps its own run, timeline and approval, and
   * selecting an agent shows its own (its composer when it is idle).
   */
  views: Record<string, AgentRunView>;

  setWorkspace: (workspaceId: string | null) => void;
  loadAgents: () => Promise<void>;
  refreshHistory: () => Promise<void>;
  selectAgent: (agentId: string) => void;
  /** "New agent": a new general session, selected, ready for a task. */
  newSession: () => Promise<boolean>;
  renameSession: (agentId: string, name: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Closes a session (its history stays); the last one closed is replaced by a new one. */
  closeSession: (agentId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  startRun: (taskTitle: string, taskDescription?: string, options?: StartRunOptions) => Promise<boolean>;
  /**
   * Starts `agentId` on a task of the linked shared project (Team view "Pick up"); the
   * previous agent's handoff note reaches the model as untrusted context.
   */
  pickUpSharedTask: (agentId: string, sharedTaskId: string, taskTitle: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  stopRun: () => Promise<boolean>;
  pauseRun: () => Promise<boolean>;
  resumeRun: () => Promise<boolean>;
  approveToolCall: (
    toolCallId: string,
    approved: boolean,
    options?: { rememberDecision?: boolean; durationHours?: number },
  ) => Promise<boolean>;
  redirectRun: (instruction: string) => Promise<boolean>;
  loadRunDetail: (runId: string) => Promise<void>;
  closeRunDetail: () => void;
  handleAgentEvent: (payload: { runId: string; agentId: string; data: AgentEventData }) => void;
}

/** "“Add discount types” by Alice's agent "Types" · src/types.ts" per finished task, one per line. */
export function teamContextDetail(workItem: string | null, upstream: Array<{ title: string; by: string; files: string[] }>): string {
  const lines = upstream.map((u) => `“${u.title}” by ${u.by}${u.files.length ? ` · ${u.files.join(", ")}` : ""}`);
  if (workItem) lines.unshift(`Part of “${workItem}”`);
  return lines.join("\n") || "Part of shared work";
}

const CHANGE_OUTCOME_LABEL: Record<string, string> = {
  applied: "applied",
  merged: "merged",
  already: "already here",
  conflict: "conflict",
  refused: "not applied",
  withheld: "not shared",
  missing: "not on this device",
  shared: "shared",
  queued: "queued",
  not_shared: "not shared",
};

/** Timeline detail of a `team.changes` event: the message, then one line per file. Teammate text. */
export function teamChangesDetail(message: string, files: Array<{ path: string; outcome: string }>): string {
  const lines = files.slice(0, 20).map((f) => `${f.path} · ${CHANGE_OUTCOME_LABEL[f.outcome] ?? f.outcome}`);
  if (files.length > 20) lines.push(`and ${files.length - 20} more`);
  return [message, ...lines].join("\n");
}

function agentStatusForEvent(eventType: AgentEventData["type"]): AgentStatus | null {
  switch (eventType) {
    case "run.started":
    case "tool.executing":
    case "run.resumed":
      return "working";
    case "run.paused":
      return "paused";
    case "run.completed":
    case "run.failed":
    case "run.stopped":
      return "idle";
    default:
      return null;
  }
}

export const useAgentStore = create<AgentState>((set, get) => ({
  workspaceId: null,
  agents: [],
  selectedAgentId: null,
  activeRun: null,
  activeTask: null,
  activeFilePath: null,
  timeline: [],
  pendingApproval: null,
  history: [],
  isLoading: false,
  error: null,
  runDetailOpen: false,
  runDetail: null,
  runDetailLoading: false,
  runDetailError: null,
  chainPending: false,
  views: {},

  setWorkspace: (workspaceId) => {
    const prev = get().workspaceId;
    if (prev === workspaceId) return;
    set({
      workspaceId,
      agents: [],
      selectedAgentId: null,
      activeRun: null,
      activeTask: null,
      activeFilePath: null,
      timeline: [],
      pendingApproval: null,
      history: [],
      error: null,
      runDetailOpen: false,
      runDetail: null,
      runDetailLoading: false,
      runDetailError: null,
      chainPending: false,
      views: {},
    });
    if (workspaceId) {
      void get().loadAgents();
    }
  },

  loadAgents: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;
    set({ isLoading: true, error: null });

    const result = await window.conflux.agent.listAgents({ workspaceId });
    if (result.ok) {
      const agents = result.data.agents;
      set({
        agents,
        selectedAgentId: get().selectedAgentId ?? agents[0]?.agentId ?? null,
        isLoading: false,
      });
      await get().refreshHistory();
    } else {
      set({ isLoading: false, error: result.error.message });
    }
  },

  refreshHistory: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;
    const historyResult = await window.conflux.agent.getRunHistory({ workspaceId });
    if (historyResult.ok) {
      set({ history: historyResult.data.runs });
    }
  },

  selectAgent: (selectedAgentId) => {
    set((s) => {
      if (s.selectedAgentId === selectedAgentId) return {};
      // The selected agent's view lives only at the top level (never a stale copy in `views`).
      const all = s.selectedAgentId ? { ...s.views, [s.selectedAgentId]: viewOf(s) } : s.views;
      const { [selectedAgentId]: shown, ...views } = all;
      return { selectedAgentId, views, ...(shown ?? EMPTY_VIEW) };
    });
  },

  newSession: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return false;
    const result = await window.conflux.agent.createAgent({ workspaceId });
    if (!result.ok) {
      set({ error: result.error.message });
      return false;
    }
    const agent = result.data.agent;
    set((s) => ({ agents: s.agents.some((a) => a.agentId === agent.agentId) ? s.agents : [...s.agents, agent], error: null }));
    get().selectAgent(agent.agentId);
    return true;
  },

  renameSession: async (agentId, name) => {
    const { workspaceId } = get();
    if (!workspaceId) return { ok: false, error: "Open a folder first." };
    const result = await window.conflux.agent.renameAgent({ workspaceId, agentId, name: name.trim() });
    if (!result.ok) return { ok: false, error: result.error.message };
    const renamed = result.data.agent;
    set((s) => ({ agents: s.agents.map((a) => (a.agentId === agentId ? { ...a, name: renamed.name } : a)) }));
    return { ok: true };
  },

  closeSession: async (agentId) => {
    const { workspaceId } = get();
    if (!workspaceId) return { ok: false, error: "Open a folder first." };
    const result = await window.conflux.agent.closeAgent({ workspaceId, agentId });
    if (!result.ok) return { ok: false, error: result.error.message };
    const agents = result.data.agents;
    set((s) => {
      const { [agentId]: _closed, ...views } = s.views;
      return { agents, views };
    });
    if (get().selectedAgentId === agentId) {
      // Show a neighbouring session (its own view), never the closed one's.
      const next = agents[0]?.agentId ?? null;
      set({ selectedAgentId: null, ...EMPTY_VIEW });
      if (next) get().selectAgent(next);
    }
    return { ok: true };
  },

  startRun: async (taskTitle, taskDescription = "", options = {}) => {
    const { workspaceId, selectedAgentId } = get();
    if (!workspaceId || !selectedAgentId) return false;

    // A session is a conversation: the new task follows the earlier ones in its timeline.
    const before = get().timeline;
    const asked: AgentTimelineItem = {
      id: `task-${Date.now()}-${before.length}`,
      type: "user_task",
      title: taskTitle,
      ...(taskDescription.trim() ? { detail: taskDescription.trim() } : {}),
      timestamp: Date.now(),
    };
    set({ isLoading: true, error: null, timeline: [...before, asked], pendingApproval: null, activeFilePath: null, chainPending: false });

    const result = await window.conflux.agent.startRun({
      workspaceId,
      agentId: selectedAgentId,
      taskTitle,
      taskDescription,
      ...(options.keepWorking ? { keepWorking: true, keepWorkingMaxTasks: options.keepWorkingMaxTasks } : {}),
    });

    if (result.ok) {
      set({
        activeRun: result.data.run,
        activeTask: result.data.task,
        isLoading: false,
      });
      return true;
    } else {
      // The task never started: it does not stay in the conversation.
      set({ isLoading: false, error: result.error.message, timeline: get().timeline.filter((i) => i.id !== asked.id) });
      return false;
    }
  },

  pickUpSharedTask: async (agentId, sharedTaskId, taskTitle) => {
    const { workspaceId } = get();
    if (!workspaceId) return { ok: false, error: "Open the project folder first." };
    const title = taskTitle.trim() || "Shared task";
    const result = await window.conflux.agent.startRun({ workspaceId, agentId, taskTitle: title, taskDescription: "", sharedTaskId });
    if (!result.ok) return { ok: false, error: result.error.message };
    get().selectAgent(agentId);
    set({
      activeRun: result.data.run,
      activeTask: result.data.task,
      // Picked up from the team board: it joins this session's conversation like a task asked here.
      timeline: [...get().timeline, { id: `task-${Date.now()}-pickup`, type: "user_task", title: `Picked up: ${title}`, timestamp: Date.now() }],
      pendingApproval: null,
      activeFilePath: null,
      chainPending: false,
      error: null,
    });
    return { ok: true };
  },

  stopRun: async () => {
    const { workspaceId, activeRun, chainPending } = get();
    if (!workspaceId || !activeRun) return false;

    const result = await window.conflux.agent.stopRun({
      workspaceId,
      runId: activeRun.runId,
    });

    if (result.ok && result.data.success) {
      // Between two runs of a chain the completed run stays completed; `agent.idle` follows.
      set({
        activeRun: chainPending ? activeRun : { ...activeRun, status: "cancelled" },
        pendingApproval: null,
      });
      return true;
    }
    return false;
  },

  pauseRun: async () => {
    const { workspaceId, activeRun } = get();
    if (!workspaceId || !activeRun) return false;

    const result = await window.conflux.agent.pauseRun({
      workspaceId,
      runId: activeRun.runId,
    });

    if (result.ok && result.data.success) {
      set({ activeRun: { ...activeRun, status: "paused" } });
      return true;
    }
    return false;
  },

  resumeRun: async () => {
    const { workspaceId, activeRun } = get();
    if (!workspaceId || !activeRun) return false;

    const result = await window.conflux.agent.resumeRun({
      workspaceId,
      runId: activeRun.runId,
    });

    if (result.ok && result.data.success) {
      set({ activeRun: { ...activeRun, status: "running" } });
      return true;
    }
    return false;
  },

  approveToolCall: async (toolCallId, approved, options) => {
    const { workspaceId, activeRun, pendingApproval } = get();
    if (!workspaceId || !activeRun || !pendingApproval) return false;

    if (pendingApproval.approvalId) {
      await window.conflux.approval.decide({
        workspaceId,
        approvalId: pendingApproval.approvalId,
        decision: approved ? "approved" : "rejected",
        rememberDecision: options?.rememberDecision,
        durationHours: options?.durationHours,
      });
    }

    const result = await window.conflux.agent.approveToolCall({
      workspaceId,
      runId: activeRun.runId,
      toolCallId,
      approved,
    });

    if (result.ok && result.data.success) {
      set({ pendingApproval: null });
      return true;
    }
    return false;
  },

  redirectRun: async (instruction) => {
    const { workspaceId, activeRun } = get();
    if (!workspaceId || !activeRun || !instruction.trim()) return false;

    const result = await window.conflux.agent.redirectRun({
      workspaceId,
      runId: activeRun.runId,
      instruction: instruction.trim(),
    });

    return result.ok && result.data.success;
  },

  loadRunDetail: async (runId) => {
    const { workspaceId } = get();
    if (!workspaceId) return;
    set({ runDetailOpen: true, runDetail: null, runDetailLoading: true, runDetailError: null });

    const result = await window.conflux.agent.getRunDetail({ workspaceId, runId });
    if (result.ok) {
      set({ runDetail: result.data, runDetailLoading: false });
    } else {
      set({ runDetailError: result.error.message, runDetailLoading: false });
    }
  },

  closeRunDetail: () => {
    set({ runDetailOpen: false, runDetail: null, runDetailLoading: false, runDetailError: null });
  },

  handleAgentEvent: (payload) => {
    const state = get();
    const { agents } = state;
    // Each agent's events go to its own view: the top-level state when it is selected.
    const selected = payload.agentId === state.selectedAgentId;
    const view = selected ? viewOf(state) : (state.views[payload.agentId] ?? EMPTY_VIEW);
    const { activeRun, timeline } = view;
    const event = payload.data;

    const newTimeline = [...timeline];
    let updatedActiveRun = activeRun;
    let activeTask = view.activeTask;
    let chainPending = view.chainPending;
    const isActiveRun = !!activeRun && activeRun.runId === payload.runId;
    let pendingApproval = view.pendingApproval;
    let activeFilePath = view.activeFilePath;

    // Keep per-agent presence status (TASK-AGENT-020) in sync with the run lifecycle.
    let nextAgentStatus: AgentStatus | null =
      event.type === "tool.requested" && event.requiresApproval
        ? "waiting_approval"
        : agentStatusForEvent(event.type);
    const agentsWithStatus =
      nextAgentStatus !== null
        ? agents.map((a) => (a.agentId === payload.agentId ? { ...a, status: nextAgentStatus! } : a))
        : agents;

    switch (event.type) {
      case "run.started":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run started",
          timestamp: event.timestamp,
        });
        break;

      case "thought.token":
        // Thoughts stream token by token (real models send pieces of words): consecutive
        // tokens join as they are, into one item (a copy: earlier states stay unchanged).
        const last = newTimeline[newTimeline.length - 1];
        if (last && last.type === "thought") {
          newTimeline[newTimeline.length - 1] = { ...last, detail: (last.detail ?? "") + event.text };
        } else {
          newTimeline.push({
            id: `item-${Date.now()}-${Math.random()}`,
            type: "thought",
            title: "Agent reasoning",
            detail: event.text,
            timestamp: event.timestamp,
          });
        }
        break;

      case "tool.requested":
        newTimeline.push({
          id: `item-${event.toolCallId}`,
          type: "tool_call",
          title: "Tool call",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
          status: event.requiresApproval ? "pending" : "running",
          requiresApproval: event.requiresApproval,
          timestamp: event.timestamp,
        });
        if (event.requiresApproval) {
          pendingApproval = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            risk: event.risk,
          };
        }
        // Track the file the agent is currently touching (TASK-AGENT-024).
        if (event.toolName === "read_file" || event.toolName === "write_file") {
          const relativePath = (event.input as { relativePath?: string }).relativePath;
          if (typeof relativePath === "string" && relativePath) {
            activeFilePath = relativePath;
          }
        }
        break;

      // Copies, not in-place edits: earlier timeline states stay unchanged for memoized rows.
      case "tool.executing": {
        const at = newTimeline.findIndex((i) => i.toolCallId === event.toolCallId);
        if (at >= 0) newTimeline[at] = { ...newTimeline[at]!, status: "running", startedAt: event.timestamp };
        break;
      }

      case "tool.completed": {
        const at = newTimeline.findIndex((i) => i.toolCallId === event.toolCallId);
        if (at >= 0) {
          newTimeline[at] = {
            ...newTimeline[at]!,
            status: event.error ? "failed" : "completed",
            output: event.output,
            error: event.error ?? null,
            completedAt: event.timestamp,
          };
        }
        break;
      }

      case "file.changed":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "file_change",
          title: `File ${event.action}: ${event.path}`,
          detail: event.path,
          timestamp: event.timestamp,
        });
        activeFilePath = event.action === "deleted" ? null : event.path;
        // Show the agent at work in the editor (its pointer walks through the change).
        if (event.ranges && event.action !== "deleted") {
          const change = { agentId: payload.agentId, agentName: agents.find((a) => a.agentId === payload.agentId)?.name ?? "Agent", path: event.path, ranges: event.ranges };
          void import("../editor/localAgentEdits").then((m) => m.showLocalAgentEdit(change)).catch(() => undefined);
        }
        break;

      // Live agent edits (team runs): did teammates with the file open see this write?
      case "file.shared":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "file_change",
          title: event.outcome === "shared" ? "Shared live" : "Not shared live",
          detail: event.message,
          timestamp: event.timestamp,
        });
        break;

      case "verification.started":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "verification",
          title: `Running verification (${event.taskType})…`,
          status: "running",
          timestamp: event.timestamp,
        });
        break;

      case "verification.completed": {
        // The result replaces its "Running verification" row, so a finished run shows no spinner.
        let startedIndex = -1;
        for (let i = newTimeline.length - 1; i >= 0; i--) {
          const item = newTimeline[i]!;
          if (item.type === "verification" && item.status === "running") {
            startedIndex = i;
            break;
          }
        }
        const started = startedIndex >= 0 ? newTimeline[startedIndex] : undefined;
        const taskType = started?.title.match(/\(([^)]+)\)/)?.[1];
        const result: AgentTimelineItem = {
          id: started?.id ?? `item-${Date.now()}-${Math.random()}`,
          type: "verification",
          // A check that ran out of time is not a failure of the code: it says "timed out".
          title: `${event.status === "timed_out" ? "Verification timed out" : `Verification ${event.status.toLowerCase()}`}${taskType ? ` (${taskType})` : ""}`,
          detail: event.output,
          status: event.status === "passed" || event.status === "cached" ? "completed" : event.status === "timed_out" ? "timed_out" : "failed",
          timestamp: started?.timestamp ?? event.timestamp,
        };
        if (startedIndex >= 0) newTimeline[startedIndex] = result;
        else newTimeline.push(result);
        break;
      }

      case "run.completed":
        if (updatedActiveRun) {
          updatedActiveRun = { ...updatedActiveRun, status: "completed" };
        }
        // Keep working: the agent now asks the team for its next task.
        if (isActiveRun && activeRun?.keepWorking) chainPending = true;
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run completed",
          detail: event.summary,
          ...(isActiveRun && activeRun?.modelName ? { model: activeRun.modelName } : {}),
          timestamp: event.timestamp,
        });
        break;

      case "run.failed":
        if (updatedActiveRun) {
          updatedActiveRun = { ...updatedActiveRun, status: "failed" };
        }
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run failed",
          error: event.error,
          timestamp: event.timestamp,
        });
        break;

      case "run.stopped":
        if (updatedActiveRun) {
          updatedActiveRun = { ...updatedActiveRun, status: "cancelled" };
        }
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run stopped by user",
          timestamp: event.timestamp,
        });
        activeFilePath = null;
        break;

      case "run.paused":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run paused by user",
          timestamp: event.timestamp,
        });
        break;

      case "run.resumed":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Run resumed by user",
          timestamp: event.timestamp,
        });
        break;

      case "run.redirected":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: event.source === "dependency" ? "Dependency redirect" : "Human redirect sent",
          detail: event.instruction,
          timestamp: event.timestamp,
        });
        break;

      case "intent.created":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Intent declared",
          detail: event.goal,
          timestamp: event.timestamp,
        });
        break;

      case "conflict.detected":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: `Semantic conflict: ${event.conflictType.toLowerCase().split("_").join(" ")}`,
          detail: `${event.summary} (resource: ${event.resourceKey})`,
          timestamp: event.timestamp,
        });
        break;

      case "approval.requested":
        if (pendingApproval) {
          pendingApproval = {
            ...pendingApproval,
            approvalId: event.approvalId,
            parametersHash: event.parametersHash,
            risk: event.riskClass,
            expiresAt: event.expiresAt,
          };
        }
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: `Approval required (${event.riskClass.toLowerCase()} risk)`,
          detail: `${event.toolName} · fingerprint ${event.parametersHash.slice(0, 16)}…`,
          timestamp: event.timestamp,
        });
        break;

      case "run.continued":
        // Follow the chain the panel shows (also when the start response arrived late).
        if (isActiveRun || (!!activeRun?.keepWorking && activeRun.agentId === payload.agentId)) {
          updatedActiveRun = event.run;
          activeTask = event.task;
          chainPending = false;
        }
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Took the next ready task",
          detail: `${event.task.title} (${event.step} of up to ${event.maxSteps})`,
          timestamp: event.timestamp,
        });
        break;

      // Shared work (team runs): what the run got from teammates, and messages between agents.
      // Teammate text: shown as text only.
      case "team.context":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: event.upstream.length > 0 ? "Teammates' results" : "Shared work",
          detail: teamContextDetail(event.workItem, event.upstream),
          timestamp: event.timestamp,
        });
        break;

      case "team.message":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: event.direction === "received" ? `Message from ${event.from}` : `Message to ${event.to}`,
          detail: event.text,
          timestamp: event.timestamp,
        });
        break;

      // Code between devices (slice 7): what this run shared, or teammates' code applied here.
      case "team.changes":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title:
            event.direction === "shared"
              ? event.changesetId
                ? "Changes shared with the team"
                : "Changes not shared"
              : event.changesetId
                ? `Changes from ${event.from}`
                : "Teammates' code not here",
          detail: teamChangesDetail(event.message, event.files),
          timestamp: event.timestamp,
        });
        break;

      case "agent.waiting":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Waiting for teammates",
          detail: event.message,
          timestamp: event.timestamp,
        });
        break;

      // Auto chose the run's model (or the offline mock, said plainly). Shown as text only.
      case "model.selected":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: event.offline ? "Auto is using the offline mock" : "Auto chose the model",
          detail: event.reason,
          timestamp: event.timestamp,
        });
        break;

      // A free tier's rate limit: the provider waits, then retries the turn (or finishes it on
      // its fallback model). Provider text: shown as text only.
      case "model.retrying":
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: event.retryInMs > 0 ? "Waiting for the model" : "Switched model",
          detail: event.message,
          timestamp: event.timestamp,
        });
        break;

      case "agent.idle":
        if (isActiveRun || activeRun?.agentId === payload.agentId) chainPending = false;
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: "Agent idle",
          detail: event.message,
          timestamp: event.timestamp,
        });
        break;

      case "approval.decided":
        pendingApproval = null;
        newTimeline.push({
          id: `item-${Date.now()}-${Math.random()}`,
          type: "run_status",
          title: `Approval decided: ${event.decision.toLowerCase()}`,
          detail: `Decision recorded for approval ${event.approvalId}`,
          timestamp: event.timestamp,
        });
        break;
    }

    if (event.type === "run.completed" || event.type === "run.failed") {
      activeFilePath = null;
    }

    // Rows this event added carry its type, so the conversation can tell them apart by meaning.
    for (let i = timeline.length; i < newTimeline.length; i++) {
      if (newTimeline[i]!.event === undefined) newTimeline[i] = { ...newTimeline[i]!, event: event.type };
    }

    const next: AgentRunView = { timeline: newTimeline, activeRun: updatedActiveRun, activeTask, chainPending, pendingApproval, activeFilePath };
    set(selected ? { ...next, agents: agentsWithStatus } : { views: { ...get().views, [payload.agentId]: next }, agents: agentsWithStatus });

    if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.stopped") {
      void get().refreshHistory();
    }
  },
}));
