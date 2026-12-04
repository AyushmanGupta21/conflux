import { create } from "zustand";

/**
 * Shared-editing state per open file (TASK-COLLAB-008/009), kept apart from the session
 * machinery in collabSessions.ts so the status bar can read it without loading Yjs.
 */
export interface CollabFileStatus {
  documentId: string;
  live: boolean;
  canEdit: boolean;
}

interface CollabStatusStore {
  byPath: Record<string, CollabFileStatus>;
  set: (path: string, status: CollabFileStatus | null) => void;
}

export const useCollabStatus = create<CollabStatusStore>((set) => ({
  byPath: {},
  set: (path, status) =>
    set((s) => {
      const next = { ...s.byPath };
      if (status) next[path] = status;
      else delete next[path];
      return { byPath: next };
    }),
}));
