import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePath, sharedBuffers, useAgentEdits } from "./sharedBuffers";
import { useEditorStore } from "./editorStore";
import { useFollowStore } from "../shared/followStore";
import { showLocalAgentEdit } from "./localAgentEdits";

/**
 * This device's own agent at work: its `file.changed` event (with where the write landed)
 * becomes the editor's walk-through, for a file that is open, or for any file while the agent
 * is watched. A tab with unsaved edits is never touched.
 */
const RANGES = [{ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 9 }];
const change = (path = "src/index.html") => ({ agentId: "local_1", agentName: "Agent 1", path, ranges: RANGES });
const readFile = vi.fn(async () => ({ ok: true as const, data: { content: "a\nchanged\n", modifiedAt: 2 } }));
const tab = (relativePath: string, isDirty = false) => ({ relativePath, pinned: false, content: "a\nold\n", isDirty, modifiedAt: 1, hasExternalConflict: false, loadState: "ready" as const });

beforeEach(() => {
  readFile.mockClear();
  (globalThis as unknown as { window: unknown }).window = { conflux: { workspace: { readFile } } };
  useEditorStore.setState({ workspaceId: "ws1", activeRelativePath: null, tabs: [] });
  useAgentEdits.setState({ byPath: {} });
  useFollowStore.getState().stop();
});

afterEach(() => {
  sharedBuffers.clear();
});

describe("showLocalAgentEdit", () => {
  it("does nothing for a file that is not open while the agent is not watched", async () => {
    await showLocalAgentEdit(change());
    expect(useAgentEdits.getState().byPath).toEqual({});
    expect(useEditorStore.getState().tabs).toHaveLength(0);
  });

  it("reloads an open file from disk and marks the change as this device's agent", async () => {
    // A tab opened with Windows separators still matches the event's path.
    useEditorStore.setState({ tabs: [tab(["src", "index.html"].join(String.fromCharCode(92)))], activeRelativePath: null });
    await showLocalAgentEdit(change());
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: "a\nchanged\n", isDirty: false });
    const mark = useAgentEdits.getState().byPath[normalizePath("src/index.html")];
    expect(mark).toMatchObject({ agentId: "local_1", ranges: RANGES, local: { name: "Agent 1" } });
  });

  it("opens the file first while the agent is watched", async () => {
    useFollowStore.getState().toggleWatchLocal("local_1");
    await showLocalAgentEdit(change("src/new.html"));
    expect(useEditorStore.getState().activeRelativePath).toBe("src/new.html");
    expect(useAgentEdits.getState().byPath["src/new.html"]?.local).toEqual({ name: "Agent 1" });
    // Watching another agent does not open this one's files.
    useFollowStore.getState().toggleWatchLocal("local_2");
    await showLocalAgentEdit(change("src/other.html"));
    expect(useEditorStore.getState().tabs.some((t) => t.relativePath === "src/other.html")).toBe(false);
  });

  it("a file opened for the edit is marked before its text loads (so it plays in, never shows fully written first)", async () => {
    useFollowStore.getState().toggleWatchLocal("local_1");
    let markedWhenRead = false;
    readFile.mockImplementationOnce(async () => {
      markedWhenRead = useAgentEdits.getState().byPath["src/fresh.ts"] !== undefined;
      return { ok: true as const, data: { content: "a\nchanged\n", modifiedAt: 2 } };
    });
    await showLocalAgentEdit(change("src/fresh.ts"));
    expect(markedWhenRead).toBe(true);
    expect(useEditorStore.getState().activeRelativePath).toBe("src/fresh.ts");
  });

  it("never touches a tab with unsaved edits", async () => {
    useEditorStore.setState({ tabs: [tab("src/index.html", true)] });
    useFollowStore.getState().toggleWatchLocal("local_1");
    await showLocalAgentEdit(change());
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: "a\nold\n", isDirty: true });
    expect(readFile).not.toHaveBeenCalled();
    expect(useAgentEdits.getState().byPath).toEqual({});
  });

  it("leaves a shared tab's text to its shared document", async () => {
    sharedBuffers.add("src/index.html");
    useEditorStore.setState({ tabs: [tab("src/index.html")] });
    await showLocalAgentEdit(change());
    expect(readFile).not.toHaveBeenCalled();
    expect(useAgentEdits.getState().byPath["src/index.html"]).toBeTruthy();
  });
});
