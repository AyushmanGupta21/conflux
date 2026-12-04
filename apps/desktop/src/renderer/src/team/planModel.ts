import type { CloudPresenceMember, TeamStatus } from "@conflux/ipc";
import type { ChipTone } from "../components/ui/status-chip";
import { teammateHue, teammateJoinRank } from "../shared/teammateColor";
import { agentState, basename, buildWorkItems, cap, LIMITS, type SubtaskChangeset, type WorkItemRow, type WorkSubtaskRow } from "./teamModel";

/**
 * The PLAN and TEAM sections of the right-hand panel, as on the website's IDE demo
 * (docs/plans/website-parity.md, "PLAN / TEAM panel"). Pure: the server's coordination state
 * (`team:getStatus`), live presence and a few short-lived signals in; rows to draw out.
 *
 * Everything shown comes from real data: task numbers are the tasks' creation (ULID) order
 * (G1), owners and colours come from the team registry and the members' join order (G11), and
 * "picked up next" only appears after two snapshots showed it happen (G10). Every name, title
 * and label is teammate text: capped, cleaned, and only ever rendered as React text.
 */

/** The switcher entry that holds tasks outside any work item. */
export const LONE_TASKS_ID = "plan:tasks";
/** How long "picked up next" stays under a task (the website shows it for about 3 s). */
export const PICKED_UP_NOTE_MS = 3_200;
/** A pick-up is only told when the two snapshots that show it are at most this far apart (G10). */
export const PICKUP_WINDOW_MS = 10_000;
/** A device label is at most this long (G2); longer ones are cut. */
export const DEVICE_LABEL_MAX = 32;

// ------------------------------------------------------------------------------------ numbers

type AnyTask = TeamStatus["tasks"][number];

/** Every task the snapshot knows, best copy first (`tasks`, then `ready_tasks`). */
function allTasks(status: Pick<TeamStatus, "tasks" | "ready_tasks">): Map<string, AnyTask> {
  const tasks = new Map<string, AnyTask>();
  for (const t of status.tasks ?? []) tasks.set(t.task_id, t);
  for (const t of status.ready_tasks ?? []) if (!tasks.has(t.task_id)) tasks.set(t.task_id, t);
  return tasks;
}

/** Ids sort as their ULIDs do: creation order. */
const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The group a task is numbered in: its work item, or the lone tasks. Work items themselves have no number. */
function planGroups(status: Pick<TeamStatus, "tasks" | "ready_tasks">, localWorkItems: readonly string[] = []): { tasks: Map<string, AnyTask>; groups: Map<string, string[]> } {
  const tasks = allTasks(status);
  const parents = new Set<string>(localWorkItems.filter((id) => tasks.has(id)));
  for (const t of tasks.values()) if (t.parent_task_id && tasks.has(t.parent_task_id)) parents.add(t.parent_task_id);
  const groups = new Map<string, string[]>();
  for (const t of tasks.values()) {
    if (parents.has(t.task_id)) continue;
    const key = t.parent_task_id && tasks.has(t.parent_task_id) ? t.parent_task_id : LONE_TASKS_ID;
    groups.set(key, [...(groups.get(key) ?? []), t.task_id]);
  }
  for (const ids of groups.values()) ids.sort(byId);
  return { tasks, groups };
}

/**
 * A stable `#n` per task (G1): subtasks are numbered 1, 2, 3… inside their work item in
 * `task_id` (ULID, so creation) order; tasks outside any work item have their own sequence.
 * The same task keeps its number as others finish; a new task takes the next one.
 */
export function taskNumbers(status: Pick<TeamStatus, "tasks" | "ready_tasks">, localWorkItems: readonly string[] = []): Map<string, number> {
  const out = new Map<string, number>();
  for (const ids of planGroups(status, localWorkItems).groups.values()) ids.forEach((id, i) => out.set(id, i + 1));
  return out;
}

// ------------------------------------------------------------------------------------ signals

