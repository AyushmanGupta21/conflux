import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamChangeset, TeamStatus } from "@conflux/ipc";

const shown: Array<{ key: string; title: string; actions?: Array<{ label: string }> }> = [];
vi.mock("./teamToasts", () => ({
  showTeamToast: (t: { key: string; title: string; actions?: Array<{ label: string }> }) => {
    if (shown.some((s) => s.key === t.key)) return false;
    shown.push(t);
    return true;
  },
  noteArrivals: vi.fn(),
  noteConflicts: vi.fn(),
  changesetAuthor: (id: string | null) => ({ fromUserId: null, fromName: "a teammate", changesetId: id }),
}));
vi.mock("../components/ui/toaster", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

import { caughtUpText, missedChangesets, missedKey, missedNotice, noticeMissed, peopleOf, useCatchUp } from "./catchUp";
import { useTeamStore } from "./teamStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";

const person = (id: string, name: string) => ({ agent_id: `agt_${id}`, name: "Agent", owner_user_id: `usr_${id}`, owner_name: name });
const cs = (id: string, over: Record<string, unknown> = {}): TeamChangeset =>
  ({ changeset_id: id, task_id: `task_${id}`, kind: "complete", expired: false, file_count: 2, local: null, agent: person("c", "Chandra Rao"), ...over }) as unknown as TeamChangeset;

describe("catch-up on return: what was missed", () => {
  it("only finished, kept, someone else's, never applied here, with files; oldest first", () => {
    const status = {
      changesets: [
        cs("chs_03"),
        cs("chs_01"),
        cs("chs_partial", { kind: "partial" }),
        cs("chs_mine", { agent: person("me", "Me") }),
        cs("chs_applied", { local: { status: "incomplete", applied: 1, merged: 0, already: 0, conflicts: 1, refused: 0, applied_at: 1 } }),
        cs("chs_expired", { expired: true }),
        cs("chs_empty", { file_count: 0 }),
        cs("chs_noagent", { agent: null }),
        cs("chs_02", { agent: person("d", "Dev Patel") }),
      ],
    } as unknown as TeamStatus;
    expect(missedChangesets(status, "usr_me").map((c) => c.changeset_id)).toEqual(["chs_01", "chs_02", "chs_03"]);
    expect(missedChangesets(null, "usr_me")).toEqual([]);
  });

  it("names one person, or several by first name", () => {
    expect(peopleOf([cs("chs_1"), cs("chs_2")])).toBe("Chandra");
    expect(missedNotice([cs("chs_1"), cs("chs_2", { file_count: 3 })]).title).toBe("While you were away, Chandra's agents finished 2 tasks (5 files)");
    const two = [cs("chs_1"), cs("chs_2", { agent: person("d", "Dev Patel"), file_count: 1 })];
    expect(missedNotice(two).title).toBe("While you were away, Chandra and Dev's agents finished 2 tasks (3 files)");
    expect(peopleOf([...two, cs("chs_3", { agent: person("s", "Sam") })])).toBe("Chandra, Dev and Sam");
    expect(missedNotice([cs("chs_1", { file_count: 1 })]).title).toBe("While you were away, Chandra's agents finished 1 task (1 file)");
    expect(caughtUpText(4, two)).toBe("Caught up: 4 files from Chandra and Dev's work while you were away");
  });
});

describe("catch-up on return: apply or offer", () => {
  const applyChanges = vi.fn();
  beforeEach(() => {
    shown.length = 0;
    useCatchUp.setState({ applying: false, offered: new Set() });
    applyChanges.mockReset();
    applyChanges.mockImplementation(async ({ changesetId }: { changesetId: string }) => ({
      ok: true,
      data: { files: [{ path: `src/${changesetId}.ts`, outcome: "applied" }], needsConfirmation: [] },
    }));
    (globalThis as unknown as { window: unknown }).window = { conflux: { team: { applyChanges, getStatus: vi.fn(async () => ({ ok: false, error: { message: "x" } })) } } };
    useTeamStore.setState({ projectId: "prj_1" });
    useWorkspaceStore.setState({ workspace: { workspaceId: "ws1" } } as never);
  });

  it("automatic receive on: applies all oldest first with the auto gate, one summary", async () => {
    const list = [cs("chs_01"), cs("chs_02", { agent: person("d", "Dev") })];
    noticeMissed("prj_1", list, "on");
    await vi.waitFor(() => expect(useCatchUp.getState().applying).toBe(false));
    await vi.waitFor(() => expect(shown.length).toBe(1));
    expect(applyChanges.mock.calls.map((c) => [c[0].changesetId, c[0].auto])).toEqual([
      ["chs_01", true],
      ["chs_02", true],
    ]);
    expect(shown[0]!.title).toBe("Caught up: 2 files from Chandra and Dev's work while you were away");
  });

  it("ask, off or undecided: one offer with Catch up and View, never re-offered in the session", async () => {
    const list = [cs("chs_01"), cs("chs_02")];
    noticeMissed("prj_1", list, "ask");
    noticeMissed("prj_1", list, "off");
    expect(applyChanges).not.toHaveBeenCalled();
    expect(shown.map((s) => s.key)).toEqual([missedKey("prj_1", list)]);
    expect(shown[0]!.actions!.map((a) => a.label)).toEqual(["Catch up", "View"]);
    // Dismissed (toast keys are per toast system): the same set is not offered again.
    shown.length = 0;
    noticeMissed("prj_1", list, null);
    expect(shown).toEqual([]);
  });

  it("stops at the first failure (a later change may build on it) and says how far it got", async () => {
    applyChanges.mockImplementationOnce(async () => ({ ok: true, data: { files: [{ path: "a.ts", outcome: "merged" }], needsConfirmation: [] } }));
    applyChanges.mockImplementationOnce(async () => ({ ok: false, error: { message: "The CONFLUX server could not be reached." } }));
    const r = await useCatchUp.getState().run([cs("chs_01"), cs("chs_02"), cs("chs_03")], false);
    expect(r.ok).toBe(false);
    expect(applyChanges).toHaveBeenCalledTimes(2);
    const { toast } = await import("../components/ui/toaster");
    expect(toast.error).toHaveBeenCalledWith("Could not catch up on all of your team's changes", { description: "1 of 3 applied. The CONFLUX server could not be reached." });
    expect(shown[0]!.title).toBe("Caught up: 1 file from Chandra's work while you were away");
  });
});
