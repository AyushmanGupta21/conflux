import { describe, expect, it } from "vitest";
import type { CloudMember, CloudPresenceMember } from "@conflux/ipc";
import type { TeamAgentRow, TeamPersonGroup } from "../team/teamModel";
import { teammateHue } from "../shared/teammateColor";
import { buildPeopleRows, canManageMembers, collapsePresence, peoplePageState, roleLabel, type PeopleStateInput } from "./peopleModel";

const ME = "usr_ME";
const BOB = "usr_BOB";
const CARA = "usr_CARA";
const DAN = "usr_DAN";

function member(userId: string, name: string, role: CloudMember["role"] = "developer"): CloudMember {
  return { user_id: userId, email: `${name.toLowerCase()}@example.test`, display_name: name, role, status: "active", joined_at: "2026-12-01T00:00:00Z" };
}

function presence(userId: string, status: CloudPresenceMember["status"], lastSeen: string, activeFile: string | null = null): CloudPresenceMember {
  return {
    connection_id: `${userId}-${lastSeen}`,
    user_id: userId,
    display_name: userId,
    project_id: "proj_1",
    status,
    active_file: activeFile,
    cursor: null,
    selection: null,
    last_seen: lastSeen,
  };
}

function agent(ownerId: string, name: string, state: TeamAgentRow["state"], taskTitle: string | null = null): TeamAgentRow {
  return {
    agentId: `${ownerId}-${name}`,
    name,
    role: "general",
    ownerId,
    ownerName: ownerId,
    isMine: ownerId === ME,
    thisDevice: false,
    localAgentId: null,
    state,
    taskId: taskTitle ? `task-${name}` : null,
    taskTitle,
    currentFile: null,
    currentTool: null,
    claimedFiles: [],
    progressNote: null,
  };
}

function group(userId: string, agents: TeamAgentRow[]): TeamPersonGroup {
  return { userId, name: userId, isMe: userId === ME, agents, active: agents.filter((a) => a.state === "working").length };
}

describe("canManageMembers", () => {
  it("mirrors the server rule: admins and owners manage members", () => {
    expect(canManageMembers("owner")).toBe(true);
    expect(canManageMembers("admin")).toBe(true);
    expect(canManageMembers("maintainer")).toBe(false);
    expect(canManageMembers("developer")).toBe(false);
    expect(canManageMembers("member")).toBe(false);
    expect(canManageMembers(null)).toBe(false);
    expect(canManageMembers("someone-made-this-up")).toBe(false);
  });

  it("labels roles in sentence case", () => {
    expect(roleLabel("maintainer")).toBe("Maintainer");
    expect(roleLabel(null)).toBe("Member");
  });
});

describe("collapsePresence", () => {
  it("keeps one entry per person: the most present status and the latest file", () => {
    const map = collapsePresence([
      presence(BOB, "idle", "2026-12-02T10:00:00Z", "a.ts"),
      presence(BOB, "active", "2026-12-02T09:00:00Z", "old.ts"),
      presence(BOB, "away", "2026-12-02T11:00:00Z", "b.ts"),
    ]);
    expect(map.get(BOB)).toEqual({ status: "online", activeFile: "b.ts" });
  });

  it("maps idle and away to away", () => {
    expect(collapsePresence([presence(CARA, "idle", "t")]).get(CARA)?.status).toBe("away");
    expect(collapsePresence([presence(CARA, "away", "t")]).get(CARA)?.status).toBe("away");
  });
});

