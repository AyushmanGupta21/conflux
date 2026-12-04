import { create } from "zustand";
import type { CloudPresenceMember } from "@conflux/ipc";

/**
 * Follow a teammate, or a teammate's agent (Figma-style "follow"): the editor opens the file
 * they are in and keeps their cursor in view until you stop (Esc, the Stop button, clicking or
 * typing in the editor, or they leave). Or watch one of this device's own agents: the editor
 * opens each file it writes and its pointer walks through the change. Local view state only:
 * nothing is sent to anyone.
 */
interface FollowState {
  /** The followed teammate's user id. */
  following: string | null;
  /** Or the followed agent (a teammate's agent, from the team registry). One target at a time. */
  followingAgent: string | null;
  /** Or one of this device's own agents being watched (its local agent id). */
  watchingLocal: string | null;
  follow: (userId: string) => void;
  followAgent: (agentId: string) => void;
  stop: () => void;
  toggle: (userId: string) => void;
  toggleAgent: (agentId: string) => void;
  toggleWatchLocal: (agentId: string) => void;
}

export const useFollowStore = create<FollowState>((set, get) => ({
  following: null,
  followingAgent: null,
  watchingLocal: null,
  follow: (userId) => set({ following: userId, followingAgent: null, watchingLocal: null }),
  followAgent: (agentId) => set({ followingAgent: agentId, following: null, watchingLocal: null }),
  stop: () => set({ following: null, followingAgent: null, watchingLocal: null }),
  toggle: (userId) => set({ following: get().following === userId ? null : userId, followingAgent: null, watchingLocal: null }),
  toggleAgent: (agentId) => set({ followingAgent: get().followingAgent === agentId ? null : agentId, following: null, watchingLocal: null }),
  toggleWatchLocal: (agentId) => set({ watchingLocal: get().watchingLocal === agentId ? null : agentId, following: null, followingAgent: null }),
}));

/** What following `target` asks the editor to do now. */
export type FollowStep =
  | { kind: "none" }
  | { kind: "left" }
  | { kind: "open"; path: string }
  | { kind: "reveal"; line: number; column: number };

/**
 * One step of following: open the teammate's file when it is not the active one, else reveal
 * their cursor. `left` when they are gone from the project. Paths compare with `/` separators.
 */
export function followStep(target: CloudPresenceMember | undefined, activePath: string | null): FollowStep {
  if (!target) return { kind: "left" };
  if (!target.active_file) return { kind: "none" };
  const active = activePath ? activePath.split("\\").join("/") : null;
  if (active !== target.active_file) return { kind: "open", path: target.active_file };
  if (!target.cursor) return { kind: "none" };
  return { kind: "reveal", line: Math.max(1, target.cursor.line), column: Math.max(1, target.cursor.column) };
}

/** Where a followed agent is: the file presence says it is on, else a file it holds a claim on. */
export function agentFollowPath(marks: ReadonlyMap<string, readonly { agentId: string; editing: boolean; claimed: boolean }[]>, agentId: string): string | null {
  let claimed: string | null = null;
  for (const [path, list] of marks) {
    for (const m of list) {
      if (m.agentId !== agentId) continue;
      if (m.editing) return path;
      if (m.claimed && claimed === null) claimed = path;
    }
  }
  return claimed;
}
