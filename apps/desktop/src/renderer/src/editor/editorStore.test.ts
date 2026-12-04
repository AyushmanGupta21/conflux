import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedBuffers } from "./sharedBuffers";
import { dirtyTabsUnder, expectLocalFileChange, isExpectedLocalChange, useEditorStore } from "./editorStore";
import { changedLines, useExternalReloads } from "./externalReloads";

// Monaco is not loaded in unit tests; the store only syncs an open model through this.
vi.mock("./monacoModels", () => ({ syncModelContentIfLoaded: vi.fn(), disposeAllModels: vi.fn(), disposeModel: vi.fn() }));

/**
 * Shared buffers and changesets between devices (docs/plans/multi-device-agents.md, slices 5
 * and 7): a teammate's agent edits a file Bob has open, so the edit reaches Bob's buffer live
 * through the shared document; later, the same change arrives as a changeset and is written to
 * Bob's disk. The buffer already has the text: the tab must end up clean, with no reload over
 * the buffer, no duplicate edit and no conflict banner.
 */
const PATH = "src/discount.ts";
const AFTER = "export type Discount = { type: 'percentage'; value: number };\n";

let disk: { content: string; modifiedAt: number };
type ReadResult = { ok: true; data: { content: string; modifiedAt: number } } | { ok: false; error: { code: string; message: string } };
const readFile = vi.fn(async (): Promise<ReadResult> => ({ ok: true as const, data: disk }));

beforeEach(() => {
  readFile.mockClear();
  (globalThis as unknown as { window: unknown }).window = { conflux: { workspace: { readFile } } };
  sharedBuffers.add(PATH);
  useEditorStore.setState({
    workspaceId: "ws1",
    activeRelativePath: PATH,
    tabs: [{ relativePath: PATH, pinned: false, content: AFTER, isDirty: true, modifiedAt: 1, hasExternalConflict: false, loadState: "ready" }],
  });
});

afterEach(() => {
  sharedBuffers.clear();
});

const tab = () => useEditorStore.getState().tabs.find((t) => t.relativePath === PATH)!;

