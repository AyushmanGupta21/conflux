import type { CloudPresenceMember, TeamChangeset, TeamStatus } from "@conflux/ipc";

/**
 * Team view model (docs/plans/multi-device-agents.md, slice 3).
 *
 * Pure functions: the server's coordination state (`team:getStatus`) plus ephemeral presence
 * in, a picture of who is working where out. Rules:
 *  - canonical state wins over presence (collaboration.md #60): a file/tool from presence is
 *    shown only while the server says the agent is live and on a run;
 *  - a presence `agents` entry is trusted only when the agent belongs to the member who sent
 *    it (a connection can only speak for its own agents);
 *  - every name, title and note is teammate data and is only ever rendered as text.
 */

export type AgentState = "working" | "waiting" | "blocked" | "idle" | "offline";

export const AGENT_STATE_LABEL: Record<AgentState, string> = {
  working: "Working",
  waiting: "Waiting",
  blocked: "Blocked",
  idle: "Idle",
  offline: "Offline",
};

const STATE_ORDER: Record<AgentState, number> = { working: 0, waiting: 1, blocked: 2, idle: 3, offline: 4 };

export interface TeamAgentRow {
  agentId: string;
  name: string;
  role: string;
  ownerId: string;
  ownerName: string;
  isMine: boolean;
  thisDevice: boolean;
  /** Your own agent on this device: its local agent id (opens its run in the Agents panel). */
  localAgentId: string | null;
  state: AgentState;
  taskId: string | null;
  taskTitle: string | null;
  /** From presence: the file the agent is on right now. */
  currentFile: string | null;
  currentTool: string | null;
  claimedFiles: string[];
  progressNote: string | null;
}

export interface TeamPersonGroup {
  userId: string;
  name: string;
  isMe: boolean;
  agents: TeamAgentRow[];
  /** Agents on a run (working, waiting or blocked). */
  active: number;
}

export interface BlockedTaskRow {
  taskId: string;
  title: string;
  waitingOn: Array<{ taskId: string; title: string; status: string | null }>;
  /** "waiting on “A” (in progress), “B” (ready)" */
  text: string;
}

export interface HandoffRow {
  runId: string;
  taskId: string;
  taskTitle: string;
  agentName: string;
  ownerName: string;
  isMine: boolean;
  status: string;
  note: string | null;
  endedAt: string | null;
  /** "Bob's agent ‘Refactor API’ stopped on “Add orders endpoint”" */
  text: string;
  /** "Bob's agent ‘Refactor API’ handed it off" (the task is shown next to it). */
  byText: string;
}

export interface ReadyTaskRow {
  taskId: string;
  title: string;
  priority: string;
}

export interface FileMark {
  path: string;
  agentId: string;
  agentName: string;
  ownerId: string;
  ownerName: string;
  isMine: boolean;
  taskTitle: string | null;
  /** Holds a server claim on the file. */
  claimed: boolean;
  /** Presence says the agent is on the file right now. */
  editing: boolean;
  tool: string | null;
}

/** Who is on (or did) a subtask: an agent of the registry, or nobody yet. */
export interface WorkAgentRef {
  agentId: string;
  name: string;
  ownerName: string;
  isMine: boolean;
  /** "Bob's agent ‘API Agent’" */
  phrase: string;
}

export type SubtaskState = "done" | "working" | "waiting" | "ready" | "cancelled" | "other";

/** How a teammate's changeset stands on this device (slice 7). */
export type ChangesetState = "applied" | "merged" | "conflict" | "incomplete" | "not_applied" | "yours" | "expired" | "empty";

/** The code a subtask's run shared, as the Team view shows it under the subtask. */
export interface SubtaskChangeset {
  changesetId: string;
  kind: "complete" | "partial";
  fileCount: number;
  withheldCount: number;
  state: ChangesetState;
  /** Shared by one of your agents (it is already on the device that ran it). */
  byMe: boolean;
  /** "Bob's agent ‘API Agent’" */
  by: string;
  conflicts: number;
  /** "3 files · applied here", "3 files · 2 conflicts", "2 files · not applied here · 1 not shared". */
  text: string;
  /** "Apply to my checkout" makes sense: someone else's, kept, and not fully applied here yet. */
  canApply: boolean;
}

