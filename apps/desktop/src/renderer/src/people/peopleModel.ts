import type { CloudMember, CloudPresenceMember } from "@conflux/ipc";
import { AGENT_STATE_LABEL, type AgentState, type TeamPersonGroup } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";

/**
 * People page model (design plan phase F). Pure: the linked project's members, live presence
 * and the team picture in; one row per member out, with what they are working on right now.
 * Every name, path and task title is teammate data and is only ever rendered as text.
 */

/** Role ranks as the server enforces them (`manage:members` needs admin). */
export const ROLE_RANK: Readonly<Record<string, number>> = { member: 10, developer: 20, reviewer: 30, maintainer: 40, admin: 50, owner: 60 };

/** The roles that may add and remove members of a shared project. */
export const INVITE_MIN_ROLE = "admin";

/** Mirrors the server rule so the UI avoids dead ends; the server still decides. */
export function canManageMembers(role: string | null | undefined): boolean {
  return (ROLE_RANK[role ?? "member"] ?? 0) >= ROLE_RANK[INVITE_MIN_ROLE]!;
}

export function roleLabel(role: string | null | undefined): string {
  const r = (role ?? "member").trim() || "member";
  return r.charAt(0).toUpperCase() + r.slice(1);
}

export type PresenceState = "online" | "away" | "offline";

export const PRESENCE_LABEL: Record<PresenceState, string> = { online: "Online", away: "Away", offline: "Offline" };

export interface PersonAgent {
  agentId: string;
  name: string;
  state: AgentState;
  stateLabel: string;
  task: string | null;
  file: string | null;
}

export interface PersonRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  /** Index of the `.remote-hue-N` class: the same person keeps the same colour everywhere. */
  hue: number;
  isMe: boolean;
  presence: PresenceState;
  /** The file their window is on (presence), project-relative. */
  activeFile: string | null;
  /** Agents on a run (working, waiting or blocked), then idle ones. Offline agents are left out. */
  agents: PersonAgent[];
  /** Agents on a run. */
  active: number;
  /** One line: what they are doing right now. */
  summary: string;
}

export interface PeopleInput {
  members: readonly CloudMember[];
  /** Raw presence of the project (one entry per connection, may include yours). */
  presence: readonly CloudPresenceMember[];
  /** Team picture groups (agents per person), or none while it loads. */
  groups: readonly TeamPersonGroup[];
  /** Signed-in user id. */
  me: string | null;
  /** This window is connected to the project's live channel. */
  meOnline: boolean;
}

const PRESENCE_RANK: Record<CloudPresenceMember["status"], number> = { active: 0, idle: 1, away: 2 };
const STATE_ORDER: Record<AgentState, number> = { working: 0, waiting: 1, blocked: 2, idle: 3, offline: 4 };
const PEOPLE_PRESENCE_ORDER: Record<PresenceState, number> = { online: 0, away: 1, offline: 2 };

interface CollapsedPresence {
  status: PresenceState;
  activeFile: string | null;
}

