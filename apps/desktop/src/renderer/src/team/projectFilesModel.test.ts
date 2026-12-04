import { describe, expect, it } from "vitest";
import {
  NEARLY_EMPTY_FILES,
  ago,
  authorName,
  bannerFor,
  fileOutcome,
  groupWithheld,
  importResultText,
  mineLine,
  progressLabel,
  progressValue,
  publishResultText,
  publishedToastText,
  sortResults,
  teammateRow,
  type ProjectFilesListing,
  type TeammateSnapshot,
} from "./projectFilesModel";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const BOB = "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB";

function snap(over: Partial<TeammateSnapshot> = {}): TeammateSnapshot {
  return {
    snapshotId: "snp_01ARZ3NDEKTSV4RRFFQ69G5001",
    author: { userId: BOB, name: "Bob Builder" },
    fileCount: 42,
    totalBytes: 9000,
    withheldCount: 2,
    withheld: [
      { path: ".env", reason: "sensitive" },
      { path: "node_modules", reason: "ignored" },
    ],
    createdAt: "2026-12-04T11:55:00.000Z",
    synced: null,
    ...over,
  };
}

const synced = (over: Partial<NonNullable<TeammateSnapshot["synced"]>> = {}): NonNullable<TeammateSnapshot["synced"]> => ({
  snapshotId: "snp_01ARZ3NDEKTSV4RRFFQ69G5001",
  upToDate: true,
  local: null,
  conflicts: [],
  needsConfirmation: [],
  ...over,
});

const listing = (over: Partial<ProjectFilesListing> = {}): ProjectFilesListing => ({ mine: null, teammates: [snap()], localFiles: 0, ...over });