/** Short-lived facts from comparing consecutive snapshots (G10). */
export interface PlanSignals {
  /** A task an agent took right after finishing another (task id → when it was seen). */
  pickedUpNext: Readonly<Record<string, { agentId: string; fromTaskId: string; at: number }>>;
  /** An agent that just finished a task and is still on its run (agent id → the task). */
  justDone: Readonly<Record<string, { taskId: string; at: number }>>;
}

export const NO_SIGNALS: PlanSignals = { pickedUpNext: {}, justDone: {} };

/**
 * While an agent waits (keep working), the task it takes once what that task waits on is done
 * (G6, `waiting_task_id`; servers before it omit the field).
 */
export function waitingTaskOf(agent: TeamStatus["agents"][number]): string | null {
  const value: unknown = agent.waiting_task_id;
  return typeof value === "string" && value ? value : null;
}

function currentTaskOf(status: TeamStatus, agentId: string): string | null {
  const a = status.agents.find((x) => x.agent_id === agentId);
  if (!a) return null;
  if (a.current_task_id) return a.current_task_id;
  const run = a.current_run_id ? status.runs.find((r) => r.run_id === a.current_run_id) : undefined;
  return run?.task_id ?? null;
}

/**
 * A finished task ("done, picking next") is told when the snapshots that show it are at most
 * this far apart: an agent's state can stay the same for minutes before it finishes (no
 * snapshot in between but the live poll's), so the snapshot before the finish is often older
 * than `PICKUP_WINDOW_MS`. The finish is a fact the new snapshot shows (the task is done and the
 * agent has no task yet); only the pick-up must be seen within `PICKUP_WINDOW_MS`.
 */
export const DONE_WINDOW_MS = 45_000;

/**
 * The agent's run on its current task started at most `PICKUP_WINDOW_MS` before the newest
 * moment the snapshot knows of (its latest heartbeat or run start), on the server's clock, so
 * this device's clock does not matter. When a finish and the next start land between two
 * snapshots further apart than the window (nothing changed for a while before), this is what
 * tells that the start is new.
 */
function startedJustNow(status: TeamStatus, agent: TeamStatus["agents"][number]): boolean {
  const run = status.runs.find((r) => r.run_id === agent.current_run_id) ?? status.runs.find((r) => r.agent_id === agent.agent_id && r.status === "running");
  return run ? recentOnServer(status, Date.parse(run.started_at)) : false;
}

/** `at` (server time) is at most `PICKUP_WINDOW_MS` before the newest moment the snapshot knows of. */
function recentOnServer(status: TeamStatus, at: number): boolean {
  if (!Number.isFinite(at)) return false;
  const times = [...status.agents.map((a) => Date.parse(a.last_heartbeat_at)), ...status.runs.map((r) => Date.parse(r.started_at))].filter(Number.isFinite);
  return Math.max(at, ...times) - at <= PICKUP_WINDOW_MS;
}

/**
 * What changed between two snapshots of the same project, `gapMs` apart: an agent whose task is
 * now done and that is on another task "picked up next"; one with no task yet is "done, picking
 * next". A pick-up is only told from snapshots at most `PICKUP_WINDOW_MS` apart (directly, or
 * after a "done, picking next" seen at most that long ago), or when its run started within that
 * window on the server's clock (`startedJustNow`), so nothing old is told as new; a
 * finish from snapshots at most `DONE_WINDOW_MS` apart. Entries older than the window are dropped.
 */
