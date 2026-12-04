import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, FileDiff, Loader2 } from "lucide-react";
import type { IpcResponse, TeamChangesetFile } from "@conflux/ipc";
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
import { SkeletonRows } from "../components/ui/skeleton";
import { toast } from "../components/ui/toaster";
import { monaco } from "../editor/monacoSetup";
import { languageForPath } from "../editor/monacoModels";
import { ensureMonacoThemes, monacoThemeFor } from "../editor/monacoTheme";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { fileIconFor } from "../workbench/fileIcons";
import { useTeamStore } from "./teamStore";
import { useAccountStore } from "../account/accountStore";
import { basename, cap, cleanPath, describeChangeset, dirname, LIMITS, type SubtaskChangeset } from "./teamModel";

/**
 * A teammate's changeset (docs/plans/multi-device-agents.md, slice 7, phase 4): the files their
 * agent's run changed, each as a diff (their base → their version), how the same file stands in
 * this checkout, and "Apply to my checkout". For a conflict, "Compare" shows this checkout's file
 * next to theirs. Every text is teammate content: shown in a read-only diff, never executed.
 */
export interface ChangesDialogTarget {
  changeset: SubtaskChangeset;
  title: string;
  /** Open on the first conflicting file, comparing this checkout's version with theirs. */
  compare?: boolean;
  /** With `compare`: this conflicting file rather than the first. */
  path?: string;
}

type Data = IpcResponse<"team:getChangeset">;
type Mode = "change" | "compare";

const OP_LABEL: Record<TeamChangesetFile["op"], string> = { create: "added", modify: "modified", delete: "deleted" };

const LOCAL_LABEL: Record<TeamChangesetFile["local"], string> = {
  same_as_after: "same as theirs",
  same_as_base: "not applied",
  missing: "not in this checkout",
  differs: "different here",
  unreadable: "not a text file here",
  unsafe: "unsafe path",
};

const OUTCOME_LABEL: Record<string, string> = {
  applied: "applied",
  merged: "merged",
  already: "already here",
  conflict: "conflict",
  refused: "not applied",
  skipped: "waiting for you",
};

const REASON_LABEL: Record<string, string> = {
  overlap: "your edits touch the same lines",
  exists: "a different file with this name exists here",
  deleted_here: "deleted in this checkout",
  modified_here: "they deleted it, you changed it",
  claimed: "an agent is editing it right now",
  unsaved: "you had unsaved edits open",
  policy: "a project policy denies it",
  not_approved: "not approved",
  needs_confirmation: "can run code: confirm to apply",
  link: "the path goes through a link",
  sensitive: "sensitive file",
  unsafe_path: "unsafe path",
  sha_mismatch: "checksum mismatch",
};

/** One line under a file name: what the file is here, or what the last apply did. */
export function fileStatus(f: TeamChangesetFile): { text: string; tone: "muted" | "warn" | "success" } {
  if (f.outcome === "conflict") return { text: `conflict · ${REASON_LABEL[f.reason ?? ""] ?? "kept your version"}`, tone: "warn" };
  if (f.outcome === "refused" || f.outcome === "skipped") return { text: `${OUTCOME_LABEL[f.outcome] ?? "not applied"} · ${REASON_LABEL[f.reason ?? ""] ?? "not applied"}`, tone: "warn" };
  if (f.outcome) return { text: OUTCOME_LABEL[f.outcome] ?? f.outcome, tone: "success" };
  return { text: LOCAL_LABEL[f.local], tone: f.local === "same_as_after" ? "success" : f.local === "differs" || f.local === "unsafe" ? "warn" : "muted" };
}

