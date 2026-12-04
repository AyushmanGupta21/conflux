import { useEffect } from "react";
import { useEditorStore } from "./editorStore";

/**
 * Tells the core which open files have unsaved edits (`workspace:setUnsavedPaths`), so no apply
 * of a teammate's changes (by you, by your agent at its start, or automatic) ever writes under a
 * buffer: such a file counts as a local edit and their version is kept aside as a conflict.
 * A newly unsaved file is reported at once, a saved or closed one shortly after (one report
 * replaces the last), for the open workspace only. Reporting more than needed only makes an apply more careful.
 */
export const UNSAVED_REPORT_DEBOUNCE_MS = 120;

/** The dirty tabs as project-relative paths with forward slashes, sorted (a stable key). */
export function unsavedPaths(tabs: ReadonlyArray<{ relativePath: string; isDirty: boolean }>): string[] {
  return [...new Set(tabs.filter((t) => t.isDirty).map((t) => t.relativePath.replace(/\\/g, "/")))].sort();
}

/** sha256 (hex) of each dirty tab's text with LF line endings (null when hashing is unavailable). */
export async function bufferHashes(tabs: ReadonlyArray<{ relativePath: string; isDirty: boolean; content: string }>): Promise<Record<string, string> | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const out: Record<string, string> = {};
  for (const t of tabs) {
    if (!t.isDirty) continue;
    const bytes = new TextEncoder().encode(t.content.replace(/\r\n/g, "\n"));
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    out[t.relativePath.replace(/\\/g, "/")] = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return out;
}

/** How long an apply waits at most for open buffers to stop changing (live edits still arriving). */
export const APPLY_SETTLE_MAX_MS = 1_500;
/** Buffers count as settled after this long without a change. */
export const APPLY_SETTLE_QUIET_MS = 300;

let flushHook: (() => Promise<void>) | null = null;

/**
 * Call right before applying a teammate's changes. A teammate's live edit may still be arriving
 * in an open buffer (or its text hash not reported yet): the core would then see unsaved text
 * that differs from theirs and keep their version aside as a conflict. So: wait until the dirty
 * buffers are quiet (at most APPLY_SETTLE_MAX_MS), then report the buffers and their hashes now
 * and wait for the core to have them. Never blocks longer than the cap; resolves on any failure.
 */
export async function settleBuffersBeforeApply(now: () => number = Date.now): Promise<void> {
  const start = now();
  let last = useEditorStore.getState().tabs;
  let quietSince = start;
  while (unsavedPaths(last).length > 0 && now() - start < APPLY_SETTLE_MAX_MS && now() - quietSince < APPLY_SETTLE_QUIET_MS) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const tabs = useEditorStore.getState().tabs;
    if (tabs !== last) {
      last = tabs;
      quietSince = now();
    }
  }
  await flushHook?.().catch(() => undefined);
}

/** Mount once while a workspace is open. */
export function useUnsavedPathsReporter(): void {
  useEffect(() => startUnsavedPathsReporter(), []);
}

/** Starts reporting; returns the stop function. */
export function startUnsavedPathsReporter(): () => void {
  {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sentPaths: string | null = null;
    let sent: string | null = null;
    let generation = 0;
    const send = (request: { workspaceId: string; paths: string[]; bufferSha256?: Record<string, string> }, key: string): void => {
      sent = key;
      void window.conflux.workspace.setUnsavedPaths(request).then(
        (r) => {
          // Not delivered: try again with the next change.
          if (!r.ok) sent = sentPaths = null;
        },
        () => {
          sent = sentPaths = null;
        },
      );
    };
    const report = (): void => {
      timer = null;
      const { workspaceId, tabs } = useEditorStore.getState();
      if (!workspaceId || !window.conflux?.workspace?.setUnsavedPaths) return;
      const paths = unsavedPaths(tabs);
      const pathsKey = `${workspaceId}\n${paths.join("\n")}`;
      // The set first, at once and without hashes (the careful answer: never write under them).
      if (pathsKey !== sentPaths) {
        sentPaths = pathsKey;
        send({ workspaceId, paths }, pathsKey);
      }
      if (paths.length === 0) return;
      // Then each buffer's text hash, so a buffer that already holds a teammate's exact text
      // (the live edit got there first) does not block writing that same text to disk.
      const mine = ++generation;
      void bufferHashes(tabs).then((hashes) => {
        if (mine !== generation || !hashes || useEditorStore.getState().tabs !== tabs) return;
        const key = `${pathsKey}\n${paths.map((p) => hashes[p] ?? "").join("\n")}`;
        if (key !== sent) send({ workspaceId, paths, bufferSha256: hashes }, key);
      });
    };
    const schedule = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(report, UNSAVED_REPORT_DEBOUNCE_MS);
    };
    // An apply is about to run: report the dirty buffers with their hashes now and wait for it.
    const flush = async (): Promise<void> => {
      if (timer) clearTimeout(timer);
      timer = null;
      generation++;
      const { workspaceId, tabs } = useEditorStore.getState();
      if (!workspaceId || !window.conflux?.workspace?.setUnsavedPaths) return;
      const paths = unsavedPaths(tabs);
      const pathsKey = `${workspaceId}\n${paths.join("\n")}`;
      const hashes = paths.length > 0 ? await bufferHashes(tabs) : null;
      const request = hashes ? { workspaceId, paths, bufferSha256: hashes } : { workspaceId, paths };
      const r = await window.conflux.workspace.setUnsavedPaths(request);
      if (r.ok) {
        sentPaths = pathsKey;
        sent = hashes ? `${pathsKey}\n${paths.map((p) => hashes[p] ?? "").join("\n")}` : pathsKey;
      } else sent = sentPaths = null;
    };
    flushHook = flush;
    schedule();
    const unsubscribe = useEditorStore.subscribe((state, prev) => {
      if (state.tabs === prev.tabs && state.workspaceId === prev.workspaceId) return;
      // A file that just became unsaved is reported at once (the protection must not lag the
      // first keystroke); a file saved or closed can wait for the debounce.
      const grew = state.workspaceId === prev.workspaceId && unsavedPaths(state.tabs).some((p) => !unsavedPaths(prev.tabs).includes(p));
      if (grew) {
        if (timer) clearTimeout(timer);
        report();
      } else schedule();
    });
    return () => {
      unsubscribe();
      if (flushHook === flush) flushHook = null;
      if (timer) clearTimeout(timer);
    };
  }
}