export function diffPlanSnapshots(prev: TeamStatus, next: TeamStatus, gapMs: number, now: number, keep: PlanSignals = NO_SIGNALS): PlanSignals {
  const fresh = <T extends { at: number }>(rec: Readonly<Record<string, T>>): Record<string, T> =>
    Object.fromEntries(Object.entries(rec).filter(([, v]) => now - v.at <= PICKUP_WINDOW_MS));
  const pickedUpNext = fresh(keep.pickedUpNext);
  const justDone = fresh(keep.justDone);
  if (gapMs < 0) return { pickedUpNext, justDone };
  const close = gapMs <= PICKUP_WINDOW_MS;
  // A finish across a longer gap (a window whose polls paused, say) still counts when the agent's
  // last sign of life, which the server sets at the finish, is recent on the server's clock.
  const seenDone = (a: TeamStatus["agents"][number]): boolean => gapMs <= DONE_WINDOW_MS || recentOnServer(next, Date.parse(a.last_heartbeat_at));
  const status = new Map([...allTasks(next)].map(([id, t]) => [id, t.status]));
  for (const a of next.agents) {
    const before = currentTaskOf(prev, a.agent_id);
    const after = currentTaskOf(next, a.agent_id);
    if (before && before !== after && status.get(before) === "done") {
      if (!after) {
        if (seenDone(a)) justDone[a.agent_id] = { taskId: before, at: now };
      }
      else if (close || startedJustNow(next, a)) pickedUpNext[after] = { agentId: a.agent_id, fromTaskId: before, at: now };
    } else if (!before && after && justDone[a.agent_id] && close) {
      pickedUpNext[after] = { agentId: a.agent_id, fromTaskId: justDone[a.agent_id]!.taskId, at: now };
    }
    if (after) delete justDone[a.agent_id];
  }
  return { pickedUpNext, justDone };
}

/** When the next note in `signals` expires (to re-render then), or null. */
export function nextSignalExpiry(signals: PlanSignals, now: number): number | null {
  const ends = [
    ...Object.values(signals.pickedUpNext).map((s) => s.at + PICKED_UP_NOTE_MS),
    ...Object.values(signals.justDone).map((s) => s.at + PICKUP_WINDOW_MS),
  ].filter((t) => t > now);
  return ends.length > 0 ? Math.min(...ends) : null;
}

// ------------------------------------------------------------------------------------ plan

/** The agent line under a task card: "Refactor API · Priya", or "Write tests · Maya (you)". */
export interface PlanAgent {
  agentId: string;
  name: string;
  ownerId: string | null;
  ownerName: string;
  isMine: boolean;
  /** The owner's colour (`.remote-hue-N`), or null when the owner is unknown. */
  hue: number | null;
  /** "Refactor API · Priya" */
  tag: string;
}

export interface PlanTaskRow {
  /** `#n` (G1). */
  n: number;
  taskId: string;
  title: string;
  done: boolean;
  tone: ChipTone;
  label: string;
  agent: PlanAgent | null;
  /** Amber note after the agent: "waits on #1", "picked up next". */
  note: { text: string; tone: "warn" } | null;
  /** The subtask as the Team view knows it (row actions: pick up, changes). */
  subtask: WorkSubtaskRow;
  changeset: SubtaskChangeset | null;
  /** A ready task that one of your agents may take (nobody is on it, not kept for another person's agent). */
  canPickUp: boolean;
}

export interface PlanGroup {
  /** The work item's task id, or `LONE_TASKS_ID`. */
  id: string;
  title: string;
  done: number;
  total: number;
}

export interface PlanView {
  /** Work items (and the lone tasks), oldest first. A switcher shows when there are several. */
  groups: PlanGroup[];
  selectedId: string | null;
  /** The selected work item, for its dialogs (add subtask, message); null for the lone tasks. */
  work: WorkItemRow | null;
  rows: PlanTaskRow[];
  done: number;
  total: number;
}

export interface PlanInput {
  status: TeamStatus;
  presence: readonly CloudPresenceMember[];
  me: string | null;
  signals?: PlanSignals;
  /** The work item chosen in the switcher (persisted per project); unknown ids fall back. */
  selectedId?: string | null;
  localWorkItems?: readonly string[];
  now?: number;
}

/** "Priya Nair" → "Priya" (agent tags use first names, as on the website). */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

function planAgent(status: TeamStatus, ref: { agentId: string; name: string; ownerName: string; isMine: boolean; ownerId?: string }): PlanAgent {
  const ownerId = ref.ownerId ?? status.agents.find((a) => a.agent_id === ref.agentId)?.owner.user_id ?? null;
  const owner = firstName(ref.ownerName);
  return {
    agentId: ref.agentId,
    name: ref.name,
    ownerId,
    ownerName: ref.ownerName,
    isMine: ref.isMine,
    hue: ownerId ? teammateHue(ownerId) : null,
    tag: `${ref.name} · ${owner}`,
  };
}