export function ChangesDialog({ target, onClose }: { target: ChangesDialogTarget | null; onClose: () => void }): JSX.Element {
  const getChangeset = useTeamStore((s) => s.getChangeset);
  const applyChanges = useTeamStore((s) => s.applyChanges);
  const takeTheirsAction = useTeamStore((s) => s.takeTheirs);
  const [confirmTheirs, setConfirmTheirs] = useState(false);
  const [taking, setTaking] = useState(false);
  const workspaceId = useWorkspaceStore((s) => s.workspace?.workspaceId ?? null);
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("change");
  const [applying, setApplying] = useState(false);
  const [confirm, setConfirm] = useState<string[]>([]);
  const [localText, setLocalText] = useState<string | null>(null);
  const open = target !== null;
  const changesetId = target?.changeset.changesetId ?? null;

  const load = async (): Promise<void> => {
    if (!changesetId) return;
    setLoading(true);
    setError(null);
    const result = await getChangeset(changesetId);
    setLoading(false);
    if (result.ok) {
      setData(result.data);
      const conflict = result.data.files.find((f) => f.outcome === "conflict");
      setSelected((prev) => prev ?? (target?.compare && conflict ? (target.path && result.data.files.some((f) => f.path === target.path && f.outcome === "conflict") ? target.path : conflict.path) : (result.data.files[0]?.path ?? null)));
      if (target?.compare && conflict) setMode((m) => (m === "change" ? "compare" : m));
    } else setError(result.error);
  };

  useEffect(() => {
    setData(null);
    setSelected(null);
    setMode("change");
    setConfirm([]);
    if (open) void load();
  }, [open, changesetId]); // eslint-disable-line react-hooks/exhaustive-deps

  const file = useMemo(() => data?.files.find((f) => f.path === selected) ?? null, [data, selected]);
  const canCompare = !!file && file.local !== "missing" && file.local !== "unsafe" && file.local !== "unreadable" && file.op !== "delete";

  // "Compare" needs this checkout's file.
  useEffect(() => {
    setLocalText(null);
    if (mode !== "compare" || !file || !workspaceId || !canCompare) return;
    let cancelled = false;
    void window.conflux.workspace.readFile({ workspaceId, relativePath: file.path }).then((r) => {
      if (!cancelled) setLocalText(r.ok ? r.data.content : "");
    });
    return () => {
      cancelled = true;
    };
  }, [mode, file, workspaceId, canCompare]);

  const apply = async (confirmExecSensitive: boolean): Promise<void> => {
    if (!changesetId) return;
    setApplying(true);
    const result = await applyChanges(changesetId, confirmExecSensitive);
    setApplying(false);
    if (!result.ok) {
      toast.error("Could not apply the changes", { description: result.error });
      return;
    }
    const files = result.data.files;
    const count = (o: string): number => files.filter((f) => f.outcome === o).length;
    const written = count("applied") + count("merged");
    const conflicts = count("conflict");
    setConfirm(result.data.needsConfirmation);
    if (conflicts > 0) {
      toast.warning(`${conflicts} conflict${conflicts === 1 ? "" : "s"}: your version was kept`, { description: "Select a file marked conflict and choose Compare." });
    } else if (result.data.needsConfirmation.length === 0) {
      toast.success(written > 0 ? `Applied ${written} file${written === 1 ? "" : "s"} to your checkout` : "Your checkout already has these changes");
    }
    await load();
  };

  // "Take theirs": the teammate's saved version replaces this checkout's file (confirmed first).
  const takeTheirs = async (path: string, execSensitive: boolean): Promise<void> => {
    if (!changesetId) return;
    setTaking(true);
    const result = await takeTheirsAction(changesetId, path, execSensitive);
    setTaking(false);
    if (!result.ok) {
      toast.error("Could not use their version", { description: result.error });
      return;
    }
    if (result.data.outcome === "applied") toast.success(`${basename(path)} now has their version`);
    await load();
  };

  const changeset = data?.changeset ?? null;
  const withheld = changeset?.withheld ?? [];
  // The latest state once loaded (an apply changes it), else what the row showed.
  const status = changeset && target ? { ...describeChangeset(changeset, me), by: target.changeset.by } : target?.changeset;

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="xl" aria-describedby="team-changes-desc" data-testid="team-changes-dialog" className="h-[min(640px,calc(100vh-48px))]">
        <DialogHeader>
          <DialogTitle className="truncate">Changes from {status?.by ?? "a teammate's agent"}</DialogTitle>
          <DialogDescription id="team-changes-desc" className="truncate">
            “{cap(target?.title, LIMITS.title)}” · {status?.text ?? ""}
            {status?.kind === "partial" ? " · work in progress they handed off" : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 gap-0 p-0">
          {loading && !data ? (
            <div className="w-full p-3" role="status" aria-label="Loading changes" data-testid="team-changes-loading">
              <SkeletonRows rows={6} />
            </div>
          ) : error && !data ? (
            <EmptyState
              tone="danger"
              compact
              className="w-full"
              data-testid="team-changes-error"
              title="Could not load the changes."
              description={error}
              action={
                <Button size="sm" onClick={() => void load()}>
                  Retry
                </Button>
              }
            />
          ) : data && data.files.length === 0 ? (
            <EmptyState compact className="w-full" data-testid="team-changes-empty" title="No files were shared." description="Their device kept every changed file to itself (listed below, if any)." />
          ) : data ? (
            <>
              <div className="flex w-[300px] shrink-0 flex-col overflow-y-auto border-r border-border py-1" role="listbox" aria-label="Changed files" data-testid="team-changes-files">
                {data.files.map((f) => {
                  const st = fileStatus(f);
                  const spec = fileIconFor(basename(f.path));
                  const Icon = spec.icon;
                  const active = f.path === selected;
                  return (
                    <button
                      key={f.path}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`team-changes-file-${f.path}`}
                      data-outcome={f.outcome ?? ""}
                      data-local={f.local}
                      onClick={() => {
                        setSelected(f.path);
                        if (f.outcome !== "conflict") setMode("change");
                      }}
                      className={cn(
                        "flex w-full min-w-0 flex-col px-2 py-1 text-left hover:bg-surface-hover focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--border-focus)]",
                        active && "bg-surface-selected",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 text-[13px]">
                        <Icon className={cn("size-4 shrink-0", spec.className)} aria-hidden="true" strokeWidth={1.75} />
                        <span className="min-w-0 truncate text-fg">{basename(f.path)}</span>
                        <span className="min-w-0 flex-1 truncate text-[12px] text-fg-muted">{dirname(f.path)}</span>
                        <span className="shrink-0 text-[11px] text-fg-subtle">{OP_LABEL[f.op]}</span>
                      </span>
                      <span className={cn("truncate pl-[22px] text-[12px]", st.tone === "warn" ? "text-warn" : st.tone === "success" ? "text-success" : "text-fg-muted")}>
                        {f.exec_sensitive ? "can run code · " : ""}
                        {st.text}
                      </span>
                    </button>
                  );
                })}
                {withheld.length > 0 ? (
                  <div className="mt-2 border-t border-border px-2 pt-2 text-[12px] text-fg-muted" data-testid="team-changes-withheld">
                    <div className="mb-1 text-fg">Not shared by their device</div>
                    {withheld.map((w) => (
                      <div key={w.path} className="truncate" title={`${w.path} · ${w.reason.replace(/_/g, " ")}`}>
                        {cleanPath(w.path) ?? "file"} · {w.reason.replace(/_/g, " ")}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-1 flex-col">
                {file ? (
                  <>
                    <div className="flex h-[30px] shrink-0 items-center gap-2 border-b border-border px-2 text-[12px]">
                      <span className="min-w-0 flex-1 truncate text-fg-muted" data-testid="team-changes-diff-label">
                        {mode === "compare" ? `Your file ↔ theirs · ${file.path}` : `${file.op === "create" ? "New file" : file.op === "delete" ? "Deleted" : "Their change"} · ${file.path}`}
                      </span>
                      <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Diff">
                        <Button size="xs" variant={mode === "change" ? "secondary" : "ghost"} aria-pressed={mode === "change"} onClick={() => setMode("change")} data-testid="team-changes-mode-change">
                          Their change
                        </Button>
                        <Button
                          size="xs"
                          variant={mode === "compare" ? "secondary" : "ghost"}
                          aria-pressed={mode === "compare"}
                          disabled={!canCompare}
                          onClick={() => setMode("compare")}
                          data-testid="team-changes-compare"
                        >
                          Compare
                        </Button>
                        {file.outcome === "conflict" && file.has_incoming ? (
                          <Button size="xs" variant="outline" loading={taking} onClick={() => setConfirmTheirs(true)} data-testid="team-changes-take-theirs">
                            Take theirs
                          </Button>
                        ) : null}
                      </div>
                      <AlertDialog open={confirmTheirs} onOpenChange={setConfirmTheirs}>
                        <AlertDialogContent data-testid="team-changes-take-theirs-confirm">
                          <AlertDialogTitle>Replace your {basename(file.path)} with their version?</AlertDialogTitle>
                          <AlertDialogDescription>
                            Your file in this checkout is overwritten with the teammate's version shown on the right. Your own changes to it are
                            lost unless you saved them elsewhere.
                            {file.exec_sensitive ? " This file can run code on this device: only continue if you trust the change." : ""}
                          </AlertDialogDescription>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction destructive onClick={() => void takeTheirs(file.path, file.exec_sensitive)}>
                              {file.exec_sensitive ? "Use their version (can run code)" : "Use their version"}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                    {mode === "compare" && localText === null ? (
                      <div className="flex flex-1 items-center justify-center text-fg-muted" role="status">
                        <Loader2 className="mr-2 size-4 animate-spin-slow" aria-hidden="true" /> Reading your file…
                      </div>
                    ) : (
                      <DiffView
                        path={file.path}
                        original={mode === "compare" ? (localText ?? "") : (file.base_text ?? "")}
                        modified={file.after_text ?? ""}
                        testId={mode === "compare" ? "team-changes-compare-view" : "team-changes-diff"}
                      />
                    )}
                  </>
                ) : (
                  <div className="flex flex-1 items-center justify-center text-fg-muted">
                    <FileDiff className="mr-2 size-4" aria-hidden="true" /> Select a file
                  </div>
                )}
              </div>
            </>
          ) : null}
        </DialogBody>
        {confirm.length > 0 ? (
          <div role="alert" className="flex items-start gap-2 border-t border-border bg-warn-bg px-4 py-2 text-[12px] text-fg" data-testid="team-changes-confirm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              These files can run code on this device and were not applied: {confirm.join(", ")}. Review them, then apply them too if you trust the change.
            </span>
            <Button size="xs" variant="outline" loading={applying} onClick={() => void apply(true)} data-testid="team-changes-confirm-apply">
              Apply these files too
            </Button>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            type="button"
            variant="primary"
            loading={applying}
            disabled={!data || data.files.length === 0 || !!changeset?.expired}
            onClick={() => void apply(false)}
            data-testid="team-changes-apply"
          >
            Apply to my checkout
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A read-only Monaco diff (VS Code's), following the workbench theme. */
export function DiffView({ path, original, modified, testId }: { path: string; original: string; modified: string; testId: string }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const resolvedTheme = useWorkbenchStore((s) => s.resolvedTheme);
  useEffect(() => {
    if (!ref.current) return;
    ensureMonacoThemes();
    const language = languageForPath(path);
    const left = monaco.editor.createModel(original, language);
    const right = monaco.editor.createModel(modified, language);
    const editor = monaco.editor.createDiffEditor(ref.current, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: "Consolas, 'Courier New', monospace",
      scrollBeyondLastLine: false,
      theme: monacoThemeFor(useWorkbenchStore.getState().resolvedTheme),
    });
    editor.setModel({ original: left, modified: right });
    return () => {
      editor.dispose();
      left.dispose();
      right.dispose();
    };
  }, [path, original, modified]);
  useEffect(() => {
    monaco.editor.setTheme(monacoThemeFor(resolvedTheme));
  }, [resolvedTheme]);
  return <div ref={ref} className="min-h-0 flex-1" data-testid={testId} />;
}