describe("project files: wording", () => {
  it("uses first names and says when", () => {
    expect(authorName(snap())).toBe("Bob");
    expect(authorName(snap({ author: { userId: BOB, name: null } }))).toBe("A teammate");
    expect(ago("2026-12-04T11:59:40.000Z", NOW)).toBe("just now");
    expect(ago("2026-12-04T11:55:00.000Z", NOW)).toBe("5 min ago");
    expect(ago("2026-12-04T09:00:00.000Z", NOW)).toBe("3 h ago");
    expect(ago("2026-12-03T12:00:00.000Z", NOW)).toBe("1 day ago");
    expect(ago("not a date", NOW)).toBe("some time ago");
  });

  it("describes your own shared files, and what was not shared, by reason", () => {
    expect(mineLine(null)).toMatch(/^Not shared yet/);
    expect(mineLine(snap(), NOW)).toBe("Shared 5 min ago · 42 files · 2 not shared");
    expect(mineLine(snap({ fileCount: 1, withheldCount: 0, withheld: [] }), NOW)).toBe("Shared 5 min ago · 1 file");
    const groups = groupWithheld([
      { path: "node_modules", reason: "ignored" },
      { path: "dist", reason: "ignored" },
      { path: ".env", reason: "sensitive" },
      { path: "weird", reason: "made_up" },
    ]);
    expect(groups.map((g) => [g.reason, g.paths.length])).toEqual([
      ["ignored", 2],
      ["sensitive", 1],
      ["other", 1],
    ]);
    expect(groups[1]!.label).toBe("secrets and keys (.env, keys, credentials)");
  });

  it("gives each teammate's row its state, action and status", () => {
    const fresh = teammateRow(snap(), NOW);
    expect([fresh.state, fresh.action, fresh.actionLabel, fresh.status]).toEqual(["new", "Get files", "Get project files from Bob", "Not in this folder yet"]);
    expect(fresh.detail).toBe("42 files · shared 5 min ago");
    const behind = teammateRow(snap({ synced: synced({ upToDate: false, snapshotId: "snp_01ARZ3NDEKTSV4RRFFQ69G5000" }) }), NOW);
    expect([behind.state, behind.action, behind.status]).toEqual(["update", "Sync", "Bob updated the files since your last sync"]);
    const review = teammateRow(snap({ synced: synced({ conflicts: ["src/a.ts", "src/b.ts"], needsConfirmation: ["package.json"] }) }), NOW);
    expect([review.state, review.action, review.status]).toEqual(["attention", "Review", "2 conflicts · 1 file that can run code waits for you"]);
    const done = teammateRow(snap({ synced: synced() }), NOW);
    expect([done.state, done.action, done.status]).toEqual(["synced", "Get again", "Up to date"]);
  });

  it("offers the banner only over an empty (or nearly empty) folder that never got their files", () => {
    expect(bannerFor(listing())).toEqual({ snapshotId: "snp_01ARZ3NDEKTSV4RRFFQ69G5001", name: "Bob", text: "Bob shared the project files." });
    expect(bannerFor(listing({ localFiles: NEARLY_EMPTY_FILES }))).not.toBeNull();
    expect(bannerFor(listing({ localFiles: NEARLY_EMPTY_FILES + 1 }))).toBeNull();
    expect(bannerFor(listing({ teammates: [snap({ synced: synced() })] }))).toBeNull();
    expect(bannerFor(listing({ teammates: [snap({ fileCount: 0 })] }))).toBeNull();
    expect(bannerFor(listing({ teammates: [] }))).toBeNull();
    expect(bannerFor(null)).toBeNull();
  });

  it("words progress for each phase", () => {
    expect(progressLabel(null)).toBe("Working…");
    expect(progressLabel({ operation: "publish", phase: "scanning", done: 0, total: 0 })).toBe("Looking through your files…");
    expect(progressLabel({ operation: "publish", phase: "uploading", done: 3, total: 12 })).toBe("Uploading 3 of 12 changed files…");
    expect(progressLabel({ operation: "publish", phase: "uploading", done: 0, total: 0 })).toBe("Everything is already on the server…");
    expect(progressLabel({ operation: "import", phase: "downloading", done: 40, total: 120 })).toBe("Downloading 40 of 120 files…");
    expect(progressLabel({ operation: "import", phase: "writing", done: 100, total: 120 })).toBe("Copying 100 of 120 files into this folder…");
    expect(progressValue({ done: 30, total: 120 })).toBe(25);
    expect(progressValue({ done: 0, total: 0 })).toBeNull();
    expect(progressValue({ done: 200, total: 100 })).toBe(100);
  });

  it("says what an import did, and what needs the person", () => {
    const clean = importResultText({ applied: 12, merged: 0, already: 0, deleted: 0, conflicts: [], refused: [], needsConfirmation: [] }, "Bob");
    expect(clean).toEqual({ title: "Copied 12 files from Bob", body: "", tone: "success" });
    const mixed = importResultText(
      { applied: 10, merged: 1, already: 3, deleted: 1, conflicts: ["a.ts"], refused: [{ path: "x", reason: "policy" }], needsConfirmation: ["package.json"] },
      "Bob",
    );
    expect(mixed.tone).toBe("warn");
    expect(mixed.title).toBe("Copied 11 files from Bob");
    expect(mixed.body).toBe(
      "3 already here · 1 removed (deleted by Bob, unchanged here) · 1 merged with your edits · 1 conflict: your version kept · 1 file that can run code waits for your review · 1 file not written",
    );
    expect(importResultText({ applied: 0, merged: 0, already: 5, deleted: 0, conflicts: [], refused: [], needsConfirmation: [] }, "Bob").title).toBe("You already have Bob's files");
    expect(publishedToastText("Bob", true)).toBe("Bob shared the project files.");
    expect(publishedToastText("Bob", false)).toBe("Bob updated the project files.");
    expect(publishResultText({ snapshot: snap(), uploaded: 3, unchanged: 39 })).toEqual({ title: "Shared 42 project files", body: "3 files uploaded · 39 unchanged · 2 not shared" });
    expect(publishResultText({ snapshot: snap({ withheldCount: 0 }), uploaded: 0, unchanged: 42 }).body).toBe("nothing new to upload · 42 unchanged");
  });

  it("lists what needs a decision first, with a reason for each file", () => {
    const sorted = sortResults([
      { path: "b.ts", outcome: "applied" },
      { path: "z.ts", outcome: "conflict" },
      { path: "package.json", outcome: "skipped" },
      { path: "a.ts", outcome: "refused" },
    ]);
    expect(sorted.map((f) => f.path)).toEqual(["z.ts", "package.json", "a.ts", "b.ts"]);
    expect(fileOutcome({ outcome: "applied", reason: null })).toEqual({ text: "copied", tone: "success" });
    expect(fileOutcome({ outcome: "conflict", reason: "exists" })).toEqual({ text: "conflict · a different file with this name is here", tone: "warn" });
    expect(fileOutcome({ outcome: "skipped", reason: "needs_confirmation" })).toEqual({ text: "can run code · waits for your review", tone: "warn" });
    expect(fileOutcome({ outcome: "refused", reason: "policy" })).toEqual({ text: "not written · a project policy denies it", tone: "warn" });
    expect(fileOutcome({ outcome: "already", reason: null }).tone).toBe("muted");
  });
});