const TASK_LABEL: Record<string, [ChipTone, string]> = {
  backlog: ["idle", "Backlog"],
  blocked: ["waiting", "Blocked"],
  in_review: ["verifying", "Verifying"],
  verifying: ["verifying", "Verifying"],
  in_progress: ["working", "Working"],
  ready: ["ready", "Ready"],
  done: ["done", "Done"],
};

/** The chip of a task: its state, refined by what the agent on it reports (waiting, verifying). */
export function taskChip(subtask: Pick<WorkSubtaskRow, "state" | "status">, agentStatus: string | null): [ChipTone, string] {
  switch (subtask.state) {
    case "done":
      return ["done", "Done"];
    case "waiting":
      return ["waiting", "Waiting"];
    case "ready":
      return ["ready", "Ready"];
    case "working":
      if (agentStatus === "verifying" || subtask.status === "verifying" || subtask.status === "in_review") return ["verifying", "Verifying"];
      if (agentStatus === "waiting" || agentStatus === "paused") return ["waiting", "Waiting"];
      if (agentStatus === "blocked") return ["waiting", "Blocked"];
      return ["working", "Working"];
    default: {
      const known = TASK_LABEL[subtask.status];
      if (known) return known;
      const text = subtask.status.replace(/_/g, " ").trim() || "Unknown";
      return ["idle", text.charAt(0).toUpperCase() + text.slice(1)];
    }
  }
}

/** "waits on #1", "waits on #1, #2", or "waits on “Design the API”" for a task outside the plan. */
export function waitsOnText(waitingOn: WorkSubtaskRow["waitingOn"], numbers: ReadonlyMap<string, number>): string {
  const parts = waitingOn.map((w) => {
    const n = numbers.get(w.taskId);
    return n !== undefined ? `#${n}` : `“${w.title}”`;
  });
  return `waits on ${parts.join(", ")}`;
}

/**
 * The PLAN: the selected work item's tasks as cards, numbered and in number order, with the
 * agent on (or kept for) each, its status chip and an amber note ("waits on #1", "picked up
 * next"). `x/n done` counts the tasks that are not cancelled.
 */
