import type { FileConflict } from "./fileConflicts";

/**
 * Line-level 3-way comparison for a conflict kept aside (docs/plans/website-parity.md, chapter 05):
 * where your text and the teammate's both changed the same lines of the common base. Pure.
 * Texts are teammate content and the person's buffer: only compared, never run.
 */

/** A change of `base` lines [baseStart, baseEnd) to `lines` (0-based, end exclusive). */
interface Edit {
  baseStart: number;
  baseEnd: number;
  lines: string[];
  /** Where it is in the changed text (0-based). */
  start: number;
}

/** Most lines compared exactly (larger files are compared as one block). */
export const MAX_DIFF_LINES = 4000;

export function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The edits that turn `a` into `b` (longest common subsequence of lines). */
export function lineEdits(a: readonly string[], b: readonly string[]): Edit[] {
  // Common prefix and suffix first: most real edits are small.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  if (A.length === 0 && B.length === 0) return [];
  if (A.length === 0 || B.length === 0 || A.length * B.length > MAX_DIFF_LINES * MAX_DIFF_LINES / 4) {
    return [{ baseStart: pre, baseEnd: pre + A.length, lines: [...B], start: pre }];
  }
  // LCS table (from the end), then walk it.
  const n = A.length;
  const m = B.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = A[i] === B[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  }
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  let open: Edit | null = null;
  const close = (): void => {
    if (open) edits.push(open);
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      close();
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      open ??= { baseStart: pre + i, baseEnd: pre + i, lines: [], start: pre + j };
      open.lines.push(B[j]!);
      j++;
    } else {
      open ??= { baseStart: pre + i, baseEnd: pre + i, lines: [], start: pre + j };
      open.baseEnd = pre + i + 1;
      i++;
    }
  }
  close();
  return edits;
}

export interface ConflictHunk {
  /** First line of yours that the conflict covers (1-based, in your text). */
  mineLine: number;
  /** Your lines there (may be empty: you deleted them). */
  mine: string[];
  /** Their lines for the same base lines (may be empty: they deleted them). */
  theirs: string[];
}

const overlaps = (x: Edit, y: Edit): boolean =>
  x.baseStart < y.baseEnd && y.baseStart < x.baseEnd ||
  // Two insertions at the same place, or an insertion inside the other's range.
  (x.baseStart === x.baseEnd && x.baseStart >= y.baseStart && x.baseStart <= y.baseEnd) ||
  (y.baseStart === y.baseEnd && y.baseStart >= x.baseStart && y.baseStart <= x.baseEnd);

/**
 * Where your edits and theirs touch the same base lines, as you and they have them now. Edits
 * that are the same on both sides are not conflicts. `theirs` null: they deleted the file.
 */
export function conflictHunks(base: string, mine: string, theirs: string | null): ConflictHunk[] {
  const b = splitLines(base);
  const m = splitLines(mine);
  if (theirs === null) return m.length > 0 ? [{ mineLine: 1, mine: m.slice(0, 1), theirs: [] }] : [];
  const t = splitLines(theirs);
  const mineEdits = lineEdits(b, m);
  const theirEdits = lineEdits(b, t);
  const out: ConflictHunk[] = [];
  for (const me of mineEdits) {
    const clash = theirEdits.filter((te) => overlaps(me, te));
    if (clash.length === 0) continue;
    const theirLines = clash.flatMap((te) => te.lines);
    if (theirLines.join("\n") === me.lines.join("\n") && clash.every((te) => te.baseStart === me.baseStart && te.baseEnd === me.baseEnd)) continue;
    out.push({ mineLine: me.start + 1, mine: me.lines, theirs: theirLines });
  }
  return out;
}

// ---------------------------------------------------------------------- cards (editor/conflictZone)

export const MAX_CARDS = 3;
export interface ConflictCard {
  id: string;
  conflict: FileConflict;
  hunk: ConflictHunk;
  /** Cards not shown (only on the last card). */
  more: number;
}

/** The cards for a file: each conflict's hunks against your current text, at most `MAX_CARDS`. */
export function conflictCards(conflicts: readonly FileConflict[], mine: string, dismissed: ReadonlySet<string>): ConflictCard[] {
  const all: ConflictCard[] = [];
  for (const c of conflicts) {
    const hunks = conflictHunks(c.base, mine, c.theirs);
    // A kept-aside file without an overlapping hunk (an agent's claim, your unsaved buffer):
    // one card at the top so its version is still reachable.
    const list = hunks.length > 0 ? hunks : [{ mineLine: 1, mine: mine.split(/\r?\n/, 1), theirs: (c.theirs ?? "").split(/\r?\n/, 1) }];
    list.forEach((hunk, i) => {
      const id = `${c.changesetId}:${c.path}:${i}`;
      if (!dismissed.has(`${c.changesetId}:${c.path}`)) all.push({ id, conflict: c, hunk, more: 0 });
    });
  }
  const shown = all.slice(0, MAX_CARDS);
  if (all.length > MAX_CARDS) shown[shown.length - 1] = { ...shown[shown.length - 1]!, more: all.length - MAX_CARDS };
  return shown;
}

