import { describe, expect, it } from "vitest";
import { conflictHunks, lineEdits, splitLines } from "./conflictModel";

const base = "export const client = {\n  baseUrl: '/api',\n  timeoutMs: 8_000,\n};\n";

describe("line-level 3-way conflicts", () => {
  it("finds the line both sides changed (the website's client.ts)", () => {
    const mine = base.replace("8_000,", "15_000, // slow staging");
    const theirs = base.replace("  timeoutMs: 8_000,", "  timeoutMs: 10_000, retries: 3,");
    expect(conflictHunks(base, mine, theirs)).toEqual([{ mineLine: 3, mine: ["  timeoutMs: 15_000, // slow staging"], theirs: ["  timeoutMs: 10_000, retries: 3,"] }]);
  });

  it("edits to different lines, or the same edit on both sides, are not conflicts", () => {
    const mine = base.replace("'/api'", "'/v2'");
    const theirs = base.replace("8_000", "9_000");
    expect(conflictHunks(base, mine, theirs)).toEqual([]);
    expect(conflictHunks(base, theirs, theirs)).toEqual([]);
  });

  it("their deletion of the file, CRLF, insertions at the same place", () => {
    expect(conflictHunks(base, base, null)).toEqual([{ mineLine: 1, mine: ["export const client = {"], theirs: [] }]);
    expect(conflictHunks(base.replace(/\n/g, "\r\n"), base.replace(/\n/g, "\r\n"), base)).toEqual([]);
    const mine = base.replace("};", "  a: 1,\n};");
    const theirs = base.replace("};", "  b: 2,\n};");
    expect(conflictHunks(base, mine, theirs)).toEqual([{ mineLine: 4, mine: ["  a: 1,"], theirs: ["  b: 2,"] }]);
  });

  it("lineEdits is a minimal line diff", () => {
    expect(lineEdits(splitLines("a\nb\nc"), splitLines("a\nx\nc"))).toEqual([{ baseStart: 1, baseEnd: 2, lines: ["x"], start: 1 }]);
    expect(lineEdits(["a"], ["a"])).toEqual([]);
  });
});

describe("conflict cards", () => {
  const conflict = (path: string, theirs: string) => ({ changeset: {} as never, changesetId: "chs_1", path, base, theirs, reason: "overlap", execSensitive: false, fromName: "Jonas", fromUserId: "usr_j" });
  it("at most three cards, the last saying how many more; a dismissed file shows none", async () => {
    const { conflictCards } = await import("./conflictModel");
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    const b = lines.join("\n");
    const mine = lines.map((l, i) => (i % 2 === 0 ? `${l} mine` : l)).join("\n");
    const theirs = lines.map((l, i) => (i % 2 === 0 ? `${l} theirs` : l)).join("\n");
    const c = { ...conflict("src/a.ts", theirs), base: b };
    const cards = conflictCards([c], mine, new Set());
    expect(cards).toHaveLength(3);
    expect(cards.map((x) => x.hunk.mineLine)).toEqual([1, 3, 5]);
    expect(cards[2]!.more).toBe(2);
    expect(conflictCards([c], mine, new Set(["chs_1:src/a.ts"]))).toEqual([]);
    // Kept aside without an overlapping hunk (your unsaved buffer, an agent's claim): one card at the top.
    expect(conflictCards([{ ...c, reason: "unsaved" }], b, new Set())).toHaveLength(1);
  });
});