export function buildPlan({ status, presence, me, signals = NO_SIGNALS, selectedId = null, localWorkItems = [], now = Date.now() }: PlanInput): PlanView {
  const { tasks, groups: grouped } = planGroups(status, localWorkItems);
  const numbers = new Map<string, number>();
  for (const ids of grouped.values()) ids.forEach((id, i) => numbers.set(id, i + 1));

  // Lone tasks go through the same rules as subtasks: under a stand-in work item.
  const lone = grouped.get(LONE_TASKS_ID) ?? [];
  const loneSet = new Set(lone);
  const standIn: TeamStatus = {
    ...status,
    tasks: [
      ...[...tasks.values()].map((t) => (loneSet.has(t.task_id) ? { ...t, parent_task_id: LONE_TASKS_ID } : t)),
      ...(lone.length > 0 ? [{ task_id: LONE_TASKS_ID, title: "Tasks", status: "in_progress", priority: "normal", parent_task_id: null }] : []),
    ],
    ready_tasks: [],
  };
  const items = buildWorkItems(standIn, presence, me, localWorkItems);
  const itemById = new Map(items.map((w) => [w.taskId, w]));

  const groupIds = [...items.map((w) => w.taskId)].sort((a, b) => (a === LONE_TASKS_ID ? 1 : b === LONE_TASKS_ID ? -1 : byId(a, b)));
  const groups: PlanGroup[] = groupIds.map((id) => {
    const w = itemById.get(id)!;
    return { id, title: id === LONE_TASKS_ID ? "Other tasks" : w.title, done: w.done, total: w.total };
  });

  const unfinished = (g: PlanGroup): boolean => g.total === 0 || g.done < g.total;
  const chosen =
    groups.find((g) => g.id === selectedId) ??
    [...groups].reverse().find((g) => g.id !== LONE_TASKS_ID && unfinished(g)) ??
    [...groups].reverse().find((g) => g.id !== LONE_TASKS_ID) ??
    groups[0] ??
    null;
  const work = chosen ? itemById.get(chosen.id)! : null;

  const agentStatus = new Map(status.agents.map((a) => [a.agent_id, a.status]));
  const changesetAgent = (taskId: string): PlanAgent | null => {
    const c = (status.changesets ?? []).find((x) => x.task_id === taskId && x.agent);
    if (!c?.agent) return null;
    const isMine = me !== null && c.agent.owner_user_id === me;
    return planAgent(status, {
      agentId: c.agent.agent_id,
      name: cap(c.agent.name, LIMITS.name) || "Agent",
      ownerName: cap(c.agent.owner_name, LIMITS.name) || "A teammate",
      isMine,
      ownerId: c.agent.owner_user_id,
    });
  };

  // An agent waiting to take a task (G6) is shown on it, like one the task is kept for.
  const waitingAgent = (taskId: string): PlanAgent | null => {
    const a = status.agents.find((x) => waitingTaskOf(x) === taskId && agentState(x) !== "offline");
    if (!a) return null;
    const ownerName = cap(a.owner.display_name, LIMITS.name) || cap(presence.find((m) => m.user_id === a.owner.user_id)?.display_name, LIMITS.name) || "A teammate";
    return planAgent(status, { agentId: a.agent_id, name: cap(a.name, LIMITS.name) || "Agent", ownerName, isMine: me !== null && a.owner.user_id === me, ownerId: a.owner.user_id });
  };

  // An online agent is on the task, or waiting to take it once what it waits on is done (G6).
  const agentWaitsFor = (taskId: string): boolean =>
    status.agents.some((a) => agentState(a) !== "offline" && (waitingTaskOf(a) === taskId || currentTaskOf(status, a.agent_id) === taskId));

  const rows: PlanTaskRow[] = (work?.subtasks ?? [])
    .filter((st) => st.state !== "cancelled")
    .map((st) => {
      const ref = st.agent ?? st.reservedFor;
      const agent = ref
        ? planAgent(status, ref)
        : st.state === "done"
          ? changesetAgent(st.taskId)
          : st.state === "waiting" || st.state === "ready"
            ? waitingAgent(st.taskId)
            : null;
      // A task that waits on others reads "Ready" until an agent is on it or waiting to take it
      // (website chapter 01); then "Waiting" with "· waits on #n" (chapter 03).
      const awaited = st.state === "waiting" && (st.agent !== null || agentWaitsFor(st.taskId));
      const [tone, label] = st.state === "waiting" && !awaited ? (["ready", "Ready"] as [ChipTone, string]) : taskChip(st, st.agent ? (agentStatus.get(st.agent.agentId) ?? null) : null);
      const picked = signals.pickedUpNext[st.taskId];
      let note: PlanTaskRow["note"] = null;
      if (awaited && st.waitingOn.length > 0) note = { text: waitsOnText(st.waitingOn, numbers), tone: "warn" };
      else if (picked && now - picked.at < PICKED_UP_NOTE_MS && st.state !== "done") note = { text: "picked up next", tone: "warn" };
      return {
        n: numbers.get(st.taskId) ?? 0,
        taskId: st.taskId,
        title: st.title,
        done: st.state === "done",
        tone,
        label,
        agent,
        note,
        subtask: st,
        changeset: st.changeset,
        canPickUp: st.state === "ready" && (!st.reservedFor || st.reservedFor.isMine),
      };
    })
    .sort((a, b) => a.n - b.n);

  return {
    groups,
    selectedId: chosen?.id ?? null,
    work: work && work.taskId !== LONE_TASKS_ID ? work : null,
    rows,
    done: rows.filter((r) => r.done).length,
    total: rows.length,
  };
}

// ------------------------------------------------------------------------------------ team

export interface TeamAgentLine {
  agentId: string;
  name: string;
  /** "#1 Refactor orders API", "Waiting on #1 · wakes when done", "#1 done · picking next", "Ready for work". */
  doing: string;
  tone: ChipTone;
  label: string;
  isMine: boolean;
  /** Your agent on this device: its local id (clicking opens its run). */
  localAgentId: string | null;
  taskId: string | null;
}

