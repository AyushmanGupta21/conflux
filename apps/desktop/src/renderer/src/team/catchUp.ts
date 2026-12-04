import { create } from "zustand";
import type { IpcResponse, TeamChangeset, TeamStatus } from "@conflux/ipc";
import { toast } from "../components/ui/toaster";
import { useAccountStore } from "../account/accountStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useTeamStore } from "./teamStore";
import { cap, LIMITS } from "./teamModel";
import { firstName } from "./planModel";
import { changesetAuthor, noteArrivals, noteConflicts, showTeamToast } from "./teamToasts";
import { settleBuffersBeforeApply } from "../editor/unsavedPaths";

/**
 * Catch-up on return (docs/plans/multi-device-agents.md, slice 7). Work teammates' agents
 * finished while this device was away (closed, signed out, offline) is still on the server for
 * 30 days. When the linked project's first snapshot loads (app start, folder open, sign-in, or
 * a reconnect after being offline), the changesets this checkout never applied are:
 *  - automatic receive on: applied at once, oldest first, with every safety rule of a single
 *    receive (the core's auto gate, three-way merge, conflicts kept aside, files that can run
 *    code never applied automatically, unsaved buffers, policy, audit), and one summary toast;
 *  - otherwise: one notice "While you were away, …" with [Catch up] and [View], once per
 *    session for the same set.
 * The Team view's "Catch up" button and the palette's "Team: Catch up on teammates' changes"
 * do the same apply on demand.
 */

type Applied = IpcResponse<"team:applyChanges">;

/** Finished, kept, with files, from someone else's agent, never applied here: oldest first (ids are ULIDs). */
export function missedChangesets(status: Pick<TeamStatus, "changesets"> | null | undefined, me: string | null): TeamChangeset[] {
  return (status?.changesets ?? [])
    .filter((c) => c.kind === "complete" && !c.expired && c.file_count > 0 && c.local === null && !!c.agent && c.agent.owner_user_id !== me)
    .slice()
    .sort((a, b) => (a.changeset_id < b.changeset_id ? -1 : a.changeset_id > b.changeset_id ? 1 : 0));
}

const ownerFirst = (c: TeamChangeset): string => firstName(cap(c.agent?.owner_name, LIMITS.name)) || "a teammate";
const possessive = (name: string): string => (name === "a teammate" ? "a teammate's" : /s$/i.test(name) ? `${name}'` : `${name}'s`);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Priya", "Priya and Dev", "Priya, Dev and Sam" (first names, in the order their work arrived). */
export function peopleOf(list: readonly TeamChangeset[]): string {
  const names: string[] = [];
  for (const c of list) {
    const n = ownerFirst(c);
    if (!names.includes(n)) names.push(n);
  }
  if (names.length <= 1) return names[0] ?? "a teammate";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Joint possessive of [`peopleOf`]: "Priya's", "Priya and Dev's". */
function peoplesOf(list: readonly TeamChangeset[]): string {
  return possessive(peopleOf(list));
}

/** The notice's wording (exported for tests). */
export function missedNotice(list: readonly TeamChangeset[]): { title: string; body: string } {
  const tasks = new Set(list.map((c) => c.task_id || c.changeset_id)).size;
  const files = list.reduce((n, c) => n + c.file_count, 0);
  return {
    title: `While you were away, ${peoplesOf(list)} agents finished ${plural(tasks, "task")} (${plural(files, "file")})`,
    body: "Catching up applies their changes oldest first, merges three ways and never overwrites your edits. Files that can run code wait for your review.",
  };
}

/** The summary after a catch-up (exported for tests). */
export function caughtUpText(written: number, list: readonly TeamChangeset[]): string {
  return `Caught up: ${plural(written, "file")} from ${peoplesOf(list)} work while you were away`;
}

/** The key that stops the same set being offered twice in a session. */
export const missedKey = (projectId: string, list: readonly TeamChangeset[]): string => `catchup:${projectId}:${list.map((c) => c.changeset_id).join(",")}`;

interface CatchUpState {
  applying: boolean;
  /** Sets offered (or caught up) this session: never offered again. */
  offered: Set<string>;
  run: (list: readonly TeamChangeset[], auto: boolean) => Promise<{ ok: boolean }>;
}

export const useCatchUp = create<CatchUpState>((set, get) => ({
  applying: false,
  offered: new Set(),
  run: async (list, auto) => {
    if (get().applying || list.length === 0) return { ok: false };
    const projectId = useTeamStore.getState().projectId;
    const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
    if (!projectId || !workspaceId) {
      toast.error("Could not catch up", { description: "This folder is not linked to a shared project." });
      return { ok: false };
    }
    get().offered.add(missedKey(projectId, list));
    set({ applying: true });
    let written = 0;
    const done: TeamChangeset[] = [];
    let failure: string | null = null;
    try {
      for (const c of list) {
        let r: Awaited<ReturnType<typeof window.conflux.team.applyChanges>>;
        try {
          await settleBuffersBeforeApply();
          r = await window.conflux.team.applyChanges({ projectId, workspaceId, changesetId: c.changeset_id, auto });
        } catch (error) {
          r = { ok: false, error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : "The CONFLUX server did not answer." } };
        }
        if (!r.ok) {
          // A later changeset may build on this one: stop here.
          failure = r.error.message;
          break;
        }
        done.push(c);
        written += follow(c, r.data);
      }
    } finally {
      set({ applying: false });
      void useTeamStore.getState().refresh();
    }
    if (done.length > 0) {
      showTeamToast({ key: `caughtup:${done.map((c) => c.changeset_id).join(",")}`, tone: "success", title: caughtUpText(written, done), body: "Open the Team view to see each change.", duration: 8_000 });
    }
    if (failure !== null) {
      toast.error("Could not catch up on all of your team's changes", {
        description: `${done.length} of ${list.length} applied. ${failure}`,
      });
      return { ok: false };
    }
    return { ok: true };
  },
}));