export interface WorkSubtaskRow {
  taskId: string;
  title: string;
  status: string;
  state: SubtaskState;
  agent: WorkAgentRef | null;
  /** Kept for one agent (assigned) and nobody is on it yet. */
  reservedFor: WorkAgentRef | null;
  waitingOn: Array<{ taskId: string; title: string; status: string | null }>;
  /** "done · Your agent ‘General’", "waiting on “API” (in progress)", "Bob's agent ‘API’ is on it", "ready". */
  description: string;
  /** Slice 7: the code its run shared (the latest changeset of the task), if any. */
  changeset: SubtaskChangeset | null;
}

export interface WorkMessageRow {
  messageId: string;
  /** "Bob's agent ‘API Agent’" or the person's name ("you" for yours). */
  from: string;
  /** "Your agent ‘General’", or "everyone on this work". */
  to: string;
  text: string;
  kind: string;
  createdAt: string;
  fromAgent: boolean;
  isMine: boolean;
}

export interface WorkItemRow {
  taskId: string;
  title: string;
  status: string;
  subtasks: WorkSubtaskRow[];
  done: number;
  total: number;
  /** "2 of 5 done" / "No subtasks yet" / "All 5 done" */
  progressText: string;
  /** Oldest first, at most the latest 20. */
  messages: WorkMessageRow[];
}

export interface TeamViewModel {
  groups: TeamPersonGroup[];
  /** Shared work items: a task split into subtasks across agents (slice 6). */
  work: WorkItemRow[];
  blocked: BlockedTaskRow[];
  handoffs: HandoffRow[];
  ready: ReadyTaskRow[];
  /** Project-relative path → agents on it. */
  marks: Map<string, FileMark[]>;
  agentCount: number;
  /** Agents on a run, all people. */
  activeCount: number;
}

export interface TeamModelInput {
  status: TeamStatus;
  presence: readonly CloudPresenceMember[];
  /** Signed-in user id. */
  me: string | null;
  /** Work items created from this window that have no subtasks yet (they show so subtasks can be added). */
  localWorkItems?: readonly string[];
}

const TASK_STATUS_LABEL: Record<string, string> = {
  backlog: "backlog",
  ready: "ready",
  in_progress: "in progress",
  blocked: "blocked",
  in_review: "in review",
  verifying: "verifying",
  done: "done",
  cancelled: "cancelled",
};

export function taskStatusLabel(status: string | null | undefined): string {
  if (!status) return "unknown";
  return TASK_STATUS_LABEL[status] ?? status.replace(/_/g, " ");
}

const HANDOFF_VERB: Record<string, string> = {
  handed_off: "handed off",
  abandoned: "went offline on",
  failed: "could not finish",
  cancelled: "stopped on",
};

/** "Your agent ‘X’" or "Bob's agent ‘X’". */
export function agentPhrase(agentName: string, ownerName: string, isMine: boolean): string {
  const name = agentName || "Agent";
  return isMine ? `Your agent ‘${name}’` : `${possessive(ownerName)} agent ‘${name}’`;
}

function possessive(name: string): string {
  const n = name.trim() || "A teammate";
  if (n === "A teammate") return "A teammate's";
  return /s$/i.test(n) ? `${n}'` : `${n}'s`;
}

export function agentState(agent: { status: string; online: boolean }): AgentState {
  if (!agent.online || agent.status === "offline") return "offline";
  switch (agent.status) {
    case "working":
    case "running":
    // Verifying (G7) is still on its run: its claims, task and file stay its own.
    case "verifying":
      return "working";
    case "waiting":
    case "paused":
      return "waiting";
    case "blocked":
      return "blocked";
    default:
      return "idle";
  }
}

const isOnRun = (state: AgentState): boolean => state === "working" || state === "waiting" || state === "blocked";

/** Every place a task title can come from, best source first. */
function titleIndex(status: TeamStatus): Map<string, string> {
  const titles = new Map<string, string>();
  const put = (id: string, title: string | null | undefined): void => {
    const t = cap(title, LIMITS.title);
    if (t && !titles.has(id)) titles.set(id, t);
  };
  for (const t of status.tasks ?? []) put(t.task_id, t.title);
  for (const t of status.ready_tasks) put(t.task_id, t.title);
  for (const c of status.claims) if (c.task) put(c.task.task_id, c.task.title);
  return titles;
}

