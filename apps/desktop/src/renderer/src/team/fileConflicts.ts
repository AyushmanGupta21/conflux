import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { TeamChangeset, TeamChangesetFile } from "@conflux/ipc";
import { useTeamStore } from "./teamStore";
import { cap, cleanPath, LIMITS } from "./teamModel";
import { firstName } from "./planModel";

/**
 * Conflicts kept aside in this checkout (docs/plans/website-parity.md, chapter 05): files of a
 * teammate's changeset that were not written here because they overlap your edits (or your
 * unsaved buffer, or another agent's claim), with their version still kept (`has_incoming`).
 * Read from `team:getChangeset` for the changesets whose local apply counts conflicts; cached
 * per changeset and apply time. Teammate content: compared and shown as text only.
 */
export interface FileConflict {
  changeset: TeamChangeset;
  changesetId: string;
  path: string;
  /** Their base and their version (null: they deleted the file). */
  base: string;
  theirs: string | null;
  reason: string | null;
  execSensitive: boolean;
  fromName: string;
  fromUserId: string | null;
}

interface Entry {
  key: string;
  files: TeamChangesetFile[] | null;
  error: string | null;
}

interface FileConflictsState {
  entries: Record<string, Entry>;
  load: (changesetId: string, key: string) => void;
}

const inFlight = new Set<string>();

export const useFileConflictsStore = create<FileConflictsState>((set, get) => ({
  entries: {},
  load: (changesetId, key) => {
    if (get().entries[changesetId]?.key === key || inFlight.has(key)) return;
    inFlight.add(key);
    void useTeamStore
      .getState()
      .getChangeset(changesetId)
      .then((r) => {
        set((s) => ({ entries: { ...s.entries, [changesetId]: { key, files: r.ok ? r.data.files : null, error: r.ok ? null : r.error } } }));
      })
      .finally(() => inFlight.delete(key));
  },
}));

/** Changesets of others whose apply here left conflicts (the key changes with every apply). */
export function conflictedChangesets(changesets: readonly TeamChangeset[]): Array<{ changeset: TeamChangeset; key: string }> {
  return changesets
    .filter((c) => !c.expired && !!c.local && c.local.conflicts > 0)
    .map((c) => ({ changeset: c, key: `${c.changeset_id}@${c.local!.applied_at}` }));
}

/** The conflicts kept aside for `path` (project-relative), newest changeset first. */
export function useFileConflicts(path: string | null): FileConflict[] {
  const status = useTeamStore((s) => s.status);
  const entries = useFileConflictsStore((s) => s.entries);
  const wanted = useMemo(() => (status ? conflictedChangesets(status.changesets ?? []) : []), [status]);
  useEffect(() => {
    for (const w of wanted) useFileConflictsStore.getState().load(w.changeset.changeset_id, w.key);
  }, [wanted]);
  return useMemo(() => {
    const p = path ? cleanPath(path) : null;
    if (!p) return [];
    const out: FileConflict[] = [];
    for (const { changeset, key } of wanted) {
      const entry = entries[changeset.changeset_id];
      if (!entry || entry.key !== key || !entry.files) continue;
      for (const f of entry.files) {
        if (f.outcome !== "conflict" || !f.has_incoming || cleanPath(f.path) !== p) continue;
        const owner = cap(changeset.agent?.owner_name, LIMITS.name);
        out.push({
          changeset,
          changesetId: changeset.changeset_id,
          path: p,
          base: f.base_text ?? "",
          theirs: f.op === "delete" ? null : (f.after_text ?? ""),
          reason: f.reason,
          execSensitive: f.exec_sensitive,
          fromName: firstName(owner) || "a teammate",
          fromUserId: owner ? (changeset.agent?.owner_user_id ?? null) : null,
        });
      }
    }
    return out;
  }, [wanted, entries, path]);
}
