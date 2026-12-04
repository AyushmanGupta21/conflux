import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileDiff, Loader2 } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { EmptyState } from "../components/ui/empty-state";
import { toast } from "../components/ui/toaster";
import { fileIconFor } from "../workbench/fileIcons";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { DiffView } from "./ChangesDialog";
import { basename, dirname } from "./teamModel";
import { useProjectFiles } from "./projectFilesStore";
import { authorName, fileOutcome, groupWithheld, sortResults } from "./projectFilesModel";
import { getFiles } from "./projectFilesFeed";

interface Row {
  path: string;
  outcome: string;
  reason: string | null;
  execSensitive: boolean;
}

/**
 * What "Get files" did with a teammate's project files: conflicts first (Compare: your file next
 * to theirs; Take theirs; Keep mine), then files that can run code waiting for a review (their
 * text shown read-only; "Write these files too"), then everything else. Teammate content is shown
 * in a read-only diff, never run.
 */
export function ProjectFilesDialog(): JSX.Element {
  const snapshotId = useProjectFiles((s) => s.dialog);
  const listing = useProjectFiles((s) => s.listing);
  const lastImport = useProjectFiles((s) => s.lastImport);
  const importing = useProjectFiles((s) => s.importing);
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const open = snapshotId !== null;
  const teammate = listing?.teammates.find((t) => t.snapshotId === snapshotId) ?? null;
  const fromImport = lastImport && lastImport.snapshotId === snapshotId ? lastImport : null;
  const name = fromImport ? authorName(fromImport.from) : teammate ? authorName(teammate) : "your teammate";

  // This window's import has every file; otherwise what the folder's record still asks about.
  const rows: Row[] = useMemo(() => {
    if (fromImport) return sortResults(fromImport.files);
    const synced = teammate?.synced;
    if (!synced) return [];
    return [
      ...synced.conflicts.map((path) => ({ path, outcome: "conflict", reason: null, execSensitive: false })),
      ...synced.needsConfirmation.map((path) => ({ path, outcome: "skipped", reason: "needs_confirmation", execSensitive: true })),
    ];
  }, [fromImport, teammate]);
  const waiting = rows.filter((r) => r.outcome === "skipped");
  const withheld = groupWithheld(fromImport?.withheld ?? teammate?.withheld ?? []);

  const [selected, setSelected] = useState<string | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [theirs, setTheirs] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmTheirs, setConfirmTheirs] = useState(false);
  const [acting, setActing] = useState(false);
  const file = rows.find((r) => r.path === selected) ?? null;
  const reviewable = !!file && (file.outcome === "conflict" || file.outcome === "skipped");

  useEffect(() => {
    if (!open) return;
    setSelected((prev) => (prev && rows.some((r) => r.path === prev) ? prev : (rows.find((r) => r.outcome === "conflict" || r.outcome === "skipped")?.path ?? rows[0]?.path ?? null)));
  }, [open, rows]);

  // Compare: this folder's file and their kept version.
  useEffect(() => {
    setMine(null);
    setTheirs(null);
    setLoadError(null);
    if (!open || !file || !reviewable || !snapshotId || !workspaceId) return;
    let cancelled = false;
    void (async () => {
      const [local, kept] = await Promise.all([
        window.conflux.workspace.readFile({ workspaceId, relativePath: file.path }).catch(() => null),
        useProjectFiles.getState().theirs(snapshotId, file.path),
      ]);
      if (cancelled) return;
      setMine(local && local.ok ? local.data.content : "");
      if (kept.ok) setTheirs(kept.data.theirs);
      else setLoadError(kept.error);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, file, reviewable, snapshotId, workspaceId]);

  const close = (): void => useProjectFiles.getState().openDialog(null);

  const take = async (): Promise<void> => {
    if (!file || !snapshotId) return;
    setActing(true);
    const result = await useProjectFiles.getState().takeTheirs(snapshotId, file.path, file.execSensitive);
    setActing(false);
    if (!result.ok) toast.error("Could not use their version", { description: result.error });
    else if (result.data.outcome === "applied") toast.success(`${basename(file.path)} now has ${name}'s version`);
  };

  const keep = async (): Promise<void> => {
    if (!file || !snapshotId) return;
    setActing(true);
    const result = await useProjectFiles.getState().keepMine(snapshotId, file.path);
    setActing(false);
    if (!result.ok) toast.error("Could not keep your version", { description: result.error });
    else toast.success(`Kept your ${basename(file.path)}`);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent size="xl" aria-describedby="project-files-dialog-desc" data-testid="project-files-dialog" className="h-[min(640px,calc(100vh-48px))]">
        <DialogHeader>
          <DialogTitle className="truncate">Project files from {name}</DialogTitle>
          <DialogDescription id="project-files-dialog-desc">
            Copied exactly as {name} shared them. Files that differ here kept your version; files that can run code wait for your review.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 gap-0 p-0">
          {rows.length === 0 ? (
            <EmptyState compact className="w-full" data-testid="project-files-dialog-empty" title="Nothing needs your attention." description={`Every file from ${name} is in this folder.`} />
          ) : (
            <>
              <div className="flex w-[300px] shrink-0 flex-col overflow-y-auto border-r border-border py-1" role="listbox" aria-label="Files" data-testid="project-files-dialog-files">
                {rows.map((r) => {
                  const st = fileOutcome(r);
                  const spec = fileIconFor(basename(r.path));
                  const Icon = spec.icon;
                  const active = r.path === selected;
                  return (
                    <button
                      key={r.path}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`project-files-file-${r.path}`}
                      data-outcome={r.outcome}
                      onClick={() => setSelected(r.path)}
                      className={cn(
                        "flex w-full min-w-0 flex-col px-2 py-1 text-left hover:bg-surface-hover focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]",
                        active && "bg-surface-selected",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-[13px]">
                        <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" strokeWidth={1.75} />
                        <span className="min-w-0 truncate text-fg">{basename(r.path)}</span>
                        <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{dirname(r.path)}</span>
                      </span>
                      <span className={cn("truncate pl-[22px] text-[12px]", st.tone === "warn" ? "text-warn" : st.tone === "success" ? "text-success" : "text-fg-muted")}>
                        {st.text}
                      </span>
                    </button>
                  );
                })}
                {withheld.length > 0 ? (
                  <div className="mt-2 border-t border-border px-2 pt-2 text-[12px] text-fg-muted" data-testid="project-files-dialog-withheld">
                    <div className="mb-1 text-fg">Not shared by {name}'s device</div>
                    {withheld.map((g) => (
                      <div key={g.reason} className="truncate" title={g.paths.join(", ")}>
                        {g.label}: {g.paths.slice(0, 4).join(", ")}
                        {g.paths.length > 4 ? ` +${g.paths.length - 4}` : ""}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                {file && reviewable ? (
                  <>
                    <div className="flex h-[30px] shrink-0 items-center gap-2 border-b border-border px-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate text-fg-muted" data-testid="project-files-diff-label">
                        {file.outcome === "skipped" ? `Their ${file.path} (can run code on this device)` : `Your file ↔ ${name}'s · ${file.path}`}
                      </span>
                      {file.outcome === "conflict" ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <Button size="xs" variant="ghost" disabled={acting || theirs === null} onClick={() => void keep()} data-testid="project-files-keep-mine">
                            Keep mine
                          </Button>
                          <Button size="xs" variant="outline" disabled={acting || theirs === null} loading={acting} onClick={() => setConfirmTheirs(true)} data-testid="project-files-take-theirs">
                            Take theirs
                          </Button>
                        </div>
                      ) : null}
                    </div>
                    {loadError ? (
                      <EmptyState tone="danger" compact className="w-full" data-testid="project-files-diff-error" title="Their version could not be shown." description={loadError} />
                    ) : mine === null || theirs === null ? (
                      <div className="flex flex-1 items-center justify-center text-fg-muted" role="status">
                        <Loader2 className="mr-2 size-4 animate-spin-slow" aria-hidden="true" /> Reading the files…
                      </div>
                    ) : (
                      <DiffView path={file.path} original={mine} modified={theirs} testId="project-files-compare" />
                    )}
                    <AlertDialog open={confirmTheirs} onOpenChange={setConfirmTheirs}>
                      <AlertDialogContent data-testid="project-files-take-theirs-confirm">
                        <AlertDialogTitle>Replace your {basename(file.path)} with {name}'s version?</AlertDialogTitle>
                        <AlertDialogDescription>
                          Your file in this folder is overwritten with the version shown on the right. Your own changes to it are lost unless you saved them
                          elsewhere.
                          {file.execSensitive ? " This file can run code on this device: only continue if you trust it." : ""}
                        </AlertDialogDescription>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Cancel</AlertDialogCancel>
                          <AlertDialogAction destructive onClick={() => void take()}>
                            Use their version
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </>
                ) : (
                  <div className="flex flex-1 items-center justify-center text-fg-muted">
                    <FileDiff className="mr-2 size-4" aria-hidden="true" /> {file ? "Nothing to decide for this file." : "Select a file"}
                  </div>
                )}
              </div>
            </>
          )}
        </DialogBody>
        {waiting.length > 0 && snapshotId ? (
          <div role="alert" className="flex items-start gap-2 border-t border-border bg-warn-bg px-4 py-2 text-[12px] text-fg" data-testid="project-files-confirm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              These files can run code on this device and were not written: {waiting.map((w) => w.path).join(", ")}. Review them, then write them too if you
              trust them.
            </span>
            <Button size="xs" variant="outline" loading={importing === snapshotId} disabled={importing !== null} onClick={() => void getFiles(snapshotId, name, true)} data-testid="project-files-confirm-write">
              Write these files too
            </Button>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close} data-testid="project-files-dialog-close">
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