/** Display caps for teammate text (the server enforces the same limits; this is defence in depth). */
export const LIMITS = { name: 80, title: 300, note: 4000, path: 500, tool: 64, message: 2000 } as const;

/** Messages kept per work item in the view (the newest). */
export const WORK_MESSAGES_SHOWN = 20;

/** Untrusted text for display: control characters become spaces, at most `max` characters. */
export function cap(value: string | null | undefined, max: number, multiline = false): string {
  if (!value) return "";
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(multiline ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/**
 * Presence the member is allowed to report: an entry counts only when its agent is in the
 * server registry (`team:getStatus`) and is owned by the member who sent it. Everything else
 * (unknown ids, another member's agent) is ignored: the gateway checks the shape of the
 * `agents` field, not who the agents belong to.
 */
export function trustedPresence(
  status: Pick<TeamStatus, "agents">,
  presence: readonly CloudPresenceMember[],
): Map<string, { file: string | null; tool: string | null }> {
  const ownerOf = new Map(status.agents.map((a) => [a.agent_id, a.owner.user_id]));
  const out = new Map<string, { file: string | null; tool: string | null }>();
  // Newest connection last, so it wins.
  const members = [...presence].sort((a, b) => a.last_seen.localeCompare(b.last_seen));
  for (const m of members) {
    for (const entry of m.agents ?? []) {
      const owner = ownerOf.get(entry.agent_id);
      if (owner === undefined || owner !== m.user_id) continue;
      const tool = cap(entry.current_tool, LIMITS.tool);
      out.set(entry.agent_id, { file: cleanPath(entry.current_file), tool: /^[A-Za-z0-9_.:-]+$/.test(tool) ? tool : null });
    }
  }
  return out;
}

/** Project-relative, forward slashes; anything else is not a workspace path and is dropped. */
export function cleanPath(path: string | null | undefined): string | null {
  if (!path || path.length > LIMITS.path) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(path)) return null;
  const p = path.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  return p;
}

const SUBTASK_ORDER: Record<SubtaskState, number> = { working: 0, ready: 1, waiting: 2, other: 3, done: 4, cancelled: 5 };

/**
 * Shared work items (docs/plans/multi-device-agents.md, slice 6): every task that has subtasks
 * (plus the ones just created here, still empty), with each subtask's state, the agent on it or
 * that did it, what it waits on, and the messages about the work. Agents are named only from the
 * team registry; message names come from the server's record of the sender. Everything is
 * teammate text, capped and cleaned.
 */
export function buildWorkItems(
  status: TeamStatus,
  presence: readonly CloudPresenceMember[],
  me: string | null,
  localWorkItems: readonly string[] = [],
): WorkItemRow[] {
  const tasks = new Map<string, TeamStatus["tasks"][number]>();
  for (const t of status.tasks ?? []) tasks.set(t.task_id, t);
  for (const t of status.ready_tasks) if (!tasks.has(t.task_id)) tasks.set(t.task_id, t);
  const titles = titleIndex(status);
  const presenceName = new Map(presence.map((m) => [m.user_id, m.display_name]));
  const agentById = new Map(status.agents.map((a) => [a.agent_id, a]));
  const ref = (agentId: string | null | undefined): WorkAgentRef | null => {
    const a = agentId ? agentById.get(agentId) : undefined;
    if (!a) return null;
    const name = cap(a.name, LIMITS.name) || "Agent";
    const ownerName = cap(a.owner.display_name, LIMITS.name) || cap(presenceName.get(a.owner.user_id), LIMITS.name) || "A teammate";
    const isMine = me !== null && a.owner.user_id === me;
    return { agentId: a.agent_id, name, ownerName, isMine, phrase: agentPhrase(name, ownerName, isMine) };
  };
  const runningOn = new Map(status.runs.filter((r) => r.status === "running").map((r) => [r.task_id, r.agent_id]));
  const pending = new Map<string, Array<{ taskId: string; title: string; status: string | null }>>();
  for (const d of status.dependencies) {
    if (d.status !== "pending") continue;
    pending.set(d.source_task_id, [
      ...(pending.get(d.source_task_id) ?? []),
      { taskId: d.target_task_id, title: titles.get(d.target_task_id) ?? "another task", status: d.target_status },
    ]);
  }

  const children = new Map<string, string[]>();
  for (const t of tasks.values()) {
    if (t.parent_task_id && tasks.has(t.parent_task_id)) children.set(t.parent_task_id, [...(children.get(t.parent_task_id) ?? []), t.task_id]);
  }
  const ids = [...new Set([...children.keys(), ...localWorkItems.filter((id) => tasks.has(id))])];

  const messagesByWork = new Map<string, WorkMessageRow[]>();
  // Newest first from the server; kept oldest first per work item.
  for (const m of [...(status.messages ?? [])].reverse()) {
    if (!m.work_task_id) continue;
    const fromAgent = m.from.type === "agent";
    const sender = fromAgent && m.from.agent_id ? ref(m.from.agent_id) : null;
    const userName = cap(m.from.user_name, LIMITS.name) || "A teammate";
    const mineUser = me !== null && m.from.user_id === me;
    // An agent message is attributed by the registry only when the agent belongs to the sender.
    const from = sender && agentById.get(sender.agentId)?.owner.user_id === m.from.user_id ? sender.phrase : fromAgent ? `${mineUser ? "Your" : possessive(userName)} agent` : mineUser ? "You" : userName;
    const to = m.to_agent ? (ref(m.to_agent.agent_id)?.phrase ?? `agent ‘${cap(m.to_agent.name, LIMITS.name) || "Agent"}’`) : "everyone on this work";
    const list = messagesByWork.get(m.work_task_id) ?? [];
    list.push({
      messageId: m.message_id,
      from,
      to,
      text: cap(m.body, LIMITS.message, true),
      kind: m.message_type,
      createdAt: m.created_at,
      fromAgent,
      isMine: mineUser,
    });
    messagesByWork.set(m.work_task_id, list);
  }

  const items: WorkItemRow[] = ids.map((id) => {
    const parent = tasks.get(id)!;
    const subtasks: WorkSubtaskRow[] = (children.get(id) ?? []).map((cid) => {
      const t = tasks.get(cid)!;
      const waitingOn = pending.get(cid) ?? [];
      const onIt = ref(runningOn.get(cid));
      const assigned = t.assignee?.type === "agent" ? ref(t.assignee.id) : null;
      let state: SubtaskState;
      if (t.status === "done") state = "done";
      else if (t.status === "cancelled") state = "cancelled";
      else if (onIt || t.status === "in_progress") state = "working";
      else if (waitingOn.length > 0) state = "waiting";
      else if (t.status === "ready") state = "ready";
      else state = "other";
      const agent = state === "done" || state === "working" ? (onIt ?? assigned) : null;
      const reservedFor = state === "ready" || state === "waiting" ? assigned : null;
      let description: string;
      switch (state) {
        case "done":
          description = agent ? `done · ${agent.phrase}` : "done";
          break;
        case "working":
          description = agent ? `${agent.phrase} is on it` : "in progress";
          break;
        case "waiting":
          description = reservedFor ? `${dependencyText(waitingOn)} · for ${reservedFor.phrase}` : dependencyText(waitingOn);
          break;
        case "ready":
          description = reservedFor ? `ready · for ${reservedFor.phrase}` : "ready";
          break;
        default:
          description = taskStatusLabel(t.status);
      }
      const changeset = changesetOf(status, cid, me, presenceName);
      return { taskId: cid, title: cap(t.title, LIMITS.title) || "Untitled task", status: t.status, state, agent, reservedFor, waitingOn, description, changeset };
    });
    // Order: the work as it flows (working, ready, waiting, then done), stable by title.
    subtasks.sort((x, y) => SUBTASK_ORDER[x.state] - SUBTASK_ORDER[y.state]);
    const done = subtasks.filter((s) => s.state === "done").length;
    const open = subtasks.filter((s) => s.state !== "cancelled").length;
    const progressText = open === 0 ? "No subtasks yet" : done === open ? `All ${open} done` : `${done} of ${open} done`;
    return {
      taskId: id,
      title: cap(parent.title, LIMITS.title) || "Untitled work",
      status: parent.status,
      subtasks,
      done,
      total: open,
      progressText,
      messages: (messagesByWork.get(id) ?? []).slice(-WORK_MESSAGES_SHOWN),
    };
  });
  // Unfinished work first, then by title.
  items.sort((x, y) => Number(x.total > 0 && x.done === x.total) - Number(y.total > 0 && y.done === y.total) || x.title.localeCompare(y.title));
  return items;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The state of one changeset on this device, and its one-line description:
 * expired, yours, not applied here, conflicts, partly applied, merged, applied here.
 */
export function describeChangeset(c: TeamChangeset, me: string | null, ownerName = ""): SubtaskChangeset {
  const byMe = me !== null && c.agent?.owner_user_id === me;
  const files = plural(c.file_count, "file");
  const local = c.local;
  let state: ChangesetState;
  let status: string;
  if (c.expired) {
    state = "expired";
    status = "no longer kept";
  } else if (c.file_count === 0) {
    state = "empty";
    status = "nothing shared";
  } else if (byMe && !local) {
    state = "yours";
    status = "shared by you";
  } else if (!local) {
    state = "not_applied";
    status = "not applied here";
  } else if (local.conflicts > 0) {
    state = "conflict";
    status = plural(local.conflicts, "conflict");
  } else if (local.status === "incomplete") {
    state = "incomplete";
    status = "partly applied";
  } else if (local.merged > 0) {
    state = "merged";
    status = "merged";
  } else {
    state = "applied";
    status = "applied here";
  }
  const withheld = c.withheld_count > 0 ? ` · ${c.withheld_count} not shared` : "";
  const name = cap(c.agent?.name, LIMITS.name) || "Agent";
  const owner = cap(c.agent?.owner_name, LIMITS.name) || ownerName || "A teammate";
  return {
    changesetId: c.changeset_id,
    kind: c.kind,
    fileCount: c.file_count,
    withheldCount: c.withheld_count,
    state,
    byMe,
    by: c.agent ? agentPhrase(name, owner, byMe) : "An agent",
    conflicts: local?.conflicts ?? 0,
    text: `${c.file_count === 0 ? "No files" : files} · ${status}${withheld}`,
    canApply: !c.expired && c.file_count > 0 && (state === "not_applied" || state === "incomplete" || state === "conflict"),
  };
}

/** The latest changeset of `taskId` (a completed run's, else a handed-off run's partial one). */
function changesetOf(status: TeamStatus, taskId: string, me: string | null, presenceName: Map<string, string>): SubtaskChangeset | null {
  const all = (status.changesets ?? []).filter((c) => c.task_id === taskId);
  const c = all.find((x) => x.kind === "complete") ?? all[0];
  if (!c) return null;
  return describeChangeset(c, me, c.agent ? (presenceName.get(c.agent.owner_user_id) ?? "") : "");
}

export function buildTeamModel({ status, presence, me, localWorkItems = [] }: TeamModelInput): TeamViewModel {
  const titles = titleIndex(status);
  const live = trustedPresence(status, presence);
  const presenceName = new Map(presence.map((m) => [m.user_id, m.display_name]));
  const runByAgent = new Map(status.runs.map((r) => [r.agent_id, r]));
  const runById = new Map(status.runs.map((r) => [r.run_id, r]));
  const ownerNameOf = (userId: string, fromServer: string | null | undefined): string =>
    cap(fromServer, LIMITS.name) || cap(presenceName.get(userId), LIMITS.name) || "A teammate";

  const claimsByAgent = new Map<string, string[]>();
  for (const c of status.claims) {
    const path = cleanPath(c.resource_key);
    if (!path) continue;
    claimsByAgent.set(c.agent.agent_id, [...(claimsByAgent.get(c.agent.agent_id) ?? []), path]);
  }

  // ---- agents, grouped by person
  const rows: TeamAgentRow[] = status.agents.map((a) => {
    const state = agentState(a);
    const run = (a.current_run_id ? runById.get(a.current_run_id) : undefined) ?? runByAgent.get(a.agent_id);
    const taskId = a.current_task_id ?? run?.task_id ?? null;
    const here = isOnRun(state) ? live.get(a.agent_id) : undefined;
    return {
      agentId: a.agent_id,
      name: cap(a.name, LIMITS.name) || "Agent",
      role: cap(a.role, LIMITS.name),
      ownerId: a.owner.user_id,
      ownerName: ownerNameOf(a.owner.user_id, a.owner.display_name),
      isMine: me !== null && a.owner.user_id === me,
      thisDevice: a.this_device,
      localAgentId: me !== null && a.owner.user_id === me && a.this_device ? (a.local_agent_id ?? null) : null,
      state,
      taskId: isOnRun(state) ? taskId : null,
      taskTitle: isOnRun(state) && taskId ? (titles.get(taskId) ?? null) : null,
      currentFile: here?.file ?? null,
      currentTool: here?.tool ?? null,
      claimedFiles: [...(claimsByAgent.get(a.agent_id) ?? [])].sort(),
      progressNote: isOnRun(state) ? cap(run?.progress_note, LIMITS.note, true) || null : null,
    };
  });

  const byOwner = new Map<string, TeamPersonGroup>();
  for (const row of rows) {
    let group = byOwner.get(row.ownerId);
    if (!group) {
      group = { userId: row.ownerId, name: row.ownerName, isMe: row.isMine, agents: [], active: 0 };
      byOwner.set(row.ownerId, group);
    }
    group.agents.push(row);
    if (isOnRun(row.state)) group.active += 1;
  }
  for (const g of byOwner.values()) {
    g.agents.sort((x, y) => STATE_ORDER[x.state] - STATE_ORDER[y.state] || x.name.localeCompare(y.name) || x.agentId.localeCompare(y.agentId));
  }
  const groups = [...byOwner.values()].sort((x, y) => Number(y.isMe) - Number(x.isMe) || x.name.localeCompare(y.name) || x.userId.localeCompare(y.userId));

  // ---- shared work items; their subtasks are listed there, not again under Blocked / Ready
  const work = buildWorkItems(status, presence, me, localWorkItems);
  const inWork = new Set(work.flatMap((w) => w.subtasks.map((s) => s.taskId)));

  // ---- blocked tasks: pending dependencies, grouped by the waiting task
  const waiting = new Map<string, BlockedTaskRow>();
  for (const d of status.dependencies) {
    if (d.status !== "pending" || inWork.has(d.source_task_id)) continue;
    let row = waiting.get(d.source_task_id);
    if (!row) {
      row = { taskId: d.source_task_id, title: titles.get(d.source_task_id) ?? "Untitled task", waitingOn: [], text: "" };
      waiting.set(d.source_task_id, row);
    }
    row.waitingOn.push({ taskId: d.target_task_id, title: titles.get(d.target_task_id) ?? "another task", status: d.target_status });
  }
  const blocked = [...waiting.values()].map((row) => ({ ...row, text: dependencyText(row.waitingOn) }));
  blocked.sort((x, y) => x.title.localeCompare(y.title));

  // ---- handoffs still waiting for pickup (newest per task)
  const taskStatus = new Map<string, string>();
  for (const t of status.tasks ?? []) taskStatus.set(t.task_id, t.status);
  for (const t of status.ready_tasks) taskStatus.set(t.task_id, t.status);
  const running = new Set(status.runs.map((r) => r.task_id));
  const agentById = new Map(status.agents.map((a) => [a.agent_id, a]));
  const seenTask = new Set<string>();
  const handoffs: HandoffRow[] = [];
  for (const run of status.handoffs ?? []) {
    if (seenTask.has(run.task_id)) continue;
    seenTask.add(run.task_id);
    const ts = taskStatus.get(run.task_id);
    if (running.has(run.task_id) || ts === "done" || ts === "cancelled" || ts === "in_progress") continue;
    const agent = agentById.get(run.agent_id);
    const agentName = cap(agent?.name, LIMITS.name) || "An agent";
    const ownerName = agent ? ownerNameOf(agent.owner.user_id, agent.owner.display_name) : "A teammate";
    const isMine = !!agent && me !== null && agent.owner.user_id === me;
    const taskTitle = titles.get(run.task_id) ?? "a task";
    handoffs.push({
      runId: run.run_id,
      taskId: run.task_id,
      taskTitle,
      agentName,
      ownerName,
      isMine,
      status: run.status,
      note: cap(run.progress_note, LIMITS.note, true) || null,
      endedAt: run.ended_at ?? null,
      text: handoffText({ agentName, ownerName, isMine, status: run.status, taskTitle }, !!agent),
      byText: handoffBy({ agentName, ownerName, isMine, status: run.status }, !!agent),
    });
  }

  // ---- ready tasks nobody is on (not blocked, not already listed as a handoff)
  const shown = new Set([...waiting.keys(), ...handoffs.map((h) => h.taskId), ...inWork]);
  const pendingSources = new Set(status.dependencies.filter((d) => d.status === "pending").map((d) => d.source_task_id));
  const ready = status.ready_tasks
    .filter((t) => !shown.has(t.task_id) && !running.has(t.task_id) && !pendingSources.has(t.task_id))
    .map((t) => ({ taskId: t.task_id, title: cap(t.title, LIMITS.title) || "Untitled task", priority: cap(t.priority, 16) }));

  // ---- file marks: claims, plus where presence says an agent is right now
  const marks = new Map<string, FileMark[]>();
  const rowById = new Map(rows.map((r) => [r.agentId, r]));
  const add = (path: string, agentId: string, fallback: { name: string; ownerId: string }, patch: Partial<FileMark>, taskTitle: string | null): void => {
    const list = marks.get(path) ?? [];
    const existing = list.find((m) => m.agentId === agentId);
    if (existing) {
      Object.assign(existing, patch, { claimed: existing.claimed || !!patch.claimed, editing: existing.editing || !!patch.editing });
      if (!existing.taskTitle) existing.taskTitle = taskTitle;
    } else {
      const row = rowById.get(agentId);
      list.push({
        path,
        agentId,
        agentName: row?.name ?? (cap(fallback.name, LIMITS.name) || "Agent"),
        ownerId: row?.ownerId ?? fallback.ownerId,
        ownerName: row?.ownerName ?? ownerNameOf(fallback.ownerId, null),
        isMine: row?.isMine ?? (me !== null && fallback.ownerId === me),
        taskTitle: taskTitle ?? row?.taskTitle ?? null,
        claimed: !!patch.claimed,
        editing: !!patch.editing,
        tool: patch.tool ?? null,
      });
    }
    marks.set(path, list);
  };
  for (const c of status.claims) {
    const path = cleanPath(c.resource_key);
    if (!path) continue;
    const taskTitle = c.task ? cap(c.task.title, LIMITS.title) || titles.get(c.task.task_id) || null : null;
    add(path, c.agent.agent_id, { name: c.agent.name, ownerId: c.agent.owner_user_id }, { claimed: true }, taskTitle);
  }
  for (const row of rows) {
    if (row.currentFile) add(row.currentFile, row.agentId, { name: row.name, ownerId: row.ownerId }, { editing: true, tool: row.currentTool }, row.taskTitle);
  }

  return {
    groups,
    work,
    blocked,
    handoffs,
    ready,
    marks,
    agentCount: rows.length,
    activeCount: rows.filter((r) => isOnRun(r.state)).length,
  };
}

/** Who made a live agent edit in a shared document (docs/plans/multi-device-agents.md, slice 5). */
export interface AgentEditAuthor {
  agentId: string;
  agentName: string;
  ownerName: string;
  isMine: boolean;
  /** "Bob's agent ‘Refactor API’" */
  phrase: string;
  /** The short tag shown at the change: "Refactor API · Bob" or "Refactor API · you". */
  tag: string;
  taskTitle: string | null;
}

/**
 * The author of an edit that arrived tagged with an agent. The tag is the sending member's
 * claim (the gateway checked the agent is theirs and holds a claim on the file); it is trusted
 * here only when the team registry agrees: the agent exists and belongs to that member.
 * Anything else is `null`, and the change shows like any teammate's edit, unattributed.
 */
export function agentEditAuthor(
  status: TeamStatus,
  presence: readonly CloudPresenceMember[],
  origin: { agentId: string; userId: string } | null | undefined,
  me: string | null,
): AgentEditAuthor | null {
  if (!origin) return null;
  const agent = status.agents.find((a) => a.agent_id === origin.agentId);
  if (!agent || agent.owner.user_id !== origin.userId) return null;
  const agentName = cap(agent.name, LIMITS.name) || "Agent";
  const ownerName =
    cap(agent.owner.display_name, LIMITS.name) || cap(presence.find((m) => m.user_id === origin.userId)?.display_name, LIMITS.name) || "A teammate";
  const isMine = me !== null && origin.userId === me;
  const run = (agent.current_run_id ? status.runs.find((r) => r.run_id === agent.current_run_id) : undefined) ?? status.runs.find((r) => r.agent_id === agent.agent_id);
  const taskId = agent.current_task_id ?? run?.task_id ?? null;
  const titles = titleIndex(status);
  return {
    agentId: agent.agent_id,
    agentName,
    ownerName,
    isMine,
    phrase: agentPhrase(agentName, ownerName, isMine),
    // The pointer pill reads like the website's: "Refactor API · Priya" (first name only).
    tag: `${agentName} · ${isMine ? "you" : (ownerName.trim().split(/\s+/)[0] ?? ownerName)}`,
    taskTitle: taskId ? (titles.get(taskId) ?? null) : null,
  };
}

/** "Bob's agent ‘Refactor API’ changed line 12" / "… lines 12–14" / "… this file". */
/** One of this device's own agents (its own `file.changed` event, so no registry check needed). */
export function localAgentEditAuthor(agentId: string, agentName: string): AgentEditAuthor {
  const name = cap(agentName, LIMITS.name) || "Agent";
  return { agentId, agentName: name, ownerName: "you", isMine: true, phrase: agentPhrase(name, "you", true), tag: `${name} · you`, taskTitle: null };
}

export function agentEditText(author: Pick<AgentEditAuthor, "phrase">, lines: { first: number; last: number } | null): string {
  if (!lines) return `${author.phrase} changed this file`;
  return lines.first === lines.last ? `${author.phrase} changed line ${lines.first}` : `${author.phrase} changed lines ${lines.first}–${lines.last}`;
}

/** "waiting on “Design the API” (in progress)" */
export function dependencyText(waitingOn: BlockedTaskRow["waitingOn"]): string {
  const parts = waitingOn.map((w) => `“${w.title}” (${taskStatusLabel(w.status)})`);
  return `waiting on ${parts.join(", ")}`;
}

const HANDOFF_BY: Record<string, string> = {
  handed_off: "handed it off",
  abandoned: "went offline",
  failed: "could not finish it",
  cancelled: "was stopped",
};

/** "Bob's agent ‘Refactor API’ went offline" */
export function handoffBy(h: { agentName: string; ownerName: string; isMine: boolean; status: string }, knownAgent = true): string {
  const who = knownAgent ? agentPhrase(h.agentName, h.ownerName, h.isMine) : "An agent";
  return `${who} ${HANDOFF_BY[h.status] ?? "left it"}`;
}

export function handoffText(h: { agentName: string; ownerName: string; isMine: boolean; status: string; taskTitle: string }, knownAgent = true): string {
  const who = knownAgent ? agentPhrase(h.agentName, h.ownerName, h.isMine) : "An agent";
  const verb = HANDOFF_VERB[h.status] ?? "left";
  return `${who} ${verb} “${h.taskTitle}”`;
}

/** "is editing this file" (holds a claim) or "is on this file (read_file)" (presence only). */
export function markVerb(mark: FileMark): string {
  if (mark.claimed) return "is editing this file";
  return mark.tool ? `is on this file (${mark.tool})` : "is on this file";
}

/** One line for a file badge tooltip: "Bob's agent ‘Refactor API’ is editing this file · Refactor the order API". */
export function describeMark(mark: FileMark): string {
  const who = agentPhrase(mark.agentName, mark.ownerName, mark.isMine);
  return `${who} ${markVerb(mark)}${mark.taskTitle ? ` · ${mark.taskTitle}` : ""}`;
}

/** The mark that should warn the person at the editor: another person's agent on the file. */
export function othersMarkOn(marks: Map<string, FileMark[]>, path: string | null): FileMark | null {
  if (!path) return null;
  const list = marks.get(path.replace(/\\/g, "/")) ?? [];
  return list.find((m) => !m.isMine && m.claimed) ?? list.find((m) => !m.isMine) ?? null;
}

/** Folders that contain a marked file (VS Code propagates decorations to collapsed parents). */
export function markedFolders(marks: Map<string, FileMark[]>): Set<string> {
  const out = new Set<string>();
  for (const path of marks.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return out;
}

/** "2 agents · 1 working" */
export function groupSummary(group: TeamPersonGroup): string {
  const n = group.agents.length;
  const base = `${n} agent${n === 1 ? "" : "s"}`;
  return group.active > 0 ? `${base} · ${group.active} active` : base;
}

/** Description next to an agent's name: state, then the file it is on. */
export function agentDescription(row: TeamAgentRow): string {
  const label = AGENT_STATE_LABEL[row.state];
  if (row.currentFile) return `${label} · ${basename(row.currentFile)}`;
  return label;
}

export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(0, i) : "";
}
