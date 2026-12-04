import type { TeamDependency } from "@conflux/ipc";
import type { AgentTimelineItem, AgentRunView } from "../agent/agentStore";
import { commandLineOf, exploreTarget } from "../agent/conversationModel";
import type { CardPerson, SessionCard, SessionStatus } from "../sessions/sessionsModel";
import { cap, type AgentState, type SubtaskState, type TeamAgentRow, type TeamViewModel, type WorkItemRow } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";

/**
 * Agents map (docs/research/design-plan.md, phase E): the project, its shared work items, their
 * subtasks and the agents on them (this device's sessions and teammates' agents), as a graph of
 * nodes and edges for the canvas. Pure: built from the session cards and the Team view model, so
 * it is unit tested without a renderer. Every title, name and note is teammate or model text and
 * is only ever rendered as React text.
 */

export type MapStatus = "running" | "approval" | "waiting" | "idle" | "failed" | "done" | "offline";

export const MAP_STATUS_LABEL: Record<MapStatus, string> = {
  running: "Running",
  approval: "Needs approval",
  waiting: "Waiting",
  idle: "Idle",
  failed: "Failed",
  done: "Done",
  offline: "Offline",
};

export type MapNodeKind = "project" | "work" | "subtask" | "agent";

/** What opening a node does: a local session opens its conversation, shared items the Team view. */
export type MapOpenTarget =
  | { kind: "session"; agentId: string }
  | { kind: "team"; testId: string | null };

export interface MapNode {
  /** Stable key: `project`, `work:<taskId>`, `task:<taskId>`, `session:<localAgentId>`, `agent:<teamAgentId>`. */
  key: string;
  kind: MapNodeKind;
  /** The node it hangs from (null for the project). */
  parent: string | null;
  title: string;
  /** Second line: "Shared work", "Subtask", "Ada · this device", "Bob · another device". */
  label: string;
  /** The person it belongs to (their colour is the card's left bar); null = neutral. */
  owner: CardPerson | null;
  /** Agents: "Auto" or the model's name (local sessions); null when unknown. */
  model: string | null;
  /** What it is doing now, in mono metadata ("Running npm test", "2 of 5 done"). */
  activity: string | null;
  status: MapStatus;
  open: MapOpenTarget;
}

export type MapEdgeKind = "tree" | "blocked" | "dependency";

export interface MapEdge {
  key: string;
  /** For dependencies: the task waited on. */
  from: string;
  /** For dependencies: the task that waits. */
  to: string;
  /** `tree`: hangs from; `blocked`: waits on an unfinished task (dashed); `dependency`: a satisfied one. */
  kind: MapEdgeKind;
}

export interface AgentsMapGraph {
  /** Siblings in a stable order (never by status), parents before children. */
  nodes: MapNode[];
  edges: MapEdge[];
  /** Agent node key → the node it hangs from (feed back as `previousParents`). */
  parents: Map<string, string>;
}

export interface AgentsMapInput {
  /** The project's name: the linked shared project, else the folder. */
  projectName: string;
  /** Whether the folder is linked to a shared project the map can show (signed in). */
  linked: boolean;
  /** This device's sessions (the Sessions home `session` cards), in the agent list's order. */
  sessions: readonly SessionCard[];
  /** Local agent id → what the session is doing now (see `sessionActivity`). */
  activity?: Readonly<Record<string, string | null>>;
  team: TeamViewModel | null;
  dependencies?: readonly TeamDependency[];
  /**
   * Where each agent hung last time. An agent that is no longer on any task stays next to the
   * one it was on, so a status change never makes it jump across the map.
   */
  previousParents?: ReadonlyMap<string, string>;
}

const SESSION_STATUS: Record<SessionStatus, MapStatus> = {
  approval: "approval",
  working: "running",
  waiting: "waiting",
  failed: "failed",
  idle: "idle",
  offline: "offline",
};