export interface TeamPersonRow {
  userId: string;
  name: string;
  isMe: boolean;
  /** `.remote-hue-N` (G11). */
  hue: number;
  /** Right-hand text: the device label, else "Viewing orders.ts", else "Here" / "Away"; "This machine" for you. */
  meta: string;
  /** Has a live connection to the project (you always count). */
  online: boolean;
  agents: TeamAgentLine[];
}

export interface TeamPanelView {
  onlineCount: number;
  people: TeamPersonRow[];
}

export interface TeamPanelInput {
  status: TeamStatus;
  presence: readonly CloudPresenceMember[];
  me: string | null;
  /** Your display name (the account's). */
  meName?: string | null;
  signals?: PlanSignals;
  localWorkItems?: readonly string[];
  now?: number;
}

/**
 * The optional, person-typed device label in presence (G2: "Desktop · Bengaluru"), as plain
 * text of at most 32 characters. Never derived from the machine (no hostname, no IP lookup).
 */
export function deviceLabelOf(member: CloudPresenceMember): string | null {
  // Teammate text from a presence frame: re-checked at runtime, never trusted to be a string.
  const raw: unknown = member.device_label;
  return typeof raw === "string" ? cap(raw, DEVICE_LABEL_MAX) || null : null;
}

const PRESENCE_RANK: Record<CloudPresenceMember["status"], number> = { active: 0, idle: 1, away: 2 };

/** One presence entry per person: the most present connection, the newest one's file. */
function collapsePresence(presence: readonly CloudPresenceMember[]): Map<string, CloudPresenceMember> {
  const out = new Map<string, CloudPresenceMember>();
  for (const m of [...presence].sort((a, b) => a.last_seen.localeCompare(b.last_seen))) {
    const prev = out.get(m.user_id);
    if (!prev) out.set(m.user_id, m);
    else {
      const best = PRESENCE_RANK[m.status] <= PRESENCE_RANK[prev.status] ? m : prev;
      out.set(m.user_id, { ...best, active_file: m.active_file ?? prev.active_file, device_label: deviceLabelOf(m) ?? deviceLabelOf(prev) });
    }
  }
  return out;
}

export function personMeta(member: CloudPresenceMember | undefined, isMe: boolean): string {
  if (isMe) return "This machine";
  if (!member) return "Away";
  const label = deviceLabelOf(member);
  if (label) return label;
  const file = member.active_file ? cap(basename(member.active_file), LIMITS.path) : "";
  if (file) return `Viewing ${file}`;
  return member.status === "active" ? "Here" : "Away";
}

const LINE_ORDER: Record<ChipTone, number> = { working: 0, verifying: 1, waiting: 2, done: 3, failed: 4, ready: 5, idle: 6, offline: 7 };

/**
 * The TEAM: one row per person here (live presence, you, and owners of agents that are online),
 * in join order with you last, each with their online agents and what each is doing.
 */
