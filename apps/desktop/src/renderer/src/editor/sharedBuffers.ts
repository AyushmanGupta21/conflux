import { create } from "zustand";
import type { ChangedRange } from "./collabBinding";

/**
 * Light shared-editing state the editor store and models read without loading Yjs.
 *
 * - `sharedBuffers`: open files whose buffer is bound to a shared document (kept by
 *   `collabSessions`). For these, the shared text is the buffer: a change on disk is not
 *   reloaded over it blindly (see `editorStore.handleExternalFileEvent`).
 * - `useAgentEdits`: the latest change an agent made to each open shared file (live agent
 *   edits, docs/plans/multi-device-agents.md slice 5), for the editor to show who made it.
 *   `agentId`/`userId` are only what the sender claimed; the editor attributes the change
 *   only if the team registry agrees (`team/teamModel.agentEditAuthor`).
 */
export const sharedBuffers = new Set<string>();

export const normalizePath = (path: string): string => path.replace(/\\/g, "/");

/** How long the change stays highlighted in the editor. */
export const AGENT_EDIT_VISIBLE_MS = 8_000;

export interface AgentEditMark {
  /** Increases with every change, so the editor can tell a new one from the last. */
  id: number;
  path: string;
  agentId: string;
  userId: string;
  ranges: ChangedRange[];
  at: number;
  /**
   * Set for a change by one of this device's own agents (from its `file.changed` event, not
   * from a teammate): shown as that agent without a team-registry check.
   */
  local?: { name: string };
}

interface AgentEditsStore {
  byPath: Record<string, AgentEditMark>;
  record: (mark: Omit<AgentEditMark, "id">) => void;
  /** Clears the mark of `path` if it is still the change with `id`. */
  clear: (path: string, id: number) => void;
}

let nextId = 1;
const MAX_RANGES = 200;

export const useAgentEdits = create<AgentEditsStore>((set) => ({
  byPath: {},
  record: (mark) =>
    set((s) => ({ byPath: { ...s.byPath, [mark.path]: { ...mark, ranges: mark.ranges.slice(0, MAX_RANGES), id: nextId++ } } })),
  clear: (path, id) =>
    set((s) => {
      if (s.byPath[path]?.id !== id) return {};
      const next = { ...s.byPath };
      delete next[path];
      return { byPath: next };
    }),
}));