const AGENT_STATE_STATUS: Record<AgentState, MapStatus> = {
  working: "running",
  waiting: "waiting",
  blocked: "waiting",
  idle: "idle",
  offline: "offline",
};

const SUBTASK_STATUS: Record<SubtaskState, MapStatus> = {
  done: "done",
  working: "running",
  waiting: "waiting",
  ready: "idle",
  cancelled: "done",
  other: "idle",
};

const ACTIVITY_MAX = 140;

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

export const workKey = (taskId: string): string => `work:${taskId}`;
export const taskKey = (taskId: string): string => `task:${taskId}`;
export const sessionKey = (agentId: string): string => `session:${agentId}`;
export const teamAgentKey = (agentId: string): string => `agent:${agentId}`;
export const PROJECT_KEY = "project";

function workStatus(w: WorkItemRow): MapStatus {
  if (w.status === "done" || (w.total > 0 && w.done === w.total)) return "done";
  if (w.status === "cancelled") return "done";
  const states = w.subtasks.map((s) => s.state);
  if (states.includes("working")) return "running";
  if (states.includes("waiting")) return "waiting";
  return "idle";
}

function teamAgentActivity(a: TeamAgentRow): string | null {
  if (a.currentFile) return cap(a.currentTool ? `${a.currentTool} · ${a.currentFile}` : a.currentFile, ACTIVITY_MAX);
  const note = a.progressNote?.split("\n").find((line) => line.trim());
  if (note) return cap(note, ACTIVITY_MAX);
  return a.taskTitle ? cap(a.taskTitle, ACTIVITY_MAX) : null;
}

/**
 * One line for what a session is doing now, from its latest timeline row: "Approve run_command",
 * "Running npm test", "Editing src/a.ts", "Reading README.md", "Thinking", "Run completed".
 * Null when the timeline has nothing to say (the card shows the task instead).
 */
export function sessionActivity(view: AgentRunView | undefined): string | null {
  if (!view) return null;
  if (view.pendingApproval) return cap(`Approve ${view.pendingApproval.toolName}`, ACTIVITY_MAX);
  for (let i = view.timeline.length - 1; i >= 0; i--) {
    const line = itemActivity(view.timeline[i]!);
    if (line) return cap(line, ACTIVITY_MAX);
  }
  return null;
}

function itemActivity(item: AgentTimelineItem): string | null {
  switch (item.type) {
    case "tool_call": {
      const done = item.status === "completed" || item.status === "failed" || item.status === "rejected";
      switch (item.toolName) {
        case "write_file": {
          const path = typeof item.input?.["relativePath"] === "string" ? (item.input["relativePath"] as string) : "a file";
          return `${done ? "Edited" : "Editing"} ${path}`;
        }
        case "run_command": {
          const command = commandLineOf(item.input) || "a command";
          return `${done ? "Ran" : "Running"} ${command}`;
        }
        case "read_file":
        case "list_files":
        case "search":
        case "git_status":
        case "git_diff":
        case "team_status":
          return `${done ? "Read" : "Reading"} ${exploreTarget(item)}`;
        default:
          return item.toolName ?? null;
      }
    }
    case "thought":
      return "Thinking";
    case "file_change":
      return item.title.startsWith("File ") ? item.title : null;
    case "run_status":
      return item.title === "Run started" ? null : item.title;
    case "verification":
      return item.title;
    default:
      return null;
  }
}

