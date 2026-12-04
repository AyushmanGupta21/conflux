import type { IpcEventPayload, IpcResponse, TeamSnapshot, TeamSnapshotImportSummary } from "@conflux/ipc";
import { firstName } from "./planModel";

/**
 * Project files from a teammate (docs/plans/multi-device-agents.md, "Project snapshots"): the
 * wording and state of the Team view's "Project files" section, its banner and its toasts, kept
 * free of React so it can be tested. Teammate names and paths are data: rendered as text.
 */
export type ProjectFilesListing = IpcResponse<"team:listSnapshots">;
export type TeammateSnapshot = ProjectFilesListing["teammates"][number];
export type SnapshotImport = IpcResponse<"team:importSnapshot">;
export type SnapshotProgress = IpcEventPayload<"team:snapshotProgress">;

/** A folder with at most this many files counts as empty enough to offer "Get files" up front. */
export const NEARLY_EMPTY_FILES = 3;

/** "Bob" from "Bob Builder"; "A teammate" when the server did not say. */
export function authorName(s: Pick<TeamSnapshot, "author">): string {
  const name = s.author.name?.trim();
  return name ? firstName(name) : "A teammate";
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ago(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "some time ago";
  const d = Math.max(0, now - t);
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} h ago`;
  return plural(Math.floor(d / 86_400_000), "day") + " ago";
}

const REASON: Record<string, string> = {
  sensitive: "secrets and keys (.env, keys, credentials)",
  secret: "contains a secret",
  local_path: "contains a path on their computer",
  too_large: "larger than 512 KB",
  binary: "not a text file",
  limit: "over the 3,000 files / 50 MB limit",
  ignored: "build, dependency and repository folders",
  other: "links and unsupported names",
};

/** Why a file was not shared, for people. */
export function withheldReason(reason: string): string {
  return REASON[reason] ?? REASON.other!;
}

/** Withheld files grouped by reason (the most common first), for the "not shared" list. */
export function groupWithheld(withheld: ReadonlyArray<{ path: string; reason: string }>): Array<{ reason: string; label: string; paths: string[] }> {
  const groups = new Map<string, string[]>();
  for (const w of withheld) {
    const key = REASON[w.reason] ? w.reason : "other";
    groups.set(key, [...(groups.get(key) ?? []), w.path]);
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([reason, paths]) => ({ reason, label: withheldReason(reason), paths }));
}

/** "Shared 5 min ago · 120 files · 4 not shared" (or "Not shared yet"). */
export function mineLine(mine: TeamSnapshot | null, now: number = Date.now()): string {
  if (!mine) return "Not shared yet. Teammates can copy your files exactly, without git or a zip.";
  const parts = [`Shared ${ago(mine.createdAt, now)}`, plural(mine.fileCount, "file")];
  if (mine.withheldCount > 0) parts.push(`${mine.withheldCount} not shared`);
  return parts.join(" · ");
}

export type TeammateState = "new" | "update" | "synced" | "attention";

export interface TeammateRow {
  snapshotId: string;
  userId: string;
  name: string;
  /** "Get files" / "Sync" / "Get again". */
  action: string;
  actionLabel: string;
  state: TeammateState;
  /** "120 files · shared 5 min ago". */
  detail: string;
  /** "Up to date", "Updated since your last sync", "2 conflicts · 1 file waits for you". */
  status: string;
  conflicts: string[];
  needsConfirmation: string[];
}

export function teammateRow(s: TeammateSnapshot, now: number = Date.now()): TeammateRow {
  const name = authorName(s);
  const conflicts = s.synced?.conflicts ?? [];
  const needsConfirmation = s.synced?.needsConfirmation ?? [];
  const detail = `${plural(s.fileCount, "file")} · shared ${ago(s.createdAt, now)}`;
  const base = { snapshotId: s.snapshotId, userId: s.author.userId, name, detail, conflicts, needsConfirmation };
  if (!s.synced) {
    return { ...base, state: "new", action: "Get files", actionLabel: `Get project files from ${name}`, status: "Not in this folder yet" };
  }
  if (!s.synced.upToDate) {
    return { ...base, state: "update", action: "Sync", actionLabel: `Sync project files from ${name}`, status: `${name} updated the files since your last sync` };
  }
  if (conflicts.length > 0 || needsConfirmation.length > 0) {
    const parts: string[] = [];
    if (conflicts.length > 0) parts.push(plural(conflicts.length, "conflict"));
    if (needsConfirmation.length > 0) parts.push(`${plural(needsConfirmation.length, "file")} that can run code ${needsConfirmation.length === 1 ? "waits" : "wait"} for you`);
    return { ...base, state: "attention", action: "Review", actionLabel: `Review project files from ${name}`, status: parts.join(" · ") };
  }
  return { ...base, state: "synced", action: "Get again", actionLabel: `Get project files from ${name} again`, status: "Up to date" };
}

/**
 * The banner over an empty (or nearly empty) linked folder when a teammate shared their files
 * and this folder never got them: "Bob shared the project files." with "Get files". The newest
 * such snapshot wins.
 */
export function bannerFor(listing: ProjectFilesListing | null): { snapshotId: string; name: string; text: string } | null {
  if (!listing || listing.localFiles > NEARLY_EMPTY_FILES) return null;
  const candidate = listing.teammates.find((t) => !t.synced && t.fileCount > 0);
  if (!candidate) return null;
  const name = authorName(candidate);
  return { snapshotId: candidate.snapshotId, name, text: `${name} shared the project files.` };
}

/** The progress line of a publish or an import. */
export function progressLabel(p: Pick<SnapshotProgress, "operation" | "phase" | "done" | "total"> | null): string {
  if (!p) return "Working…";
  const of = p.total > 0 ? ` ${p.done} of ${p.total}` : "";
  switch (p.phase) {
    case "scanning":
      return "Looking through your files…";
    case "uploading":
      return p.total === 0 ? "Everything is already on the server…" : `Uploading${of} changed files…`;
    case "publishing":
      return "Sharing…";
    case "downloading":
      return `Downloading${of} files…`;
    case "writing":
      return `Copying${of} files into this folder…`;
    default:
      return "Working…";
  }
}

/** 0..100, or null while the size is not known yet. */
export function progressValue(p: Pick<SnapshotProgress, "done" | "total"> | null): number | null {
  if (!p || p.total <= 0) return null;
  return Math.round((Math.min(p.done, p.total) / p.total) * 100);
}

/** The toast after "Get files": what happened, in one line each. */
export function importResultText(summary: TeamSnapshotImportSummary, from: string): { title: string; body: string; tone: "success" | "warn" } {
  const copied = summary.applied + summary.merged;
  const parts: string[] = [];
  if (summary.already > 0) parts.push(`${summary.already} already here`);
  if (summary.deleted > 0) parts.push(`${summary.deleted} removed (deleted by ${from}, unchanged here)`);
  if (summary.merged > 0) parts.push(`${summary.merged} merged with your edits`);
  if (summary.conflicts.length > 0) parts.push(`${plural(summary.conflicts.length, "conflict")}: your version kept`);
  if (summary.needsConfirmation.length > 0) parts.push(`${plural(summary.needsConfirmation.length, "file")} that can run code ${summary.needsConfirmation.length === 1 ? "waits" : "wait"} for your review`);
  if (summary.refused.length > 0) parts.push(`${plural(summary.refused.length, "file")} not written`);
  const attention = summary.conflicts.length > 0 || summary.needsConfirmation.length > 0 || summary.refused.length > 0;
  const title = copied > 0 ? `Copied ${plural(copied, "file")} from ${from}` : summary.already > 0 && !attention ? `You already have ${from}'s files` : `Nothing copied from ${from}`;
  return { title, body: parts.join(" · "), tone: attention ? "warn" : "success" };
}

