import type { DirNode, TreeRow } from "./workspaceStore";

/**
 * Pure logic of the explorer's file actions (new file / folder, rename, delete): name
 * validation as VS Code does it on Windows, where the inline input goes in the tree, and how
 * paths move when something is renamed. The Rust core checks every path again
 * (`fs::mutate`): this only gives the person an early, inline answer.
 */

export type DraftKind = "file" | "folder";

/** The inline name input: a new entry in `parent` ("" = root), or a rename of `path`. */
export type ExplorerDraft =
  | { mode: "create"; kind: DraftKind; parent: string }
  | { mode: "rename"; path: string; isDirectory: boolean };

/** The row the input takes in the flattened tree. */
export interface DraftRow {
  draft: true;
  path: string;
  depth: number;
  isDirectory: boolean;
  /** The name already there (rename) or "" (create). */
  initialName: string;
}

export type ExplorerRow = TreeRow | DraftRow;

export function isDraftRow(row: ExplorerRow): row is DraftRow {
  return (row as DraftRow).draft === true;
}

const DRAFT_SUFFIX = "/\u0000new";
const INVALID_CHARS = /[<>:"|?*\\\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_NAME_CHARS = 255;

export function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

function join(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

/** What is at `path` as far as the loaded tree knows ("unknown": its folder was never listed). */
export function entryKind(nodes: Record<string, DirNode>, path: string): "file" | "folder" | "none" | "unknown" {
  if (path === "") return "folder";
  const node = nodes[parentPath(path)];
  if (!node || node.status !== "ready") return "unknown";
  const name = basename(path);
  // Windows file names are case-insensitive: "Card.js" is taken when "card.js" exists.
  const entry = node.entries.find((e) => e.name.toLowerCase() === name.toLowerCase());
  if (!entry) return "none";
  return entry.isDirectory ? "folder" : "file";
}

/** The problem with one path segment, if any (VS Code's messages, Windows rules). */
export function segmentProblem(name: string): string | null {
  if (name.trim() === "") return "A file or folder name must be provided.";
  if (name === "." || name === "..") return `"${name}" is not a valid file or folder name.`;
  if (name.length > MAX_NAME_CHARS) return "The name is too long.";
  if (INVALID_CHARS.test(name)) return `The name "${name}" is not valid. It cannot contain \\ / : * ? " < > |`;
  if (/[. ]$/.test(name)) return `The name "${name}" cannot end with a dot or a space.`;
  if (RESERVED.test(name)) return `"${name}" is reserved by Windows. Please choose a different name.`;
  if (name.toLowerCase() === ".git") return "The .git folder is managed by Git.";
  return null;
}

export type NameCheck = { ok: true; relativePath: string } | { ok: false; message: string };

/**
 * Checks what the person typed in the inline input. `value` may be a nested path
 * (`src/components/card.js`): the folders above are created too, like VS Code. Returns the
 * workspace-relative path to create or rename to.
 */
export function checkDraftName(value: string, draft: ExplorerDraft, nodes: Record<string, DirNode>): NameCheck {
  if (value.trim() === "") return { ok: false, message: "A file or folder name must be provided." };
  if (/^[\\/]/.test(value) || /^[a-zA-Z]:/.test(value)) {
    return { ok: false, message: "A name cannot start with a slash or a drive: it must stay inside this folder." };
  }
  const segments = value.split(/[\\/]/).filter((s) => s.length > 0);
  for (const segment of segments) {
    if (segment === "..") return { ok: false, message: "\"..\" would leave this folder. Names must stay inside the workspace." };
    const problem = segmentProblem(segment);
    if (problem) return { ok: false, message: problem };
  }
  const base = draft.mode === "create" ? draft.parent : parentPath(draft.path);
  const relativePath = segments.reduce(join, base);

  if (draft.mode === "rename" && relativePath === draft.path) return { ok: true, relativePath };
  // A folder in the path that is really a file.
  let prefix = base;
  for (const segment of segments.slice(0, -1)) {
    prefix = join(prefix, segment);
    if (entryKind(nodes, prefix) === "file") return { ok: false, message: `"${segment}" is a file, not a folder.` };
  }
  const caseOnlyRename = draft.mode === "rename" && relativePath.toLowerCase() === draft.path.toLowerCase();
  if (!caseOnlyRename && entryKind(nodes, relativePath) !== "none" && entryKind(nodes, relativePath) !== "unknown") {
    return {
      ok: false,
      message: `A file or folder ${basename(relativePath)} already exists at this location. Please choose a different name.`,
    };
  }
  if (draft.mode === "rename" && draft.isDirectory && relativePath.toLowerCase().startsWith(`${draft.path.toLowerCase()}/`)) {
    return { ok: false, message: "A folder cannot be moved into itself." };
  }
  return { ok: true, relativePath };
}

/**
 * The tree rows with the inline input in place: a rename replaces its row; a new entry goes
 * first among its folder's children (VS Code), or first in the tree at the root.
 */
export function rowsWithDraft(rows: TreeRow[], draft: ExplorerDraft | null): ExplorerRow[] {
  if (!draft) return rows;
  if (draft.mode === "rename") {
    return rows.map((row) =>
      row.path === draft.path
        ? { draft: true, path: row.path, depth: row.depth, isDirectory: row.isDirectory, initialName: row.name }
        : row,
    );
  }
  const draftRow = (depth: number): DraftRow => ({
    draft: true,
    path: `${draft.parent}${DRAFT_SUFFIX}`,
    depth,
    isDirectory: draft.kind === "folder",
    initialName: "",
  });
  if (draft.parent === "") return [draftRow(0), ...rows];
  const index = rows.findIndex((r) => r.path === draft.parent);
  // The folder is not visible (collapsed above it): show the input at the root rather than lose it.
  if (index < 0) return [draftRow(0), ...rows];
  const out: ExplorerRow[] = [...rows];
  out.splice(index + 1, 0, draftRow(rows[index]!.depth + 1));
  return out;
}

/** The folder a "New File" / "New Folder" goes into: the selected folder, a selected file's folder, or the root. */
export function targetFolder(selectedPath: string | null, nodes: Record<string, DirNode>): string {
  if (!selectedPath) return "";
  const kind = entryKind(nodes, selectedPath);
  if (kind === "folder") return selectedPath;
  if (kind === "file") return parentPath(selectedPath);
  return "";
}

/** Where `path` is after `from` moved to `to` (null: not affected). */
export function remapPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  return null;
}

/** Whether `path` is `base` or inside it. */
export function isAtOrUnder(path: string, base: string): boolean {
  return path === base || path.startsWith(`${base}/`);
}

/** The folders a nested name creates on the way (`a/b/c.js` in "" → ["a", "a/b"]), for expanding them. */
export function foldersOnTheWay(relativePath: string, base: string): string[] {
  const rest = base ? relativePath.slice(base.length + 1) : relativePath;
  const segments = rest.split("/").slice(0, -1);
  const out: string[] = [];
  let acc = base;
  for (const s of segments) {
    acc = join(acc, s);
    out.push(acc);
  }
  return out;
}

/** The span of a name to select for a rename: the name without its extension, like VS Code. */
export function renameSelection(name: string, isDirectory: boolean): [number, number] {
  if (isDirectory) return [0, name.length];
  const dot = name.lastIndexOf(".");
  return [0, dot > 0 ? dot : name.length];
}

/** An absolute path for the clipboard, with the separators the workspace path uses. */
export function absolutePath(localPath: string, relativePath: string): string {
  const sep = localPath.includes("\\") ? "\\" : "/";
  if (!relativePath) return localPath;
  return `${localPath.replace(/[\\/]+$/, "")}${sep}${relativePath.split("/").join(sep)}`;
}

/**
 * Another person's agent on a file at or under `path` (claimed first): the delete confirmation
 * names it. A person is not blocked by a claim (claims coordinate agents; a person's own writes
 * are not checked against them either), but is told before removing a teammate's work.
 */
export function teammateMarkUnder<M extends { isMine: boolean; claimed: boolean }>(
  marks: Map<string, M[]>,
  path: string,
): { path: string; mark: M } | null {
  let found: { path: string; mark: M } | null = null;
  for (const [file, list] of marks) {
    if (!isAtOrUnder(file, path)) continue;
    for (const mark of list) {
      if (mark.isMine) continue;
      if (mark.claimed) return { path: file, mark };
      found ??= { path: file, mark };
    }
  }
  return found;
}