describe("a changeset written to disk under an open shared buffer", () => {
  it("settles clean when the buffer already has the text (the live edit got there first)", async () => {
    disk = { content: AFTER, modifiedAt: 2 };
    useEditorStore.getState().handleExternalFileEvent(PATH, "modified");
    await vi.waitFor(() => expect(tab().isDirty).toBe(false));
    expect(tab()).toMatchObject({ content: AFTER, modifiedAt: 2, hasExternalConflict: false, loadState: "ready" });
    // Read once to compare; never reloaded over the buffer.
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("ignores line endings: the checkout keeps CRLF while the shared buffer has the teammate's LF", async () => {
    disk = { content: AFTER.replace(/\n/g, "\r\n"), modifiedAt: 3 };
    useEditorStore.getState().handleExternalFileEvent(PATH, "modified");
    await vi.waitFor(() => expect(tab().isDirty).toBe(false));
    expect(tab()).toMatchObject({ content: AFTER, hasExternalConflict: false });
  });

  it("keeps unsaved local edits that differ: a conflict banner, never a silent reload", async () => {
    vi.useFakeTimers();
    try {
      useEditorStore.setState({ tabs: [{ ...tab(), content: "my unsaved edit\n" }] });
      disk = { content: AFTER, modifiedAt: 4 };
      useEditorStore.getState().handleExternalFileEvent(PATH, "modified");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tab()).toMatchObject({ content: "my unsaved edit\n", isDirty: true, hasExternalConflict: true });
      // "Keep shared version": the bar goes, the buffer (the shared text) stays, nothing is read or written.
      readFile.mockClear();
      useEditorStore.getState().dismissExternalConflict(PATH);
      expect(tab()).toMatchObject({ content: "my unsaved edit\n", isDirty: true, hasExternalConflict: false });
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("use the file on disk for everyone (a drifted shared buffer)", () => {
  const DOC = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const DRIFTED = `export type Discount = { type: 'percentage'; value: number };\n${AFTER}`;

  it("replaces the shared document with the disk text, then the tab settles clean", async () => {
    const { useCollabStatus } = await import("./collabStatus");
    useCollabStatus.getState().set(PATH, { documentId: DOC, live: true, canEdit: true });
    useEditorStore.setState({ tabs: [{ ...tab(), content: DRIFTED, isDirty: true, hasExternalConflict: true }] });
    disk = { content: AFTER, modifiedAt: 5 };
    // The shared update reaches the buffer (as collabSessions does) once the app replaced the text.
    const useDiskVersion = vi.fn(async () => {
      setTimeout(() => useEditorStore.getState().updateContent(PATH, AFTER), 10);
      return { ok: true as const, data: { replaced: true, edits: 1 } };
    });
    (window as unknown as { conflux: Record<string, unknown> }).conflux.collab = { useDiskVersion };

    const result = await useEditorStore.getState().replaceSharedWithDisk(PATH);
    expect(result).toEqual({ ok: true, message: "Everyone now has the file as it is on disk." });
    expect(useDiskVersion).toHaveBeenCalledWith({ documentId: DOC, workspaceId: "ws1" });
    expect(tab()).toMatchObject({ content: AFTER, isDirty: false, modifiedAt: 5, hasExternalConflict: false });
    useCollabStatus.getState().set(PATH, null);
  });

  it("refuses plainly when the file is not shared, is view-only, or the app refuses", async () => {
    const { useCollabStatus } = await import("./collabStatus");
    const useDiskVersion = vi.fn(async () => ({ ok: false as const, error: { code: "VALIDATION_ERROR", message: "The file on disk contains what looks like a secret, so it is not shared." } }));
    (window as unknown as { conflux: Record<string, unknown> }).conflux.collab = { useDiskVersion };
    expect(await useEditorStore.getState().replaceSharedWithDisk(PATH)).toEqual({ ok: false, message: "This file is not shared right now." });
    useCollabStatus.getState().set(PATH, { documentId: DOC, live: true, canEdit: false });
    expect(await useEditorStore.getState().replaceSharedWithDisk(PATH)).toEqual({ ok: false, message: "You can only view this shared file." });
    expect(useDiskVersion).not.toHaveBeenCalled();
    useCollabStatus.getState().set(PATH, { documentId: DOC, live: true, canEdit: true });
    expect(await useEditorStore.getState().replaceSharedWithDisk(PATH)).toEqual({
      ok: false,
      message: "The file on disk contains what looks like a secret, so it is not shared.",
    });
    // Nothing changed in the buffer.
    expect(tab()).toMatchObject({ content: AFTER, isDirty: true });
    useCollabStatus.getState().set(PATH, null);
  });
});

describe("following and opening a file yourself (website parity: the follow bounce)", () => {
  it("a person opening another file, or clicking another tab, stops following; follow-driven opens and the restore do not", async () => {
    const { useFollowStore } = await import("../shared/followStore");
    disk = { content: "x\n", modifiedAt: 5 };
    useFollowStore.getState().followAgent("agt_1");
    await useEditorStore.getState().openFile("src/followed.ts", { source: "follow" });
    expect(useFollowStore.getState().followingAgent).toBe("agt_1");
    await useEditorStore.getState().openFile("src/restored.ts", { source: "restore" });
    expect(useFollowStore.getState().followingAgent).toBe("agt_1");
    // The person picks a file in the Explorer: following stops, so the editor does not bounce back.
    await useEditorStore.getState().openFile("src/mine.ts");
    expect(useFollowStore.getState().followingAgent).toBeNull();
    expect(useEditorStore.getState().activeRelativePath).toBe("src/mine.ts");

    useFollowStore.getState().toggleWatchLocal("local_1");
    useEditorStore.getState().setActiveTab("src/mine.ts");
    expect(useFollowStore.getState().watchingLocal).toBe("local_1");
    useEditorStore.getState().setActiveTab(PATH);
    expect(useFollowStore.getState().watchingLocal).toBeNull();
  });
});

describe("a tab with no unsaved edits whose file changed on disk (an applied changeset, any other program)", () => {
  const PLAIN = "src/orders.ts";
  const BEFORE = ["a", "b", "c", ""].join("\n");
  const plainTab = () => useEditorStore.getState().tabs.find((t) => t.relativePath === PLAIN)!;
  const gone = async (): Promise<ReadResult> => ({ ok: false as const, error: { code: "NOT_FOUND", message: "gone" } });

  beforeEach(() => {
    useExternalReloads.setState({ byPath: {} });
    useEditorStore.setState({
      activeRelativePath: PLAIN,
      tabs: [{ relativePath: PLAIN, pinned: false, content: BEFORE, isDirty: false, modifiedAt: 1, hasExternalConflict: false, loadState: "ready" }],
    });
  });

  afterEach(() => {
    readFile.mockImplementation(async () => ({ ok: true as const, data: disk }));
  });

  it("just shows the new text, with no bar, and remembers the changed lines for the glow", async () => {
    disk = { content: ["a", "B", "c", "d", ""].join("\n"), modifiedAt: 2 };
    useEditorStore.getState().handleExternalFileEvent(PLAIN, "modified");
    await vi.waitFor(() => expect(plainTab().content).toBe(disk.content));
    expect(plainTab()).toMatchObject({ isDirty: false, modifiedAt: 2, hasExternalConflict: false });
    expect(useExternalReloads.getState().byPath[PLAIN]?.lines).toEqual([
      { start: 2, end: 2 },
      { start: 4, end: 4 },
    ]);
  });

  it("an atomic replace (deleted, then created) reloads without a bar; a file that is really gone is flagged", async () => {
    vi.useFakeTimers();
    try {
      // The rename lands a moment after the "deleted" event: the first read fails, a retry succeeds.
      disk = { content: "replaced\n", modifiedAt: 3 };
      readFile.mockImplementationOnce(gone);
      useEditorStore.getState().handleExternalFileEvent(PLAIN, "deleted");
      expect(plainTab().hasExternalConflict).toBe(false);
      useEditorStore.getState().handleExternalFileEvent(PLAIN, "created");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(plainTab()).toMatchObject({ content: "replaced\n", isDirty: false, hasExternalConflict: false });

      readFile.mockImplementation(gone);
      useEditorStore.getState().handleExternalFileEvent(PLAIN, "deleted");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(plainTab()).toMatchObject({ content: "replaced\n", hasExternalConflict: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a dirty tab keeps its edits and gets the bar, exactly as before", () => {
    useEditorStore.setState({ tabs: [{ ...plainTab(), content: "my edit\n", isDirty: true }] });
    disk = { content: "theirs\n", modifiedAt: 4 };
    useEditorStore.getState().handleExternalFileEvent(PLAIN, "modified");
    expect(plainTab()).toMatchObject({ content: "my edit\n", isDirty: true, hasExternalConflict: true });
    expect(readFile).not.toHaveBeenCalled();
    expect(useExternalReloads.getState().byPath[PLAIN]).toBeUndefined();
  });

  it("never replaces edits typed while the file was being read: the tab is flagged instead", async () => {
    disk = { content: "theirs\n", modifiedAt: 5 };
    let release: () => void = () => undefined;
    readFile.mockImplementationOnce(
      () =>
        new Promise<ReadResult>((resolve) => {
          release = () => resolve({ ok: true as const, data: disk });
        }),
    );
    useEditorStore.getState().handleExternalFileEvent(PLAIN, "modified");
    useEditorStore.getState().updateContent(PLAIN, "typed meanwhile\n");
    release();
    await vi.waitFor(() => expect(plainTab().hasExternalConflict).toBe(true));
    expect(plainTab()).toMatchObject({ content: "typed meanwhile\n", isDirty: true });
    expect(useExternalReloads.getState().byPath[PLAIN]).toBeUndefined();
  });
});

describe("changedLines", () => {
  const text = (...lines: string[]): string => [...lines, ""].join("\n");
  it("lists the new or changed lines of the new text; deletions and line endings light nothing", () => {
    expect(changedLines(text("a", "b", "c"), text("a", "b", "c"))).toEqual([]);
    expect(changedLines(text("a", "b", "c"), ["a", "b", "c", ""].join("\r\n"))).toEqual([]);
    expect(changedLines(text("a", "b", "c"), text("a", "c"))).toEqual([]);
    expect(changedLines(text("a", "b", "c"), text("x", "a", "b", "y", "z"))).toEqual([
      { start: 1, end: 1 },
      { start: 4, end: 5 },
    ]);
  });
});


describe("the explorer's rename and delete (tabs follow; nothing unsaved is lost silently)", () => {
  const ready = (relativePath: string, isDirty = false, content = "x") => ({
    relativePath,
    pinned: false,
    content,
    isDirty,
    modifiedAt: 1,
    hasExternalConflict: false,
    loadState: "ready" as const,
  });

  beforeEach(() => {
    sharedBuffers.clear();
    useEditorStore.setState({
      workspaceId: "ws1",
      activeRelativePath: "src/a.ts",
      tabs: [ready("src/a.ts", true, "unsaved text"), ready("src/lib/b.ts"), ready("srcx/c.ts")],
      recentFiles: ["src/a.ts", "srcx/c.ts"],
      recentlyClosed: [],
    });
  });

  it("a renamed folder takes its open tabs along, unsaved edits and the active tab included", () => {
    useEditorStore.getState().renameOpenPaths("src", "app");
    const state = useEditorStore.getState();
    expect(state.tabs.map((t) => t.relativePath)).toEqual(["app/a.ts", "app/lib/b.ts", "srcx/c.ts"]);
    expect(state.tabs[0]).toMatchObject({ isDirty: true, content: "unsaved text" });
    expect(state.activeRelativePath).toBe("app/a.ts");
    expect(state.recentFiles).toEqual(["app/a.ts", "srcx/c.ts"]);
  });

  it("a renamed file moves only its own tab", () => {
    useEditorStore.getState().renameOpenPaths("src/lib/b.ts", "src/lib/card.ts");
    expect(useEditorStore.getState().tabs.map((t) => t.relativePath)).toEqual(["src/a.ts", "src/lib/card.ts", "srcx/c.ts"]);
  });

  it("names the unsaved tabs under a path, and a delete closes every tab under it", () => {
    expect(dirtyTabsUnder(useEditorStore.getState().tabs, "src").map((t) => t.relativePath)).toEqual(["src/a.ts"]);
    expect(dirtyTabsUnder(useEditorStore.getState().tabs, "srcx")).toEqual([]);
    useEditorStore.getState().closeDeletedPaths("src");
    const state = useEditorStore.getState();
    expect(state.tabs.map((t) => t.relativePath)).toEqual(["srcx/c.ts"]);
    expect(state.activeRelativePath).toBe("srcx/c.ts");
    expect(state.recentFiles).toEqual(["srcx/c.ts"]);
  });

  it("the watcher's report of the explorer's own change is not handled twice", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      expectLocalFileChange(["src/lib", "app/lib"], now);
      expect(isExpectedLocalChange("src/lib/b.ts", now)).toBe(true);
      expect(isExpectedLocalChange("src/libx.ts", now)).toBe(false);
      useEditorStore.getState().handleExternalFileEvent("src/lib/b.ts", "deleted");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readFile).not.toHaveBeenCalled();
      expect(useEditorStore.getState().tabs.find((t) => t.relativePath === "src/lib/b.ts")?.hasExternalConflict).toBe(false);
      // Later, a real change on disk is handled again.
      expect(isExpectedLocalChange("src/lib/b.ts", now + 3_001)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
