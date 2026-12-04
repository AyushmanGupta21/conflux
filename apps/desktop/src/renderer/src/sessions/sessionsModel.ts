import type { Agent, AgentRun } from "@conflux/ipc";
import type { AgentRunView, AgentTimelineItem } from "../agent/agentStore";
import type { AgentState, TeamViewModel } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";

/**
 * Sessions home (docs/research/design-plan.md, phase B): one card per agent session on this
 * device, per teammate agent and per shared work item in progress. Pure: built from the agent
 * and team stores' state, so it is unit tested without a renderer.
 */

export type SessionStatus = "approval" | "working" | "waiting" | "failed" | "idle" | "offline";

export const SESSION_STATUS_LABEL: Record<SessionStatus, string> = {
  approval: "Needs approval",
  working: "Working",
  waiting: "Waiting",
  failed: "Failed",
  idle: "Idle",
  offline: "Offline",
};

/** "Status" sort: what needs a person first, then what is moving, then the quiet ones. */
const STATUS_ORDER: Record<SessionStatus, number> = { approval: 0, working: 1, waiting: 2, failed: 3, idle: 4, offline: 5 };

export type SessionCardKind = "session" | "teammate" | "work";

export interface CardPerson {
  /** Account id (stable colour); null for "you" when signed out. */
  id: string | null;
  name: string;
  /** Index of the `.remote-hue-N` class, or null (neutral). */
  hue: number | null;
}

export interface SessionCard {
  /** Stable React key and DOM id part: `session:<agentId>`, `agent:<teamAgentId>`, `work:<taskId>`. */
  key: string;
  kind: SessionCardKind;
  /** The local agent id (session), the team agent id (teammate) or the work item's task id. */
  id: string;
  title: string;
  /** The current or last task (sessions, agents); the progress line (work items). */
  subtitle: string | null;
  status: SessionStatus;
  /** "Auto" or the model's name; null when unknown (teammates, work items, models loading). */
  model: string | null;
  /** Files the session touched (most recent last), or the files a teammate agent holds. */
  files: string[];
  people: CardPerson[];
  /** Yours: sessions on this device and your agents on other devices. */
  mine: boolean;
  /** Epoch ms of the latest known activity (0 when unknown). */
  lastActivity: number;
  /** Work items: subtasks done of total. */
  progress: { done: number; total: number } | null;
  /** Teammate agents: "This device" / "Another device". */
  device: string | null;
  /** Your agent on this device as the team sees it: opens the local session. */
  localAgentId: string | null;
}

export interface Me {
  id: string | null;
  name: string;
}

export interface OwnSessionsInput {
  agents: readonly Agent[];
  selectedAgentId: string | null;
  /** The selected agent's view (the agent store's top-level state). */
  selectedView: AgentRunView;
  /** The other agents' views. */
  views: Readonly<Record<string, AgentRunView>>;
  history: readonly AgentRun[];
  /** Model label per agent id ("Auto", "GPT-OSS 120B"); missing = unknown. */
  modelLabels: Readonly<Record<string, string>>;
  me: Me;
}

const FILE_CHANGE_PREFIX = "File ";

/** Paths a session wrote, created or deleted (from `file.changed` timeline rows), most recent last. */
export function filesTouched(timeline: readonly AgentTimelineItem[]): string[] {
  const order: string[] = [];
  for (const item of timeline) {
    if (item.type !== "file_change" || !item.title.startsWith(FILE_CHANGE_PREFIX) || !item.detail) continue;
    const at = order.indexOf(item.detail);
    if (at >= 0) order.splice(at, 1);
    order.push(item.detail);
  }
  return order;
}

/** The status a session shows: its approval, its run, else the agent's own status. */
export function sessionStatus(agent: Pick<Agent, "status">, view: AgentRunView | undefined): SessionStatus {
  if (view?.pendingApproval) return "approval";
  if (view?.chainPending) return "working";
  switch (view?.activeRun?.status) {
    case "pending":
    case "running":
      return "working";
    case "waiting_approval":
      return "approval";
    case "paused":
      return "waiting";
    case "failed":
      return "failed";
    case "completed":
    case "cancelled":
      return "idle";
    default:
      break;
  }
  switch (agent.status) {
    case "working":
    case "planning":
    case "verifying":
      return "working";
    case "waiting_approval":
      return "approval";
    case "waiting":
    case "paused":
    case "blocked":
      return "waiting";
    case "failed":
      return "failed";
    case "offline":
      return "offline";
    default:
      return "idle";
  }
}

function lastTaskTitle(view: AgentRunView | undefined): string | null {
  if (!view) return null;
  if (view.activeTask?.title) return view.activeTask.title;
  for (let i = view.timeline.length - 1; i >= 0; i--) {
    const item = view.timeline[i]!;
    if (item.type === "user_task" && item.title.trim()) return item.title;
  }
  return null;
}

export function buildOwnSessionCards(input: OwnSessionsInput): SessionCard[] {
  const latestRun = new Map<string, AgentRun>();
  for (const run of input.history) {
    const prev = latestRun.get(run.agentId);
    if (!prev || run.startedAt > prev.startedAt) latestRun.set(run.agentId, run);
  }
  const you: CardPerson = { id: input.me.id, name: input.me.name, hue: input.me.id ? teammateHue(input.me.id) : null };
  return input.agents.map((agent) => {
    const view = agent.agentId === input.selectedAgentId ? input.selectedView : input.views[agent.agentId];
    const run = view?.activeRun ?? null;
    const past = latestRun.get(agent.agentId);
    // When work was last given to it (created, or a task started), not every streamed event:
    // a running session must not keep reordering the grid.
    let asked = 0;
    for (const item of view?.timeline ?? []) if (item.type === "user_task") asked = Math.max(asked, item.timestamp);
    const lastActivity = Math.max(agent.createdAt, asked, run?.startedAt ?? 0, past?.startedAt ?? 0);
    return {
      key: `session:${agent.agentId}`,
      kind: "session",
      id: agent.agentId,
      title: agent.name,
      subtitle: lastTaskTitle(view),
      status: sessionStatus(agent, view),
      model: input.modelLabels[agent.agentId] ?? null,
      files: view ? filesTouched(view.timeline) : [],
      people: [you],
      mine: true,
      lastActivity,
      progress: null,
      device: null,
      localAgentId: agent.agentId,
    };
  });
}

