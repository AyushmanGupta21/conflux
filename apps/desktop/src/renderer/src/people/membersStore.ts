import { create } from "zustand";
import type { CloudMember } from "@conflux/ipc";

/**
 * Members of shared projects, as last read with `cloud:listMembers` (the People page and the
 * Getting started checklist share it). The last known list is kept when a refresh fails, so
 * the page can show it next to the error while offline.
 */
export interface MembersEntry {
  /** Active members only. */
  members: CloudMember[] | null;
  /** Pending invitations (`status: "invited"`): not members, no access until they accept. */
  invited: CloudMember[];
  loading: boolean;
  error: string | null;
  updatedAt: number | null;
}

interface MembersStore {
  byProject: Record<string, MembersEntry>;
  load: (projectId: string) => Promise<void>;
}

export const EMPTY_MEMBERS: MembersEntry = { members: null, invited: [], loading: false, error: null, updatedAt: null };

const inFlight = new Map<string, Promise<void>>();

export const useMembersStore = create<MembersStore>((set) => ({
  byProject: {},

  load: (projectId) => {
    const running = inFlight.get(projectId);
    if (running) return running;
    const patch = (p: Partial<MembersEntry>): void =>
      set((s) => ({ byProject: { ...s.byProject, [projectId]: { ...(s.byProject[projectId] ?? EMPTY_MEMBERS), ...p } } }));
    patch({ loading: true });
    const done = (async () => {
      try {
        const r = await window.conflux.cloud.listMembers({ projectId });
        if (r.ok) {
          const { members, invited } = splitMembers(r.data.members);
          patch({ members, invited, loading: false, error: null, updatedAt: Date.now() });
        } else patch({ loading: false, error: r.error.message });
      } catch (error) {
        patch({ loading: false, error: error instanceof Error ? error.message : "The CONFLUX server did not answer." });
      } finally {
        inFlight.delete(projectId);
      }
    })();
    inFlight.set(projectId, done);
    return done;
  },
}));

/** The server lists pending invitations after the members, as `status: "invited"`. */
export function splitMembers(all: readonly CloudMember[]): { members: CloudMember[]; invited: CloudMember[] } {
  return { members: all.filter((m) => m.status !== "invited"), invited: all.filter((m) => m.status === "invited") };
}
