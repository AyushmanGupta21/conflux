import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Download, FolderSync, Loader2, RefreshCw, Share2, ShieldAlert } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Progress } from "../components/ui/progress";
import { SkeletonRows } from "../components/ui/skeleton";
import { toast } from "../components/ui/toaster";
import { useMotionStore } from "../motion/useMotionStore";
import { useProjectFiles } from "./projectFilesStore";
import { ProjectFilesDialog } from "./ProjectFilesDialog";
import { getFiles } from "./projectFilesFeed";
import {
  bannerFor,
  groupWithheld,
  mineLine,
  progressLabel,
  progressValue,
  publishResultText,
  teammateRow,
  type TeammateRow,
} from "./projectFilesModel";

/**
 * The Team view's "Project files" section (docs/plans/multi-device-agents.md, "Project
 * snapshots"): share this folder's files, see what each teammate shared, and copy theirs into
 * this folder exactly ("Get files"). An empty folder gets a banner when a teammate's files are
 * there. Conflicts and files that can run code open the results dialog. Teammate names and paths
 * are rendered as text.
 */
export function ProjectFilesSection(): JSX.Element {
  const listing = useProjectFiles((s) => s.listing);
  const loading = useProjectFiles((s) => s.loading);
  const error = useProjectFiles((s) => s.error);
  const publishing = useProjectFiles((s) => s.publishing);
  const importing = useProjectFiles((s) => s.importing);
  const progress = useProjectFiles((s) => s.progress);
  const reduced = useMotionStore((s) => s.isReducedMotion);
  const [open, setOpen] = useState(true);
  const [showWithheld, setShowWithheld] = useState(false);
  const busy = publishing || importing !== null;
  const banner = bannerFor(listing);
  const rows = useMemo(() => (listing?.teammates ?? []).map((t) => teammateRow(t)), [listing]);
  const mine = listing?.mine ?? null;
  const withheld = useMemo(() => groupWithheld(mine?.withheld ?? []), [mine]);
  // Shown again: teammates may have shared since (realtime also refreshes it).
  useEffect(() => {
    void useProjectFiles.getState().load();
  }, []);

  const share = async (): Promise<void> => {
    const result = await useProjectFiles.getState().publish();
    if (!result.ok) {
      toast.error("Could not share your project files", { description: result.error });
      return;
    }
    const text = publishResultText(result.data);
    toast.success(text.title, { description: text.body });
  };

  return (
    <section aria-labelledby="project-files-heading" className="shrink-0 border-b border-border" data-testid="project-files">
      <h3 id="project-files-heading" className="group relative m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="project-files-body"
          onClick={() => setOpen((o) => !o)}
          className="flex h-[22px] w-full items-center gap-1 px-1 text-[11px] font-semibold uppercase tracking-wide text-fg-muted hover:text-fg focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]"
          data-testid="project-files-toggle"
        >
          <ChevronRight aria-hidden="true" className={cn("size-4 shrink-0", !reduced && "transition-transform duration-[var(--duration-fast)]", open && "rotate-90")} />
          Project files
          {busy ? <Loader2 aria-hidden="true" className={cn("ml-auto mr-6 size-3.5", !reduced && "animate-spin-slow")} /> : null}
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Refresh project files"
          className="absolute right-1 top-0"
          disabled={loading || busy}
          onClick={() => void useProjectFiles.getState().load()}
          data-testid="project-files-refresh"
        >
          <RefreshCw aria-hidden="true" className={cn(loading && !reduced && "animate-spin-slow")} />
        </Button>
      </h3>
      {open ? (
        <div id="project-files-body" className="flex flex-col gap-2 px-3 pb-2 pt-1 text-[12px] leading-[1.4]">
          {banner ? (
            <div role="status" className="flex items-center gap-2 rounded-[5px] border border-border bg-surface-raised px-2 py-1.5" data-testid="project-files-banner">
              <Download aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 text-fg">{banner.text}</span>
              <Button
                size="xs"
                variant="primary"
                disabled={busy}
                loading={importing === banner.snapshotId}
                onClick={() => void getFiles(banner.snapshotId, banner.name)}
                data-testid="project-files-banner-get"
                aria-label={`Get project files from ${banner.name}`}
              >
                Get files
              </Button>
            </div>
          ) : null}

          {busy ? (
            <div role="status" aria-live="polite" data-testid="project-files-progress">
              <div className="mb-1 text-fg-muted">{progressLabel(progress)}</div>
              <Progress value={progressValue(progress)} aria-label={progressLabel(progress)} />
            </div>
          ) : null}

          {error ? (
            <div role="alert" className="flex items-center gap-2 text-danger" data-testid="project-files-error">
              <span className="min-w-0 flex-1">Could not load the project files: {error}</span>
              <Button size="xs" variant="ghost" onClick={() => void useProjectFiles.getState().load()} data-testid="project-files-retry">
                <RefreshCw aria-hidden="true" /> Retry
              </Button>
            </div>
          ) : null}

          {!listing && loading ? (
            <div role="status" aria-label="Loading project files" data-testid="project-files-loading">
              <SkeletonRows rows={2} />
            </div>
          ) : null}

          {listing ? (
            <>
              <div data-testid="project-files-mine">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 text-fg">Your files</span>
                  <Button size="xs" variant="outline" disabled={busy} loading={publishing} onClick={() => void share()} data-testid="project-files-share">
                    <Share2 aria-hidden="true" /> {mine ? "Update shared files" : "Share my project files"}
                  </Button>
                </div>
                <p className="m-0 mt-0.5 text-fg-muted" data-testid="project-files-mine-line">
                  {mineLine(mine)}
                </p>
                {withheld.length > 0 ? (
                  <div className="mt-0.5">
                    <button
                      type="button"
                      aria-expanded={showWithheld}
                      onClick={() => setShowWithheld((s) => !s)}
                      className="text-fg-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--border-focus)]"
                      data-testid="project-files-withheld-toggle"
                    >
                      {showWithheld ? "Hide what was not shared" : "What was not shared?"}
                    </button>
                    {showWithheld ? (
                      <ul className="m-0 mt-1 list-none p-0" data-testid="project-files-withheld">
                        {withheld.map((g) => (
                          <li key={g.reason} className="mb-1">
                            <div className="text-fg">{g.label}</div>
                            <div className="truncate text-fg-muted" title={g.paths.join(", ")}>
                              {g.paths.slice(0, 6).join(", ")}
                              {g.paths.length > 6 ? `, +${g.paths.length - 6} more` : ""}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {rows.length === 0 ? (
                <p className="m-0 text-fg-muted" data-testid="project-files-empty">
                  No teammate has shared their project files yet. When one does, you can copy them here exactly.
                </p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0" aria-label="Teammates' project files" data-testid="project-files-teammates">
                  {rows.map((row) => (
                    <TeammateItem key={row.snapshotId} row={row} busy={busy} importing={importing === row.snapshotId} />
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </div>
      ) : null}
      <ProjectFilesDialog />
    </section>
  );
}

function TeammateItem({ row, busy, importing }: { row: TeammateRow; busy: boolean; importing: boolean }): JSX.Element {
  const review = row.state === "attention";
  return (
    <li className="flex items-start gap-2" data-testid={`project-files-teammate-${row.userId}`} data-state={row.state}>
      {review ? <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" /> : <FolderSync aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-muted" />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-fg">{row.name}</div>
        <div className="truncate text-fg-muted">{row.detail}</div>
        <div className={cn("truncate", review ? "text-warn" : row.state === "synced" ? "text-success" : "text-fg-muted")} data-testid={`project-files-status-${row.userId}`}>
          {row.status}
        </div>
      </div>
      <Button
        size="xs"
        variant={row.state === "new" || row.state === "update" ? "primary" : "ghost"}
        disabled={busy}
        loading={importing}
        aria-label={row.actionLabel}
        onClick={() => (review ? useProjectFiles.getState().openDialog(row.snapshotId) : void getFiles(row.snapshotId, row.name))}
        data-testid={`project-files-get-${row.userId}`}
      >
        {row.action}
      </Button>
    </li>
  );
}