const TEAM_STATE_STATUS: Record<AgentState, SessionStatus> = {
  working: "working",
  waiting: "waiting",
  blocked: "waiting",
  idle: "idle",
  offline: "offline",
};

export interface TeamCardsInput {
  model: TeamViewModel | null;
  /** Team agent id → epoch ms of its last heartbeat (from `team:getStatus`). */
  heartbeats?: ReadonlyMap<string, number>;
}

/**
 * Teammates' agents (and your agents on other devices) and shared work items still open.
 * Your agents on this device are left out: they are the session cards.
 */
export function buildTeamCards({ model, heartbeats }: TeamCardsInput): SessionCard[] {
  if (!model) return [];
  const cards: SessionCard[] = [];
  const ownerOf = new Map<string, { id: string; name: string }>();
  for (const group of model.groups) {
    for (const a of group.agents) {
      ownerOf.set(a.agentId, { id: a.ownerId, name: a.ownerName });
      if (a.isMine && a.thisDevice) continue;
      cards.push({
        key: `agent:${a.agentId}`,
        kind: "teammate",
        id: a.agentId,
        title: a.name,
        subtitle: a.taskTitle ?? a.progressNote,
        status: TEAM_STATE_STATUS[a.state],
        model: null,
        files: a.currentFile ? [a.currentFile, ...a.claimedFiles.filter((f) => f !== a.currentFile)] : a.claimedFiles,
        people: [{ id: a.ownerId, name: a.isMine ? "You" : a.ownerName, hue: teammateHue(a.ownerId) }],
        mine: a.isMine,
        lastActivity: heartbeats?.get(a.agentId) ?? 0,
        progress: null,
        device: a.thisDevice ? "This device" : "Another device",
        localAgentId: a.localAgentId,
      });
    }
  }
  for (const w of model.work) {
    if (w.status === "done" || w.status === "cancelled" || (w.total > 0 && w.done === w.total)) continue;
    const people: CardPerson[] = [];
    const seen = new Set<string>();
    for (const s of w.subtasks) {
      const agentId = s.agent?.agentId;
      const owner = agentId ? ownerOf.get(agentId) : undefined;
      if (!owner || seen.has(owner.id)) continue;
      seen.add(owner.id);
      people.push({ id: owner.id, name: owner.name, hue: teammateHue(owner.id) });
    }
    const subtaskStates = w.subtasks.map((s) => s.state);
    const status: SessionStatus = subtaskStates.includes("working") ? "working" : subtaskStates.includes("waiting") ? "waiting" : "idle";
    const lastActivity = Math.max(0, ...w.messages.map((m) => Date.parse(m.createdAt) || 0));
    cards.push({
      key: `work:${w.taskId}`,
      kind: "work",
      id: w.taskId,
      title: w.title,
      subtitle: w.total > 0 ? `${w.done}/${w.total} done` : w.progressText,
      status,
      model: null,
      files: [],
      people,
      mine: false,
      lastActivity,
      progress: { done: w.done, total: w.total },
      device: null,
      localAgentId: null,
    });
  }
  return cards;
}

export type SessionFilter = "all" | "mine" | "team";
export type SessionSort = "activity" | "name" | "status";

export const FILTER_LABEL: Record<SessionFilter, string> = { all: "All", mine: "Mine", team: "Team" };
export const SORT_LABEL: Record<SessionSort, string> = { activity: "Last activity", name: "Name", status: "Status" };

export interface CardQuery {
  filter: SessionFilter;
  sort: SessionSort;
  search: string;
}

function byName(a: SessionCard, b: SessionCard): number {
  return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }) || a.key.localeCompare(b.key);
}

/** Filter (All / Mine / Team), search (title, task, people) and sort; stable for equal cards. */
export function selectCards(cards: readonly SessionCard[], query: CardQuery): SessionCard[] {
  const needle = query.search.trim().toLowerCase();
  const kept = cards.filter((c) => {
    if (query.filter === "mine" && !c.mine) return false;
    if (query.filter === "team" && c.mine) return false;
    if (!needle) return true;
    return [c.title, c.subtitle ?? "", ...c.people.map((p) => p.name)].some((text) => text.toLowerCase().includes(needle));
  });
  const compare =
    query.sort === "name"
      ? byName
      : query.sort === "status"
        ? (a: SessionCard, b: SessionCard) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || byName(a, b)
        : (a: SessionCard, b: SessionCard) => b.lastActivity - a.lastActivity || byName(a, b);
  return kept.sort(compare);
}

/** "3 files: a.ts, b.ts +1" / "hello.txt" / null. */
export function filesSummary(files: readonly string[]): string | null {
  if (files.length === 0) return null;
  const names = files
    .slice(-2)
    .reverse()
    .map((f) => f.split(/[\\/]/).pop() || f);
  const more = files.length - names.length;
  return more > 0 ? `${names.join(", ")} +${more}` : names.join(", ");
}