/** The map's nodes and edges. Sibling order and agent placement never depend on status. */
export function buildAgentsMap(input: AgentsMapInput): AgentsMapGraph {
  const team = input.linked ? input.team : null;
  const nodes = new Map<string, MapNode>();
  const children = new Map<string, MapNode[]>();
  const add = (node: MapNode): void => {
    nodes.set(node.key, node);
    if (node.parent) children.set(node.parent, [...(children.get(node.parent) ?? []), node]);
  };

  const workCount = team?.work.length ?? 0;
  add({
    key: PROJECT_KEY,
    kind: "project",
    parent: null,
    title: cap(input.projectName, 120) || "This folder",
    label: input.linked ? "Shared project" : "Local only",
    owner: null,
    model: null,
    activity: null,
    status: "idle",
    open: { kind: "team", testId: null },
  });

  // ---- shared work and subtasks (title order, so they never reorder as their status changes)
  const ownerByTeamAgent = new Map<string, TeamAgentRow>();
  for (const g of team?.groups ?? []) for (const a of g.agents) ownerByTeamAgent.set(a.agentId, a);
  const personOf = (teamAgentId: string | undefined): CardPerson | null => {
    const row = teamAgentId ? ownerByTeamAgent.get(teamAgentId) : undefined;
    return row ? { id: row.ownerId, name: row.isMine ? "You" : row.ownerName, hue: teammateHue(row.ownerId) } : null;
  };

  const works = [...(team?.work ?? [])].sort((a, b) => compareText(a.title, b.title) || a.taskId.localeCompare(b.taskId));
  for (const w of works) {
    add({
      key: workKey(w.taskId),
      kind: "work",
      parent: PROJECT_KEY,
      title: w.title,
      label: "Shared work",
      owner: null,
      model: null,
      activity: w.progressText,
      status: workStatus(w),
      open: { kind: "team", testId: `team-work-${w.taskId}` },
    });
    const subtasks = w.subtasks.filter((s) => s.state !== "cancelled").sort((a, b) => compareText(a.title, b.title) || a.taskId.localeCompare(b.taskId));
    for (const s of subtasks) {
      if (nodes.has(taskKey(s.taskId))) continue;
      add({
        key: taskKey(s.taskId),
        kind: "subtask",
        parent: workKey(w.taskId),
        title: s.title,
        label: "Subtask",
        owner: personOf((s.agent ?? s.reservedFor)?.agentId),
        model: null,
        activity: cap(s.description, ACTIVITY_MAX),
        status: SUBTASK_STATUS[s.state],
        open: { kind: "team", testId: `team-subtask-${s.taskId}` },
      });
    }
  }

  // ---- agents: this device's sessions, then teammates' agents (and yours on other devices)
  const taskNode = (taskId: string | null | undefined): string | null => {
    if (!taskId) return null;
    if (nodes.has(taskKey(taskId))) return taskKey(taskId);
    if (nodes.has(workKey(taskId))) return workKey(taskId);
    return null;
  };
  /** Team agent id → subtask node keys it is on (working) or did (done). */
  const workingOn = new Map<string, string>();
  const did = new Map<string, string>();
  for (const w of works) {
    for (const s of w.subtasks) {
      const id = s.agent?.agentId;
      if (!id || !nodes.has(taskKey(s.taskId))) continue;
      if (s.state === "working" && !workingOn.has(id)) workingOn.set(id, taskKey(s.taskId));
      if (s.state === "done" && !did.has(id)) did.set(id, taskKey(s.taskId));
    }
  }
  const parents = new Map<string, string>();
  const place = (key: string, teamRow: TeamAgentRow | null): string => {
    const previous = input.previousParents?.get(key);
    const parent =
      (teamRow ? (taskNode(teamRow.taskId) ?? workingOn.get(teamRow.agentId)) : undefined) ??
      (previous && previous !== key && nodes.has(previous) && nodes.get(previous)!.kind !== "agent" ? previous : undefined) ??
      (teamRow ? did.get(teamRow.agentId) : undefined) ??
      PROJECT_KEY;
    parents.set(key, parent);
    return parent;
  };

  // Your agents on this device, as the team registry sees them (they are the session nodes).
  const teamRowOfSession = new Map<string, TeamAgentRow>();
  for (const a of ownerByTeamAgent.values()) if (a.isMine && a.thisDevice && a.localAgentId) teamRowOfSession.set(a.localAgentId, a);

  for (const card of input.sessions) {
    if (card.kind !== "session") continue;
    const key = sessionKey(card.id);
    if (nodes.has(key)) continue;
    const row = teamRowOfSession.get(card.id) ?? null;
    const you = card.people[0] ?? null;
    add({
      key,
      kind: "agent",
      parent: place(key, row),
      title: card.title,
      label: `${you?.name ?? "You"} · this device`,
      owner: you,
      model: card.model,
      activity: input.activity?.[card.id] ?? card.subtitle,
      status: SESSION_STATUS[card.status],
      open: { kind: "session", agentId: card.id },
    });
  }

  const teamAgents = [...ownerByTeamAgent.values()]
    .filter((a) => !(a.isMine && a.thisDevice))
    .sort((a, b) => Number(b.isMine) - Number(a.isMine) || compareText(a.ownerName, b.ownerName) || compareText(a.name, b.name) || a.agentId.localeCompare(b.agentId));
  for (const a of teamAgents) {
    const key = teamAgentKey(a.agentId);
    add({
      key,
      kind: "agent",
      parent: place(key, a),
      title: a.name,
      label: `${a.isMine ? "You" : a.ownerName} · ${a.thisDevice ? "this device" : "another device"}`,
      owner: { id: a.ownerId, name: a.isMine ? "You" : a.ownerName, hue: teammateHue(a.ownerId) },
      model: null,
      activity: teamAgentActivity(a),
      status: AGENT_STATE_STATUS[a.state],
      open: a.localAgentId ? { kind: "session", agentId: a.localAgentId } : { kind: "team", testId: `team-agent-${a.agentId}` },
    });
  }

  const project = nodes.get(PROJECT_KEY)!;
  const agentCount = [...nodes.values()].filter((n) => n.kind === "agent").length;
  const working = [...nodes.values()].filter((n) => n.kind === "agent" && (n.status === "running" || n.status === "approval")).length;
  project.activity = [workCount > 0 ? `${workCount} work item${workCount === 1 ? "" : "s"}` : null, `${agentCount} agent${agentCount === 1 ? "" : "s"}`, working > 0 ? `${working} working` : null]
    .filter(Boolean)
    .join(" · ");

  // ---- order: depth first from the project; under a node, work and subtasks before agents
  const KIND_ORDER: Record<MapNodeKind, number> = { project: 0, work: 1, subtask: 2, agent: 3 };
  const ordered: MapNode[] = [];
  const visit = (node: MapNode): void => {
    ordered.push(node);
    const list = [...(children.get(node.key) ?? [])];
    // Stable sort: insertion order (title order, session order) within a kind.
    list.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    for (const child of list) visit(child);
  };
  visit(project);

  // ---- edges: hangs-from, then dependencies between tasks on the map
  const edges: MapEdge[] = ordered.filter((n) => n.parent).map((n) => ({ key: `tree:${n.key}`, from: n.parent!, to: n.key, kind: "tree" }));
  const seen = new Set<string>();
  for (const d of team ? (input.dependencies ?? []) : []) {
    const from = taskNode(d.target_task_id);
    const to = taskNode(d.source_task_id);
    if (!from || !to || from === to || seen.has(d.dependency_id)) continue;
    seen.add(d.dependency_id);
    edges.push({ key: `dep:${d.dependency_id}`, from, to, kind: d.status === "pending" ? "blocked" : "dependency" });
  }

  return { nodes: ordered, edges, parents };
}

/** True when there is nothing on the map but the project itself. */
export function isEmptyMap(graph: AgentsMapGraph): boolean {
  return graph.nodes.length <= 1;
}

/** The accessible name of a node's open button: "Agent 1, agent, Running, Auto, Editing a.ts". */
export function nodeDescription(node: MapNode): string {
  const kind = node.kind === "project" ? "project" : node.kind === "work" ? "shared work" : node.kind === "subtask" ? "subtask" : "agent";
  const parts = [kind, node.kind === "project" ? null : MAP_STATUS_LABEL[node.status], node.kind === "agent" ? node.label : null, node.model, node.activity];
  return parts.filter(Boolean).join(" · ");
}
