import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudInvitation, CloudMember } from "@conflux/ipc";

const toasts = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("../components/ui/toaster", () => ({ toast: toasts }));

import { useInvitationsStore } from "./invitationsStore";
import { useSharedStore } from "./sharedStore";
import { splitMembers } from "../people/membersStore";

const invitation = (n: number, name = "Demo"): CloudInvitation => ({
  invitationId: `inv_01ARZ3NDEKTSV4RRFFQ69G5FA${n}`,
  projectId: `proj_01ARZ3NDEKTSV4RRFFQ69G5FA${n}`,
  projectName: name,
  role: "developer",
  invitedByName: "Ayushman",
  createdAt: "2026-12-04T10:00:00.000Z",
  expiresAt: "2026-12-18T10:00:00.000Z",
});

let pending: CloudInvitation[] = [];
let respond: ReturnType<typeof vi.fn>;
let listProjects: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pending = [];
  for (const t of Object.values(toasts)) t.mockClear();
  useInvitationsStore.setState({ invitations: [], loaded: false, error: null, busy: {} });
  respond = vi.fn(async ({ invitationId, accept }: { invitationId: string; accept: boolean }) => {
    const inv = pending.find((i) => i.invitationId === invitationId);
    if (!inv) return { ok: false, error: { message: "This invitation is no longer valid." } };
    pending = pending.filter((i) => i !== inv);
    return { ok: true, data: { projectId: accept ? inv.projectId : null } };
  });
  listProjects = vi.fn(async () => ({ ok: true, data: { signedIn: true, projects: [] } }));
  (globalThis as unknown as { window: unknown }).window = {
    conflux: {
      cloud: { listInvitations: vi.fn(async () => ({ ok: true, data: { invitations: pending } })), respondInvitation: respond, listProjects },
    },
  };
});
afterEach(() => vi.restoreAllMocks());

describe("invitations to shared projects", () => {
  it("each new invitation notifies once, with Accept", async () => {
    pending = [invitation(1)];
    await useInvitationsStore.getState().refresh();
    await useInvitationsStore.getState().refresh();
    expect(useInvitationsStore.getState().invitations).toHaveLength(1);
    expect(toasts.info).toHaveBeenCalledTimes(1);
    expect(toasts.info.mock.calls[0]![0]).toBe("Ayushman invited you to Demo");
    expect(toasts.info.mock.calls[0]![1].action.label).toBe("Accept");
  });

  it("accepting joins: the invitation goes away and the project list is reloaded", async () => {
    pending = [invitation(2, "NeuraX")];
    await useInvitationsStore.getState().refresh();
    expect(await useInvitationsStore.getState().respond(invitation(2).invitationId, true)).toBe(true);
    expect(respond).toHaveBeenCalledWith({ invitationId: invitation(2).invitationId, accept: true });
    expect(useInvitationsStore.getState().invitations).toEqual([]);
    expect(listProjects).toHaveBeenCalled();
    expect(toasts.success.mock.calls[0]![0]).toBe("You joined NeuraX");
    expect(useSharedStore.getState().loading).toBe(false);
  });

  it("declining does not join", async () => {
    pending = [invitation(3)];
    await useInvitationsStore.getState().refresh();
    expect(await useInvitationsStore.getState().respond(invitation(3).invitationId, false)).toBe(true);
    expect(listProjects).not.toHaveBeenCalled();
    expect(useInvitationsStore.getState().invitations).toEqual([]);
  });

  it("an invitation cancelled meanwhile fails clearly and the list is refreshed", async () => {
    pending = [invitation(4)];
    await useInvitationsStore.getState().refresh();
    pending = []; // the inviter cancelled it
    expect(await useInvitationsStore.getState().respond(invitation(4).invitationId, true)).toBe(false);
    expect(toasts.error).toHaveBeenCalled();
    await vi.waitFor(() => expect(useInvitationsStore.getState().invitations).toEqual([]));
  });
});

describe("the members list", () => {
  it("keeps invited people apart: they are not members until they accept", () => {
    const m = (id: string, status: string): CloudMember => ({ user_id: id, email: `${id}@x`, display_name: id, role: "developer", status, joined_at: "2026-12-04T10:00:00.000Z" });
    const { members, invited } = splitMembers([m("a", "active"), m("b", "invited"), m("c", "active")]);
    expect(members.map((x) => x.user_id)).toEqual(["a", "c"]);
    expect(invited.map((x) => x.user_id)).toEqual(["b"]);
  });
});