describe("buildPeopleRows", () => {
  const members = [member(DAN, "Dan", "member"), member(BOB, "Bob"), member(ME, "Me", "owner"), member(CARA, "Cara", "admin")];

  it("one row per member with their hue, role and presence; you first, then who is here and busiest", () => {
    const rows = buildPeopleRows({
      members,
      presence: [presence(BOB, "active", "t", "src/api.ts"), presence(CARA, "active", "t"), presence(ME, "idle", "t")],
      groups: [group(CARA, [agent(CARA, "Writer", "working", "Add orders endpoint")])],
      me: ME,
      meOnline: true,
    });
    expect(rows.map((r) => r.userId)).toEqual([ME, CARA, BOB, DAN]);
    const [me, cara, bob, dan] = rows;
    expect(me).toMatchObject({ isMe: true, presence: "online", role: "owner", hue: teammateHue(ME) });
    expect(cara).toMatchObject({ presence: "online", active: 1, summary: "1 agent working on “Add orders endpoint”" });
    expect(cara!.agents[0]).toMatchObject({ name: "Writer", state: "working", stateLabel: "Working", task: "Add orders endpoint" });
    expect(bob).toMatchObject({ presence: "online", activeFile: "src/api.ts", summary: "In src/api.ts", hue: teammateHue(BOB) });
    expect(dan).toMatchObject({ presence: "offline", summary: "Offline", agents: [] });
  });

  it("you are offline when this window is not on the live channel (your own presence echo is ignored)", () => {
    const rows = buildPeopleRows({ members: [member(ME, "Me")], presence: [presence(ME, "active", "t", "x.ts")], groups: [], me: ME, meOnline: false });
    expect(rows[0]).toMatchObject({ presence: "offline", activeFile: null });
  });

  it("leaves offline agents out, puts working ones first and counts the rest as idle", () => {
    const rows = buildPeopleRows({
      members: [member(BOB, "Bob")],
      presence: [presence(BOB, "idle", "t")],
      groups: [group(BOB, [agent(BOB, "Zed", "idle"), agent(BOB, "Gone", "offline"), agent(BOB, "Alpha", "idle")])],
      me: ME,
      meOnline: true,
    });
    expect(rows[0]!.agents.map((a) => a.name)).toEqual(["Alpha", "Zed"]);
    expect(rows[0]).toMatchObject({ active: 0, presence: "away", summary: "Away · 2 agents idle" });
  });

  it("several working agents: the count and the first one's task", () => {
    const rows = buildPeopleRows({
      members: [member(BOB, "Bob")],
      presence: [],
      groups: [group(BOB, [agent(BOB, "B", "waiting"), agent(BOB, "A", "working", "Fix login")])],
      me: ME,
      meOnline: true,
    });
    expect(rows[0]!.summary).toBe("2 agents working · A on “Fix login”");
    expect(rows[0]!.presence).toBe("offline");
  });

  it("falls back to the email when a member has no display name", () => {
    const rows = buildPeopleRows({ members: [{ ...member(BOB, "Bob"), display_name: "  " }], presence: [], groups: [], me: ME, meOnline: true });
    expect(rows[0]!.name).toBe("bob@example.test");
  });
});

describe("peoplePageState", () => {
  const base: PeopleStateInput = {
    hasFolder: true,
    auth: "signed_in",
    projectsLoading: false,
    linkedProjectId: "proj_1",
    members: [member(ME, "Me"), member(BOB, "Bob")],
    membersError: null,
    offline: false,
  };

  it("walks the states in the order a person fixes them", () => {
    expect(peoplePageState({ ...base, hasFolder: false, auth: "signed_out" })).toBe("no-folder");
    expect(peoplePageState({ ...base, auth: null })).toBe("checking");
    expect(peoplePageState({ ...base, auth: "signed_out", linkedProjectId: null })).toBe("signed-out");
    expect(peoplePageState({ ...base, auth: "signing_in" })).toBe("signed-out");
    expect(peoplePageState({ ...base, auth: "error" })).toBe("signed-out");
    expect(peoplePageState({ ...base, auth: "expired" })).toBe("expired");
    expect(peoplePageState({ ...base, linkedProjectId: null })).toBe("not-linked");
    expect(peoplePageState({ ...base, linkedProjectId: null, projectsLoading: true })).toBe("loading");
  });

  it("members: loading, error, offline, empty and ready", () => {
    expect(peoplePageState({ ...base, members: null })).toBe("loading");
    expect(peoplePageState({ ...base, members: null, membersError: "boom" })).toBe("error");
    expect(peoplePageState({ ...base, members: null, membersError: "unreachable", offline: true })).toBe("offline");
    expect(peoplePageState({ ...base, members: [member(ME, "Me")] })).toBe("empty");
    expect(peoplePageState(base)).toBe("ready");
    // A refresh that failed keeps the last known list on screen.
    expect(peoplePageState({ ...base, membersError: "unreachable", offline: true })).toBe("ready");
  });
});
