import { useAccountStore } from "../account/accountStore";
import { useFollowStore } from "../shared/followStore";
import type { ChangedRange } from "./collabBinding";
import { useEditorStore } from "./editorStore";
import { normalizePath, sharedBuffers, useAgentEdits } from "./sharedBuffers";

/**
 * This device's own agents at work in the editor. When an agent writes a file, its
 * `file.changed` event says where the change landed (`ranges`, computed in the core). The
 * editor then plays the same walk-through as for a teammate's agent: the agent's pointer
 * glides through the changed places, which light up (see EditorPane).
 *
 * - A file that is open shows it (after taking the new text from disk).
 * - While the agent is watched (`followStore.watchingLocal`), each file it writes is opened
 *   first, so you see everything it does.
 * - A tab with unsaved edits is left alone: the ranges describe the file on disk, not the
 *   buffer, and nothing here overwrites a person's work.
 */
export async function showLocalAgentEdit(change: { agentId: string; agentName: string; path: string; ranges: readonly ChangedRange[] }): Promise<void> {
  if (!change.path) return;
  const path = normalizePath(change.path);
  const watching = useFollowStore.getState().watchingLocal === change.agentId;
  const tab = useEditorStore.getState().tabs.find((t) => normalizePath(t.relativePath) === path);
  if (!tab && !watching) return;
  if (tab?.isDirty) return;

  const me = useAccountStore.getState().state?.user?.id ?? null;
  const record = (): void =>
    useAgentEdits.getState().record({
      path,
      agentId: change.agentId,
      // Your agents wear your colour, as teammates see them.
      userId: me ?? change.agentId,
      ranges: [...change.ranges],
      at: Date.now(),
      local: { name: change.agentName },
    });

  const editor = useEditorStore.getState();
  if (tab) {
    if (watching) await editor.openFile(tab.relativePath, { source: "follow" });
    // A shared tab gets the change through its shared document; any other tab reloads.
    if (!sharedBuffers.has(path)) await editor.reloadFromDisk(tab.relativePath);
    record();
  } else {
    // A file opened for the edit: the edit is known before its text is shown, so the editor
    // starts it hidden and plays it in (it never appears fully written first).
    record();
    await editor.openFile(change.path, { source: "follow" });
  }
}
