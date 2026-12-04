import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { useEditorStore } from "./editorStore";
import { APPLY_SETTLE_MAX_MS, APPLY_SETTLE_QUIET_MS, UNSAVED_REPORT_DEBOUNCE_MS, bufferHashes, settleBuffersBeforeApply, startUnsavedPathsReporter, unsavedPaths } from "./unsavedPaths";

const setUnsavedPaths = vi.fn(async (_request: unknown) => ({ ok: true as const, data: { ok: true as const } }));
const tab = (relativePath: string, isDirty: boolean, content = "") => ({ relativePath, pinned: false, content, isDirty, modifiedAt: 1, hasExternalConflict: false, loadState: "ready" as const });
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

beforeEach(() => {
  vi.useFakeTimers();
  setUnsavedPaths.mockClear();
  (globalThis as unknown as { window: unknown }).window = { conflux: { workspace: { setUnsavedPaths } } };
  useEditorStore.setState({ workspaceId: "ws1", tabs: [tab("src\\a.ts", false)], activeRelativePath: null });
});
afterEach(() => vi.useRealTimers());

describe("unsaved tabs are reported to the core (never written under)", () => {
  it("lists dirty tabs once, with forward slashes, sorted", () => {
    expect(unsavedPaths([tab("src\\b.ts", true), tab("a.ts", true), tab("c.ts", false), tab("a.ts", true)])).toEqual(["a.ts", "src/b.ts"]);
  });

  it("hashes each dirty buffer's text with LF line endings, as the core does", async () => {
    vi.useRealTimers();
    expect(await bufferHashes([tab("src\\a.ts", true, "x\r\ny\n"), tab("b.ts", false, "z")])).toEqual({ "src/a.ts": sha("x\ny\n") });
  });

  it("reports a newly unsaved file at once (no hash yet), then with its buffer hash; a saved one after the debounce; nothing twice", async () => {
    const stop = startUnsavedPathsReporter();
    await vi.advanceTimersByTimeAsync(UNSAVED_REPORT_DEBOUNCE_MS);
    expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: [] });

    useEditorStore.setState({ tabs: [tab("src\\a.ts", true, "mine\n")] });
    // At once, before any hashing: the careful answer.
    expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: ["src/a.ts"] });
    await vi.waitFor(() => expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: ["src/a.ts"], bufferSha256: { "src/a.ts": sha("mine\n") } }));

    const calls = setUnsavedPaths.mock.calls.length;
    useEditorStore.setState({ tabs: [tab("src\\a.ts", true, "mine\n")] });
    await vi.advanceTimersByTimeAsync(UNSAVED_REPORT_DEBOUNCE_MS);
    await vi.waitFor(() => Promise.resolve());
    expect(setUnsavedPaths.mock.calls.length).toBe(calls);

    useEditorStore.setState({ tabs: [tab("src\\a.ts", false, "mine\n")] });
    expect(setUnsavedPaths.mock.calls.length).toBe(calls);
    await vi.advanceTimersByTimeAsync(UNSAVED_REPORT_DEBOUNCE_MS);
    expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: [] });
    stop();
  });
});

describe("before applying a teammate's changes, open buffers settle first", () => {
  it("waits until a buffer still receiving a live edit is quiet, then reports its final text's hash", async () => {
    vi.useRealTimers();
    const stop = startUnsavedPathsReporter();
    useEditorStore.setState({ tabs: [tab("src/a.ts", true, "the")] });
    // The live edit is still arriving while the apply asks to settle.
    const t1 = setTimeout(() => useEditorStore.setState({ tabs: [tab("src/a.ts", true, "their")] }), 100);
    const t2 = setTimeout(() => useEditorStore.setState({ tabs: [tab("src/a.ts", true, "their text\n")] }), 200);
    const started = Date.now();
    await settleBuffersBeforeApply();
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(200 + APPLY_SETTLE_QUIET_MS - 20);
    expect(waited).toBeLessThan(APPLY_SETTLE_MAX_MS + 300);
    expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: ["src/a.ts"], bufferSha256: { "src/a.ts": sha("their text\n") } });
    clearTimeout(t1);
    clearTimeout(t2);
    stop();
  });

  it("never waits longer than the cap, and returns at once with nothing unsaved", async () => {
    vi.useRealTimers();
    const stop = startUnsavedPathsReporter();
    let n = 0;
    const busy = setInterval(() => useEditorStore.setState({ tabs: [tab("a.ts", true, `v${n++}`)] }), 40);
    let started = Date.now();
    await settleBuffersBeforeApply();
    expect(Date.now() - started).toBeLessThan(APPLY_SETTLE_MAX_MS + 300);
    clearInterval(busy);
    useEditorStore.setState({ tabs: [tab("a.ts", false, "x")] });
    started = Date.now();
    await settleBuffersBeforeApply();
    expect(Date.now() - started).toBeLessThan(100);
    expect(setUnsavedPaths).toHaveBeenLastCalledWith({ workspaceId: "ws1", paths: [] });
    stop();
  });
});