/** The per-changeset follow-ups (file chips, conflicts, review): returns files written. */
function follow(c: TeamChangeset, data: Applied): number {
  const author = changesetAuthor(c.changeset_id);
  const from = { ...author, fromName: ownerFirst(c), fromUserId: c.agent?.owner_user_id ?? null };
  noteArrivals(data.files, from, null);
  if (data.files.some((f) => f.outcome === "conflict")) noteConflicts(c.changeset_id, data.files, from.fromName);
  if (data.needsConfirmation.length > 0) {
    const n = data.needsConfirmation.length;
    showTeamToast({
      key: `confirm:${c.changeset_id}`,
      tone: "info",
      title: `${plural(n, "file")} from ${possessive(from.fromName)} machine can run code`,
      body: "Files that can run code are never applied without your review. Review them and apply if you trust them.",
      actions: [{ label: "Review", testId: "team-toast-review", onClick: () => openTeamView() }],
    });
  }
  return data.files.filter((f) => f.outcome === "applied" || f.outcome === "merged").length;
}

export function openTeamView(): void {
  useWorkbenchStore.getState().showSidebarView("team");
}

/** What this checkout missed in the store's snapshot now. */
export function currentMissed(): TeamChangeset[] {
  const me = useAccountStore.getState().state?.user?.id ?? null;
  return missedChangesets(useTeamStore.getState().status, me);
}

/** The palette's and the Team view's "Catch up". */
export function catchUpNow(): void {
  const list = currentMissed();
  if (list.length === 0) {
    toast("You're up to date", { description: "There are no teammates' changes this checkout has not applied." });
    return;
  }
  void useCatchUp.getState().run(list, false);
}

/**
 * The first snapshot of the project (or the first after being offline): apply or offer what
 * was missed. `mode` is the project's automatic receive setting.
 */
export function noticeMissed(projectId: string, list: readonly TeamChangeset[], mode: IpcResponse<"team:getAutoReceive">["mode"] | null): void {
  if (list.length === 0) return;
  const key = missedKey(projectId, list);
  const state = useCatchUp.getState();
  if (state.offered.has(key) || state.applying) return;
  if (mode === "on") {
    void state.run(list, true);
    return;
  }
  state.offered.add(key);
  const text = missedNotice(list);
  showTeamToast({
    key,
    tone: "agent",
    title: text.title,
    body: text.body,
    actions: [
      { label: "Catch up", testId: "team-catchup-apply", onClick: () => void useCatchUp.getState().run(list, false) },
      { label: "View", testId: "team-toast-view", onClick: () => openTeamView() },
    ],
  });
}