export function buildTeamPanel({ status, presence, me, meName = null, signals = NO_SIGNALS, localWorkItems = [], now = Date.now() }: TeamPanelInput): TeamPanelView {
  const numbers = taskNumbers(status, localWorkItems);
  const tasks = allTasks(status);
  const here = collapsePresence(presence);
  const pending = new Map<string, string[]>();
  for (const d of status.dependencies) if (d.status === "pending") pending.set(d.source_task_id, [...(pending.get(d.source_task_id) ?? []), d.target_task_id]);
  const ref = (taskId: string): string => (numbers.has(taskId) ? `#${numbers.get(taskId)}` : `“${cap(tasks.get(taskId)?.title, LIMITS.title) || "another task"}”`);
  const named = (taskId: string): string => {
    const title = cap(tasks.get(taskId)?.title, LIMITS.title) || "Untitled task";
    return numbers.has(taskId) ? `#${numbers.get(taskId)} ${title}` : title;
  };

  const people = new Map<string, TeamPersonRow>();
  const person = (userId: string, name: string): TeamPersonRow => {
    let row = people.get(userId);
    if (!row) {
      const isMe = me !== null && userId === me;
      row = {
        userId,
        name: (isMe ? cap(meName, LIMITS.name) : "") || cap(name, LIMITS.name) || (isMe ? "You" : "A teammate"),
        isMe,
        hue: teammateHue(userId),
        meta: personMeta(here.get(userId), isMe),
        online: isMe || here.has(userId),
        agents: [],
      };
      people.set(userId, row);
    }
    return row;
  };
  for (const m of here.values()) person(m.user_id, m.display_name);
  if (me !== null) person(me, meName ?? "");

  for (const a of status.agents) {
    if (agentState(a) === "offline") continue;
    const owner = person(a.owner.user_id, a.owner.display_name ?? here.get(a.owner.user_id)?.display_name ?? "");
    const taskId = currentTaskOf(status, a.agent_id);
    const waitingFor = taskId ? null : waitingTaskOf(a);
    const done = signals.justDone[a.agent_id];
    let tone: ChipTone;
    let label: string;
    let doing: string;
    if (a.status === "verifying") {
      [tone, label, doing] = ["verifying", "Verifying", taskId ? named(taskId) : "Running checks"];
    } else if (waitingFor) {
      // Keep working, waiting for the task it takes next (G6).
      const deps = pending.get(waitingFor) ?? [];
      [tone, label, doing] = ["waiting", "Waiting", deps.length > 0 ? `Waiting on ${deps.map(ref).join(", ")} · wakes when done` : `Next: ${named(waitingFor)}`];
    } else if (a.status === "waiting" || a.status === "paused") {
      const deps = taskId ? (pending.get(taskId) ?? []) : [];
      [tone, label, doing] = ["waiting", "Waiting", deps.length > 0 ? `Waiting on ${deps.map(ref).join(", ")} · wakes when done` : taskId ? named(taskId) : "Waiting"];
    } else if (a.status === "blocked") {
      [tone, label, doing] = ["waiting", "Blocked", taskId ? named(taskId) : "Blocked"];
    } else if (a.status === "working" || a.status === "running") {
      if (!taskId && done && now - done.at <= PICKUP_WINDOW_MS) [tone, label, doing] = ["done", "Done", `${ref(done.taskId)} done · picking next`];
      else [tone, label, doing] = ["working", "Working", taskId ? named(taskId) : "Working"];
    } else {
      [tone, label, doing] = ["idle", "Idle", "Ready for work"];
    }
    const isMine = me !== null && a.owner.user_id === me;
    owner.agents.push({
      agentId: a.agent_id,
      name: cap(a.name, LIMITS.name) || "Agent",
      doing,
      tone,
      label,
      isMine,
      localAgentId: isMine && a.this_device ? (a.local_agent_id ?? null) : null,
      taskId,
    });
  }
  for (const p of people.values()) p.agents.sort((x, y) => LINE_ORDER[x.tone] - LINE_ORDER[y.tone] || x.name.localeCompare(y.name) || x.agentId.localeCompare(y.agentId));

  const rows = [...people.values()].sort(
    (x, y) =>
      Number(x.isMe) - Number(y.isMe) ||
      teammateJoinRank(x.userId) - teammateJoinRank(y.userId) ||
      x.name.localeCompare(y.name) ||
      x.userId.localeCompare(y.userId),
  );
  return { onlineCount: rows.filter((r) => r.online).length, people: rows };
}

/** The status bar's verify item while a task of the plan is being verified: "Verifying #2…". */
export function verifyLabel(status: TeamStatus, localWorkItems: readonly string[] = []): string | null {
  const numbers = taskNumbers(status, localWorkItems);
  const a = status.agents.find((x) => x.status === "verifying" && agentState(x) !== "offline");
  if (!a) return null;
  const taskId = currentTaskOf(status, a.agent_id);
  return taskId && numbers.has(taskId) ? `Verifying #${numbers.get(taskId)}…` : "Verifying…";
}
