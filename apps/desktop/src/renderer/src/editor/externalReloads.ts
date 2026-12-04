import { create } from "zustand";
import { lineEdits, MAX_DIFF_LINES, splitLines } from "../team/conflictModel";

/**
 * Tabs with no unsaved edits that were reloaded because their file changed on disk (an applied
 * teammate's changeset, a git checkout, another program). Like VS Code, such a tab just shows
 * the new text. The lines that changed are kept for a moment so the editor can light them up
 * with the website's changed-line glow when the change is a teammate's that just arrived
 * (EditorPane pairs this with `teamSignals.arrivals`). Nothing here is sent anywhere.
 */

/** A changed range of lines in the new text (1-based, inclusive). */
export interface ChangedLines {
  start: number;
  end: number;
}

export interface ReloadMark {
  /** Increases with every reload, so the editor can tell a new one from the last. */
  id: number;
  lines: ChangedLines[];
  at: number;
}

/** At most this many ranges are kept per reload. */
const MAX_RANGES = 200;

/**
 * The lines of `after` that are new or changed compared with `before` (a line diff; line endings
 * do not count). Pure deletions light nothing. Files too large to compare cheaply give none.
 */
export function changedLines(before: string, after: string): ChangedLines[] {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return [];
  return lineEdits(a, b)
    .filter((e) => e.lines.length > 0)
    .slice(0, MAX_RANGES)
    .map((e) => ({ start: e.start + 1, end: e.start + e.lines.length }));
}

interface ExternalReloadsState {
  byPath: Record<string, ReloadMark>;
  record: (path: string, lines: ChangedLines[], now?: number) => void;
  /** Forgets the mark of `path` if it is still the reload with `id`. */
  clear: (path: string, id: number) => void;
}

let nextId = 1;

export const useExternalReloads = create<ExternalReloadsState>((set) => ({
  byPath: {},
  record: (path, lines, now = Date.now()) => {
    const key = path.replace(/\\/g, "/");
    set((s) => ({ byPath: { ...s.byPath, [key]: { id: nextId++, lines: lines.slice(0, MAX_RANGES), at: now } } }));
  },
  clear: (path, id) =>
    set((s) => {
      if (s.byPath[path]?.id !== id) return {};
      const byPath = { ...s.byPath };
      delete byPath[path];
      return { byPath };
    }),
}));
