import { beforeEach, describe, expect, it, vi } from "vitest";

const shown: Array<{ key: string; title: string; actions?: Array<{ label: string; onClick: () => void }> }> = [];
vi.mock("./teamToasts", () => ({
  showTeamToast: (t: { key: string; title: string; actions?: Array<{ label: string; onClick: () => void }> }) => {
    if (shown.some((s) => s.key === t.key)) return false;
    shown.push(t);
    return true;
  },
}));
vi.mock("../components/ui/toaster", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() }) }));
vi.mock("../editor/unsavedPaths", () => ({ settleBuffersBeforeApply: vi.fn(async () => undefined) }));

import { getFiles, handleSnapshotsPublished, importedByAgent } from "./projectFilesFeed";
import { useProjectFiles } from "./projectFilesStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useAccountStore } from "../account/accountStore";

const PROJECT = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BOB = "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB";
const ME = "usr_01ARZ3NDEKTSV4RRFFQ69G5AAA";
const SNP = "snp_01ARZ3NDEKTSV4RRFFQ69G5001";

const teammate = (over: Record<string, unknown> = {}) => ({
  snapshotId: SNP,
  author: { userId: BOB, name: "Bob Builder" },
  fileCount: 3,
  totalBytes: 10,
  withheldCount: 0,
  withheld: [],
  createdAt: "2026-12-04T11:55:00.000Z",
  synced: null,
  ...over,
});

const summary = (over: Record<string, unknown> = {}) => ({ applied: 3, merged: 0, already: 0, deleted: 0, conflicts: [], refused: [], needsConfirmation: [], ...over });

let listSnapshots: ReturnType<typeof vi.fn>;
let importSnapshot: ReturnType<typeof vi.fn>;

beforeEach(() => {
  shown.length = 0;
  listSnapshots = vi.fn(async () => ({ ok: true, data: { mine: null, teammates: [teammate()], localFiles: 0 } }));
  importSnapshot = vi.fn(async () => ({ ok: true, data: { snapshotId: SNP, from: teammate(), summary: summary(), files: [], needsConfirmation: [], withheld: [], local: null } }));
  (globalThis as unknown as { window: unknown }).window = { conflux: { team: { listSnapshots, importSnapshot } } };
  useWorkspaceStore.setState({ workspace: { workspaceId: "ws1" } } as never);
  useAccountStore.setState({ state: { status: "signed_in", user: { id: ME } } } as never);
  useProjectFiles.setState({ projectId: PROJECT, listing: null, importing: null, publishing: false, lastImport: null, dialog: null, progress: null });
});

