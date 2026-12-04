import { describe, expect, it } from "vitest";
import type { DirNode, TreeRow } from "./workspaceStore";
import {
  absolutePath,
  checkDraftName,
  entryKind,
  foldersOnTheWay,
  isDraftRow,
  remapPath,
  renameSelection,
  rowsWithDraft,
  segmentProblem,
  targetFolder,
  teammateMarkUnder,
  type ExplorerDraft,
} from "./explorerOps";

const dir = (entries: Array<[string, boolean]>): DirNode => ({
  status: "ready",
  entries: entries.map(([name, isDirectory]) => ({ name, isDirectory, isFile: !isDirectory, isSymlink: false })),
  totalCount: entries.length,
  hasMore: false,
});

const nodes: Record<string, DirNode> = {
  "": dir([["src", true], ["README.md", false]]),
  src: dir([["components", true], ["index.ts", false]]),
};

const row = (path: string, depth: number, isDirectory: boolean, expanded = false): TreeRow => ({
  path,
  name: path.split("/").pop()!,
  depth,
  isDirectory,
  isSymlink: false,
  expanded,
  loading: false,
});

const rows: TreeRow[] = [row("src", 0, true, true), row("src/components", 1, true), row("src/index.ts", 1, false), row("README.md", 0, false)];

const newFileIn = (parent: string): ExplorerDraft => ({ mode: "create", kind: "file", parent });