/** The toast when a teammate shares (or updates) their project files. */
export function publishedToastText(name: string, firstTime: boolean): string {
  return firstTime ? `${name} shared the project files.` : `${name} updated the project files.`;
}

/** The toast after "Share my project files". */
export function publishResultText(r: { snapshot: TeamSnapshot; uploaded: number; unchanged: number }): { title: string; body: string } {
  const s = r.snapshot;
  const parts = [r.uploaded > 0 ? `${plural(r.uploaded, "file")} uploaded` : "nothing new to upload"];
  if (r.unchanged > 0) parts.push(`${r.unchanged} unchanged`);
  if (s.withheldCount > 0) parts.push(`${s.withheldCount} not shared`);
  return { title: `Shared ${plural(s.fileCount, "project file")}`, body: parts.join(" · ") };
}

const OUTCOME: Record<string, string> = {
  applied: "copied",
  merged: "merged with your edits",
  already: "already here",
  conflict: "conflict · your version kept",
  refused: "not written",
  skipped: "can run code · waits for your review",
};

const REFUSAL: Record<string, string> = {
  exists: "a different file with this name is here",
  overlap: "your edits touch the same lines",
  modified_here: "they deleted it, you changed it",
  deleted_here: "deleted in this folder",
  claimed: "an agent is editing it right now",
  unsaved: "you have unsaved edits open",
  changed_meanwhile: "it changed while copying",
  policy: "a project policy denies it",
  not_approved: "not approved",
  unconfirmed: "could not check who is editing it",
  link: "the path goes through a link",
  sensitive: "sensitive file",
  unsafe_path: "unsafe path",
  write_failed: "could not be written",
  needs_confirmation: "can run code: review it first",
};

/** One file's result line in the results dialog. */
export function fileOutcome(f: { outcome: string; reason: string | null }): { text: string; tone: "success" | "warn" | "muted" } {
  const base = OUTCOME[f.outcome] ?? f.outcome;
  if (f.outcome === "applied" || f.outcome === "merged") return { text: base, tone: "success" };
  if (f.outcome === "already") return { text: base, tone: "muted" };
  if (f.outcome === "skipped") return { text: base, tone: "warn" };
  const why = f.reason ? REFUSAL[f.reason] : undefined;
  return { text: why && f.outcome !== "conflict" ? `${base} · ${why}` : why && f.outcome === "conflict" ? `conflict · ${why}` : base, tone: "warn" };
}

/** Files for the results dialog: what needs a decision first, then everything else by path. */
export function sortResults<T extends { path: string; outcome: string }>(files: readonly T[]): T[] {
  const rank = (o: string): number => (o === "conflict" ? 0 : o === "skipped" ? 1 : o === "refused" ? 2 : 3);
  return [...files].sort((a, b) => rank(a.outcome) - rank(b.outcome) || a.path.localeCompare(b.path));
}