describe("project files: a teammate shares, this window offers to sync", () => {
  it("one toast per snapshot from a teammate (first share), with Get files and View; never for your own", async () => {
    await handleSnapshotsPublished({ projectId: PROJECT, snapshots: [{ snapshotId: SNP, authorUserId: BOB }] });
    expect(listSnapshots).toHaveBeenCalledWith({ projectId: PROJECT, workspaceId: "ws1" });
    expect(shown.map((s) => s.title)).toEqual(["Bob shared the project files."]);
    expect(shown[0]!.actions!.map((a) => a.label)).toEqual(["Get files", "View"]);
    await handleSnapshotsPublished({ projectId: PROJECT, snapshots: [{ snapshotId: SNP, authorUserId: BOB }] });
    expect(shown).toHaveLength(1);
    await handleSnapshotsPublished({ projectId: PROJECT, snapshots: [{ snapshotId: "snp_01ARZ3NDEKTSV4RRFFQ69G5999", authorUserId: ME }] });
    expect(shown).toHaveLength(1);
    await handleSnapshotsPublished({ projectId: "proj_01ARZ3NDEKTSV4RRFFQ69G5XXX", snapshots: [{ snapshotId: SNP, authorUserId: BOB }] });
    expect(shown).toHaveLength(1);
  });

  it("an update of files this folder synced says updated and offers Sync, which copies them", async () => {
    const next = "snp_01ARZ3NDEKTSV4RRFFQ69G5002";
    useProjectFiles.setState({ listing: { mine: null, teammates: [teammate({ synced: { snapshotId: SNP, upToDate: true, local: null, conflicts: [], needsConfirmation: [] } })], localFiles: 3 } as never });
    listSnapshots.mockImplementation(async () => ({
      ok: true,
      data: { mine: null, teammates: [teammate({ snapshotId: next, synced: { snapshotId: SNP, upToDate: false, local: null, conflicts: [], needsConfirmation: [] } })], localFiles: 3 },
    }));
    await handleSnapshotsPublished({ projectId: PROJECT, snapshots: [{ snapshotId: next, authorUserId: BOB }] });
    expect(shown.map((s) => s.title)).toEqual(["Bob updated the project files."]);
    expect(shown[0]!.actions![0]!.label).toBe("Sync");
    shown[0]!.actions![0]!.onClick();
    await vi.waitFor(() => expect(importSnapshot).toHaveBeenCalledWith({ projectId: PROJECT, workspaceId: "ws1", snapshotId: next }));
  });

  it("Get files reports the result; conflicts and files that can run code open the review", async () => {
    const { toast } = await import("../components/ui/toaster");
    await getFiles(SNP, "Bob");
    expect(toast.success).toHaveBeenCalledWith("Copied 3 files from Bob", {});
    expect(useProjectFiles.getState().dialog).toBeNull();
    importSnapshot.mockImplementationOnce(async () => ({
      ok: true,
      data: { snapshotId: SNP, from: teammate(), summary: summary({ applied: 2, needsConfirmation: ["package.json"] }), files: [], needsConfirmation: ["package.json"], withheld: [], local: null },
    }));
    await getFiles(SNP, "Bob");
    expect(toast.warning).toHaveBeenCalled();
    expect(useProjectFiles.getState().dialog).toBe(SNP);
    // "Write these files too" confirms the files that can run code.
    await getFiles(SNP, "Bob", true);
    expect(importSnapshot).toHaveBeenLastCalledWith({ projectId: PROJECT, workspaceId: "ws1", snapshotId: SNP, confirmExecSensitive: true });
    importSnapshot.mockImplementationOnce(async () => ({ ok: false, error: { message: "The CONFLUX server could not be reached." } }));
    await getFiles(SNP, "Bob");
    expect(toast.error).toHaveBeenCalledWith("Could not get Bob's project files", { description: "The CONFLUX server could not be reached." });
    expect(useProjectFiles.getState().importing).toBeNull();
  });

  it("an agent's import on this device refreshes the section; other notes do not", () => {
    expect(importedByAgent({ type: "team.changes", direction: "received", changesetId: SNP, message: "Copied Bob's project files: 2 files added or updated" })).toBe(true);
    expect(importedByAgent({ type: "team.changes", direction: "received", changesetId: SNP, message: "Getting the project files Bob shared (6 files)" })).toBe(false);
    expect(importedByAgent({ type: "team.changes", direction: "received", changesetId: "chs_01ARZ3NDEKTSV4RRFFQ69G5001", message: "Copied" })).toBe(false);
    expect(importedByAgent({ type: "file.changed" })).toBe(false);
  });

  it("one import at a time; progress only while working", async () => {
    let release: () => void = () => undefined;
    importSnapshot.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true, data: { snapshotId: SNP, from: teammate(), summary: summary(), files: [], needsConfirmation: [], withheld: [], local: null } }))));
    const first = useProjectFiles.getState().importFrom(SNP);
    await vi.waitFor(() => expect(importSnapshot).toHaveBeenCalledTimes(1));
    expect(await useProjectFiles.getState().importFrom(SNP)).toEqual({ ok: false, error: "Already copying project files." });
    useProjectFiles.getState().onProgress({ projectId: PROJECT, operation: "import", phase: "writing", done: 1, total: 3 });
    expect(useProjectFiles.getState().progress?.done).toBe(1);
    release();
    await first;
    expect(useProjectFiles.getState().progress).toBeNull();
    useProjectFiles.getState().onProgress({ projectId: PROJECT, operation: "import", phase: "writing", done: 2, total: 3 });
    expect(useProjectFiles.getState().progress).toBeNull();
  });
});