/** One entry per person: the most present connection's status, the latest connection's file. */
export function collapsePresence(presence: readonly CloudPresenceMember[]): Map<string, CollapsedPresence> {
  const best = new Map<string, CloudPresenceMember>();
  const latest = new Map<string, CloudPresenceMember>();
  for (const p of presence) {
    const b = best.get(p.user_id);
    if (!b || PRESENCE_RANK[p.status] < PRESENCE_RANK[b.status]) best.set(p.user_id, p);
    const l = latest.get(p.user_id);
    if (!l || p.last_seen > l.last_seen) latest.set(p.user_id, p);
  }
  const out = new Map<string, CollapsedPresence>();
  for (const [userId, b] of best) {
    out.set(userId, { status: b.status === "active" ? "online" : "away", activeFile: latest.get(userId)?.active_file ?? null });
  }
  return out;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function summaryOf(presence: PresenceState, activeFile: string | null, agents: readonly PersonAgent[], active: number): string {
  if (active > 0) {
    const first = agents[0]!;
    const what = first.task ? `on “${first.task}”` : AGENT_STATE_LABEL[first.state].toLowerCase();
    return active === 1 ? `1 agent working ${what}` : `${plural(active, "agent", "agents")} working · ${first.name} ${what}`;
  }
  if (presence === "online" && activeFile) return `In ${activeFile}`;
  const idle = agents.length;
  if (presence === "online") return idle > 0 ? `Here now · ${plural(idle, "agent", "agents")} idle` : "Here now · nothing running";
  if (presence === "away") return idle > 0 ? `Away · ${plural(idle, "agent", "agents")} idle` : "Away";
  return idle > 0 ? `Offline · ${plural(idle, "agent", "agents")} idle` : "Offline";
}

/** Rows for the People page: you first, then who is here, then who is busiest, then by name. */
export function buildPeopleRows(input: PeopleInput): PersonRow[] {
  const presence = collapsePresence(input.presence);
  const groups = new Map(input.groups.map((g) => [g.userId, g]));
  const rows = input.members.map((m): PersonRow => {
    const isMe = m.user_id === input.me;
    const p = presence.get(m.user_id);
    const status: PresenceState = isMe ? (input.meOnline ? "online" : "offline") : (p?.status ?? "offline");
    const activeFile = isMe ? null : (p?.activeFile ?? null);
    const agents = (groups.get(m.user_id)?.agents ?? [])
      .filter((a) => a.state !== "offline")
      .map(
        (a): PersonAgent => ({
          agentId: a.agentId,
          name: a.name,
          state: a.state,
          stateLabel: AGENT_STATE_LABEL[a.state],
          task: a.taskTitle,
          file: a.currentFile,
        }),
      )
      .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
    const active = agents.filter((a) => a.state === "working" || a.state === "waiting" || a.state === "blocked").length;
    const name = m.display_name.trim() || m.email;
    return {
      userId: m.user_id,
      name,
      email: m.email,
      role: m.role,
      hue: teammateHue(m.user_id),
      isMe,
      presence: status,
      activeFile,
      agents,
      active,
      summary: summaryOf(status, activeFile, agents, active),
    };
  });
  return rows.sort(
    (a, b) =>
      Number(b.isMe) - Number(a.isMe) ||
      PEOPLE_PRESENCE_ORDER[a.presence] - PEOPLE_PRESENCE_ORDER[b.presence] ||
      b.active - a.active ||
      a.name.localeCompare(b.name),
  );
}

export type PeoplePageState =
  /** Auth not known yet. */
  | "checking"
  | "no-folder"
  | "signed-out"
  | "expired"
  /** Signed in, the folder is not linked to a shared project (or the project list is loading). */
  | "not-linked"
  | "loading"
  | "error"
  /** No members could be loaded and the server cannot be reached. */
  | "offline"
  /** Only you in the project. */
  | "empty"
  | "ready";

export interface PeopleStateInput {
  hasFolder: boolean;
  /** `null` = not known yet. */
  auth: "signed_out" | "signing_in" | "signed_in" | "expired" | "error" | null;
  /** The shared project list is loading for the first time. */
  projectsLoading: boolean;
  linkedProjectId: string | null;
  members: readonly CloudMember[] | null;
  membersError: string | null;
  /** The server cannot be reached (auth offline, project sync offline or no live channel). */
  offline: boolean;
}

/** Which state the People page shows: the first thing missing, in the order a person fixes them. */
export function peoplePageState(input: PeopleStateInput): PeoplePageState {
  if (!input.hasFolder) return "no-folder";
  if (input.auth === null) return "checking";
  if (input.auth === "expired") return "expired";
  if (input.auth !== "signed_in") return "signed-out";
  if (!input.linkedProjectId) return input.projectsLoading ? "loading" : "not-linked";
  if (input.members === null) {
    if (input.membersError) return input.offline ? "offline" : "error";
    return "loading";
  }
  return input.members.length <= 1 ? "empty" : "ready";
}