describe("name validation (Windows rules, VS Code messages)", () => {
  it("accepts ordinary names, dotfiles and nested paths", () => {
    expect(checkDraftName("card.js", newFileIn(""), nodes)).toEqual({ ok: true, relativePath: "card.js" });
    expect(checkDraftName(".env", newFileIn("src"), nodes)).toEqual({ ok: true, relativePath: "src/.env" });
    // Nested: the folders above are created too (an existing one is fine).
    expect(checkDraftName("components/card.js", newFileIn("src"), nodes)).toEqual({ ok: true, relativePath: "src/components/card.js" });
    expect(checkDraftName("src\\new\\deep.ts", newFileIn(""), nodes)).toEqual({ ok: true, relativePath: "src/new/deep.ts" });
  });

  it("refuses an empty name, invalid characters, reserved names and a trailing dot or space", () => {
    for (const bad of ["", "   ", "a<b", "a>b", 'a"b', "a|b", "a?b", "a*b", "a:b", "CON", "nul.txt", "com1", "name.", "name ", "x\u0001"]) {
      const result = checkDraftName(bad, newFileIn(""), nodes);
      expect(result.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(segmentProblem("ok.ts")).toBeNull();
    expect(segmentProblem("x".repeat(256))).toMatch(/too long/);
  });

  it("refuses '..', absolute paths and drives: a name never leaves the workspace", () => {
    for (const bad of ["..", "../x.ts", "src/../../x.ts", "/etc/passwd", "\\\\server\\share", "C:\\x.ts", "c:x"]) {
      expect(checkDraftName(bad, newFileIn("src"), nodes).ok, bad).toBe(false);
    }
  });

  it("refuses .git", () => {
    expect(checkDraftName(".git", newFileIn(""), nodes)).toMatchObject({ ok: false, message: expect.stringMatching(/Git/) });
    expect(checkDraftName(".GIT/hooks/x", newFileIn(""), nodes).ok).toBe(false);
  });

  it("refuses a name that already exists (case-insensitive, like Windows) and a file used as a folder", () => {
    expect(checkDraftName("index.ts", newFileIn("src"), nodes)).toMatchObject({ ok: false, message: expect.stringMatching(/already exists/) });
    expect(checkDraftName("Index.TS", newFileIn("src"), nodes).ok).toBe(false);
    expect(checkDraftName("src", newFileIn(""), nodes).ok).toBe(false);
    expect(checkDraftName("README.md/x.ts", newFileIn(""), nodes)).toMatchObject({ ok: false, message: expect.stringMatching(/is a file/) });
    // A folder the tree never listed: the core decides.
    expect(checkDraftName("x.ts", newFileIn("src/components"), nodes)).toEqual({ ok: true, relativePath: "src/components/x.ts" });
  });

  it("a rename: same name is a no-op, a change of case is allowed, a taken name or moving a folder into itself is not", () => {
    const renameFile: ExplorerDraft = { mode: "rename", path: "src/index.ts", isDirectory: false };
    expect(checkDraftName("index.ts", renameFile, nodes)).toEqual({ ok: true, relativePath: "src/index.ts" });
    expect(checkDraftName("Index.ts", renameFile, nodes)).toEqual({ ok: true, relativePath: "src/Index.ts" });
    expect(checkDraftName("main.ts", renameFile, nodes)).toEqual({ ok: true, relativePath: "src/main.ts" });
    expect(checkDraftName("components", renameFile, nodes).ok).toBe(false);
    const renameFolder: ExplorerDraft = { mode: "rename", path: "src", isDirectory: true };
    expect(checkDraftName("src/inner", renameFolder, nodes).ok).toBe(false);
    expect(checkDraftName("app", renameFolder, nodes)).toEqual({ ok: true, relativePath: "app" });
  });
});

describe("tree logic", () => {
  it("places a new entry first among its folder's children, or first at the root", () => {
    const inSrc = rowsWithDraft(rows, newFileIn("src"));
    expect(inSrc).toHaveLength(5);
    expect(isDraftRow(inSrc[1]!)).toBe(true);
    expect(inSrc[1]).toMatchObject({ depth: 1, isDirectory: false, initialName: "" });
    const atRoot = rowsWithDraft(rows, { mode: "create", kind: "folder", parent: "" });
    expect(isDraftRow(atRoot[0]!)).toBe(true);
    expect(atRoot[0]).toMatchObject({ depth: 0, isDirectory: true });
    // An empty folder: the input is the only row.
    expect(rowsWithDraft([], newFileIn(""))).toHaveLength(1);
  });

  it("a rename replaces its row in place with the current name", () => {
    const out = rowsWithDraft(rows, { mode: "rename", path: "src/index.ts", isDirectory: false });
    expect(out).toHaveLength(4);
    expect(out[2]).toMatchObject({ draft: true, path: "src/index.ts", depth: 1, initialName: "index.ts" });
    expect(rowsWithDraft(rows, null)).toBe(rows);
  });

  it("creates in the selected folder, a selected file's folder, or the root", () => {
    expect(targetFolder("src", nodes)).toBe("src");
    expect(targetFolder("src/index.ts", nodes)).toBe("src");
    expect(targetFolder("README.md", nodes)).toBe("");
    expect(targetFolder(null, nodes)).toBe("");
    expect(entryKind(nodes, "src/components")).toBe("folder");
    expect(entryKind(nodes, "src/components/x.ts")).toBe("unknown");
    expect(entryKind(nodes, "missing.ts")).toBe("none");
  });

  it("remaps paths after a rename and lists the folders a nested name creates", () => {
    expect(remapPath("src/a.ts", "src", "app")).toBe("app/a.ts");
    expect(remapPath("src", "src", "app")).toBe("app");
    expect(remapPath("srcx/a.ts", "src", "app")).toBeNull();
    expect(foldersOnTheWay("src/components/ui/card.js", "src")).toEqual(["src/components", "src/components/ui"]);
    expect(foldersOnTheWay("card.js", "")).toEqual([]);
    expect(foldersOnTheWay("a/b/c.js", "")).toEqual(["a", "a/b"]);
  });

  it("selects the name without its extension for a rename, and copies Windows paths", () => {
    expect(renameSelection("card.test.js", false)).toEqual([0, 9]);
    expect(renameSelection(".env", false)).toEqual([0, 4]);
    expect(renameSelection("components", true)).toEqual([0, 10]);
    expect(absolutePath("C:\\work\\demo", "src/a.ts")).toBe("C:\\work\\demo\\src\\a.ts");
    expect(absolutePath("/home/me/demo", "src/a.ts")).toBe("/home/me/demo/src/a.ts");
    expect(absolutePath("C:\\work\\demo", "")).toBe("C:\\work\\demo");
  });
});

describe("a teammate's agent on what is being deleted", () => {
  it("finds another person's agent at or under the path, a claim first; never this person's own", () => {
    const marks = new Map([
      ["src/a.ts", [{ isMine: true, claimed: true, agentName: "Mine" }]],
      ["src/lib/b.ts", [{ isMine: false, claimed: false, agentName: "Looking" }]],
      ["src/lib/c.ts", [{ isMine: false, claimed: true, agentName: "Editing" }]],
      ["srcx/d.ts", [{ isMine: false, claimed: true, agentName: "Elsewhere" }]],
    ]);
    expect(teammateMarkUnder(marks, "src")).toMatchObject({ path: "src/lib/c.ts", mark: { agentName: "Editing" } });
    expect(teammateMarkUnder(marks, "src/lib/b.ts")).toMatchObject({ mark: { agentName: "Looking" } });
    expect(teammateMarkUnder(marks, "src/a.ts")).toBeNull();
    expect(teammateMarkUnder(marks, "lib")).toBeNull();
  });
});
