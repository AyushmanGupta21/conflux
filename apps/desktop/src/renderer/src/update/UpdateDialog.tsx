import * as React from "react";
import { useEffect, useRef } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Bot,
  CheckCircle2,
  Clock,
  GitBranch,
  Info,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  FlaskConical,
  type LucideIcon,
} from "lucide-react";
import type { RestartBlocker, UpdateChannel, UpdateMode, UpdateState } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Progress } from "../components/ui/progress";
import { FieldError } from "../components/ui/input";
import { SkeletonLines } from "../components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { toast } from "../components/ui/toaster";
import { useUpdateStore } from "./updateStore";

const MODES: Array<{ id: UpdateMode; label: string; hint: string }> = [
  { id: "automatic", label: "Automatic", hint: "Download updates in the background; you choose when to restart." },
  { id: "ask", label: "Ask first", hint: "Tell me when an update is available before downloading it." },
  { id: "manual", label: "Manual", hint: "Only check when I ask." },
];

const CHANNELS: Record<UpdateChannel, { label: string; hint: string }> = {
  stable: { label: "Stable", hint: "Signed, reviewed releases." },
  beta: { label: "Beta", hint: "Early releases for feedback; may have rough edges." },
  nightly: { label: "Nightly", hint: "Daily development builds. Not for production work." },
};

const BLOCKER_ICON: Record<RestartBlocker["kind"], LucideIcon> = {
  agent_run: Bot,
  git_operation: GitBranch,
  verification: FlaskConical,
};

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(ms: number | null): string {
  if (!ms) return "never";
  return new Date(ms).toLocaleString();
}

/**
 * Software update dialog (TASK-DESKTOP-023..026). Shows where the update pipeline is,
 * the release notes (plain text only — they come from the release host), and the
 * restart choice. Restart is refused while agents, Git or verification are busy.
 */
export function UpdateDialog(): JSX.Element {
  const { state, error, busy, lastBlockers, dialogOpen, setDialogOpen, check, download, restart, cancelRestart, updateSettings } =
    useUpdateStore();

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent size="md" data-testid="update-dialog" aria-describedby="update-dialog-desc">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ArrowDownToLine className="size-4 text-primary" aria-hidden="true" /> Software update
          </DialogTitle>
          <DialogDescription id="update-dialog-desc">
            {state ? (
              <>
                You are running CONFLUX <span className="font-mono text-fg">{state.currentVersion}</span> on the{" "}
                {CHANNELS[state.settings.channel].label.toLowerCase()} channel.
              </>
            ) : (
              "Loading update status…"
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-5">
          {!state ? (
            error ? <FieldError>{error}</FieldError> : <SkeletonLines lines={4} />
          ) : (
            <>
              <UpdateStatusSection
                state={state}
                busy={busy}
                lastBlockers={lastBlockers}
                onCheck={() => void check()}
                onDownload={() => void download()}
                onRestart={async (whenIdle) => {
                  const accepted = await restart(whenIdle);
                  if (accepted && whenIdle) toast.info("CONFLUX will restart when current work finishes");
                }}
                onCancelRestart={() => void cancelRestart()}
              />
              {error ? <FieldError data-testid="update-error">{error}</FieldError> : null}
              <UpdatePreferences state={state} disabled={busy === "settings"} onChange={(patch) => void updateSettings(patch)} />
            </>
          )}
        </DialogBody>

        <DialogFooter>
          <Button variant="secondary" onClick={() => setDialogOpen(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UpdateStatusSection({
  state,
  busy,
  lastBlockers,
  onCheck,
  onDownload,
  onRestart,
  onCancelRestart,
}: {
  state: UpdateState;
  busy: string | null;
  lastBlockers: RestartBlocker[];
  onCheck: () => void;
  onDownload: () => void;
  onRestart: (whenIdle: boolean) => void | Promise<void>;
  onCancelRestart: () => void;
}): JSX.Element {
  const panel = "flex flex-col gap-3 rounded-md border border-border-subtle bg-surface-raised p-3";

  if (state.phase === "unsupported") {
    return (
      <section className={panel} data-testid="update-status" data-phase="unsupported">
        <p className="flex items-start gap-2 text-sm text-fg">
          <Info className="mt-0.5 size-4 shrink-0 text-fg-muted" aria-hidden="true" />
          <span data-testid="update-unsupported-reason">{state.unsupportedReason ?? "Updates are not available for this build."}</span>
        </p>
      </section>
    );
  }

  if (state.phase === "checking") {
    return (
      <section className={panel} data-testid="update-status" data-phase="checking" aria-live="polite">
        <p className="flex items-center gap-2 text-sm text-fg">
          <RefreshCw className="size-4 animate-spin-slow text-primary" aria-hidden="true" /> Checking for updates…
        </p>
        <Progress indeterminate aria-label="Checking for updates" />
      </section>
    );
  }

  if (state.phase === "available") {
    return (
      <section className={panel} data-testid="update-status" data-phase="available">
        <div className="flex items-center gap-2">
          <ArrowDownToLine className="size-4 text-primary" aria-hidden="true" />
          <span className="text-sm font-medium text-fg">
            Version <span className="font-mono">{state.availableVersion}</span> is available
          </span>
          {state.releaseDate ? (
            <span className="ml-auto text-xs text-fg-subtle">{new Date(state.releaseDate).toLocaleDateString()}</span>
          ) : null}
        </div>
        <ReleaseNotes notes={state.releaseNotes} />
        <div className="flex justify-end">
          <Button variant="primary" onClick={onDownload} loading={busy === "download"} data-testid="update-download-btn">
            <ArrowDownToLine /> Download update
          </Button>
        </div>
      </section>
    );
  }

  if (state.phase === "downloading") {
    const p = state.progress;
    return (
      <section className={panel} data-testid="update-status" data-phase="downloading" aria-live="polite">
        <div className="flex items-center gap-2 text-sm text-fg">
          <ArrowDownToLine className="size-4 text-primary" aria-hidden="true" />
          Downloading <span className="font-mono">{state.availableVersion}</span>
          <span className="ml-auto tabular-nums text-fg-muted">{Math.round(p?.percent ?? 0)}%</span>
        </div>
        <Progress value={p?.percent ?? 0} aria-label="Update download progress" />
        <p className="text-xs text-fg-subtle">
          {p && p.total > 0 ? `${formatBytes(p.transferred)} of ${formatBytes(p.total)}` : "Starting download…"}
          {p && p.bytesPerSecond > 0 ? ` · ${formatBytes(p.bytesPerSecond)}/s` : ""}
        </p>
      </section>
    );
  }

  if (state.phase === "downloaded") {
    const blockers = state.blockers.length > 0 ? state.blockers : lastBlockers;
    const blocked = state.blockers.length > 0;
    return (
      <section className={panel} data-testid="update-status" data-phase="downloaded">
        <div className="flex items-center gap-2 text-sm font-medium text-fg">
          <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
          Version <span className="font-mono">{state.availableVersion}</span> is ready to install
        </div>
        <p className="flex items-center gap-1.5 text-xs text-fg-muted">
          <ShieldCheck className="size-3.5 text-success" aria-hidden="true" />
          Publisher signature and checksum verified.
        </p>
        <ReleaseNotes notes={state.releaseNotes} />
        {blocked ? (
          <div className="flex flex-col gap-1.5 rounded-sm border border-warn/40 bg-warn/10 p-2" role="status" data-testid="update-blockers">
            <span className="flex items-center gap-1.5 text-xs font-medium text-fg">
              <AlertTriangle className="size-3.5 text-warn" aria-hidden="true" /> Restarting now would interrupt:
            </span>
            <ul className="flex flex-col gap-1 pl-5">
              {blockers.map((b) => {
                const Icon = BLOCKER_ICON[b.kind];
                return (
                  <li key={b.kind} className="flex items-center gap-1.5 text-xs text-fg-muted">
                    <Icon className="size-3.5" aria-hidden="true" /> {b.label} ({b.count})
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {state.restartPending ? (
          <div className="flex items-center gap-2 text-xs text-fg-muted" role="status" data-testid="update-restart-pending">
            <Clock className="size-3.5 text-primary" aria-hidden="true" />
            CONFLUX will restart as soon as current work finishes.
            <Button variant="ghost" size="xs" className="ml-auto" onClick={onCancelRestart} data-testid="update-cancel-restart-btn">
              Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            {blocked ? (
              <Button variant="secondary" onClick={() => void onRestart(true)} loading={busy === "restart"} data-testid="update-restart-idle-btn">
                <Clock /> Restart when idle
              </Button>
            ) : null}
            <Button
              variant="primary"
              onClick={() => void onRestart(false)}
              disabled={blocked}
              loading={busy === "restart" && !blocked}
              data-testid="update-restart-btn"
            >
              <RotateCcw /> Restart and update
            </Button>
          </div>
        )}
        <p className="text-xs text-fg-subtle">If you quit CONFLUX instead, the update installs on the way out.</p>
      </section>
    );
  }

  if (state.phase === "error") {
    const canRetryDownload = state.availableVersion !== null;
    return (
      <section className={cn(panel, "border-danger/40")} data-testid="update-status" data-phase="error" role="alert">
        <p className="flex items-start gap-2 text-sm text-fg">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
          <span data-testid="update-error-message">{state.error?.message ?? "The update failed."}</span>
        </p>
        <div className="flex justify-end">
          <Button
            variant="secondary"
            onClick={canRetryDownload ? onDownload : onCheck}
            loading={busy === "download" || busy === "check"}
            data-testid="update-retry-btn"
          >
            <RefreshCw /> Try again
          </Button>
        </div>
      </section>
    );
  }

  // idle / not-available
  return (
    <section className={panel} data-testid="update-status" data-phase={state.phase}>
      <p className="flex items-center gap-2 text-sm text-fg">
        <CheckCircle2 className={cn("size-4", state.phase === "not-available" ? "text-success" : "text-fg-subtle")} aria-hidden="true" />
        {state.phase === "not-available" ? "CONFLUX is up to date." : "No update check has run yet."}
      </p>
      <div className="flex items-center gap-2">
        <span className="text-xs text-fg-subtle">Last checked: {formatTime(state.lastCheckedAt)}</span>
        <Button variant="secondary" size="sm" className="ml-auto" onClick={onCheck} loading={busy === "check"} data-testid="update-check-btn">
          <RefreshCw /> Check now
        </Button>
      </div>
    </section>
  );
}

function ReleaseNotes({ notes }: { notes: string | null }): JSX.Element | null {
  if (!notes) return null;
  return (
    <div
      className="max-h-40 overflow-auto whitespace-pre-wrap rounded-sm bg-surface-sunken p-2 text-xs text-fg-muted"
      data-testid="update-release-notes"
      tabIndex={0}
      aria-label="Release notes"
    >
      {notes}
    </div>
  );
}

function UpdatePreferences({
  state,
  disabled,
  onChange,
}: {
  state: UpdateState;
  disabled: boolean;
  onChange: (patch: { mode?: UpdateMode; channel?: UpdateChannel }) => void;
}): JSX.Element {
  const managed = state.policy.enforcedMode !== null;
  const channelLocked = state.phase === "downloading" || state.phase === "downloaded";
  return (
    <section className="flex flex-col gap-3" aria-labelledby="update-prefs-label">
      <div className="flex items-center gap-2">
        <span id="update-prefs-label" className="text-label">
          Preferences
        </span>
        {managed ? (
          <Badge tone="outline" className="ml-auto" data-testid="update-managed-badge">
            Managed by your organization
          </Badge>
        ) : null}
      </div>
      <div className="flex flex-col gap-1" role="radiogroup" aria-label="Update mode">
        {MODES.map((m) => {
          const selected = state.settings.mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled || managed}
              onClick={() => onChange({ mode: m.id })}
              data-testid={`update-mode-${m.id}`}
              className={cn(
                "flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left transition-ui outline-none focus-visible:shadow-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-60",
                selected ? "border-primary bg-surface-selected" : "border-border hover:border-border-strong hover:bg-surface-hover",
              )}
            >
              <span className="text-sm font-medium text-fg">{m.label}</span>
              <span className="text-xs text-fg-muted">{m.hint}</span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center gap-3">
        <label htmlFor="update-channel-select" className="text-sm text-fg">
          Channel
        </label>
        <Select
          value={state.settings.channel}
          onValueChange={(value) => onChange({ channel: value as UpdateChannel })}
          disabled={disabled || channelLocked || state.policy.allowedChannels.length < 2}
        >
          <SelectTrigger id="update-channel-select" size="sm" className="w-40" data-testid="update-channel-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {state.policy.allowedChannels.map((c) => (
              <SelectItem key={c} value={c}>
                {CHANNELS[c].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-xs text-fg-subtle">{CHANNELS[state.settings.channel].hint}</span>
      </div>
    </section>
  );
}

/**
 * Mount once in the workbench: loads update state, subscribes to changes, and raises
 * a toast when an update becomes available (ask mode) or is ready to install.
 */
export function useUpdateNotifications(): void {
  const init = useUpdateStore((s) => s.init);
  const phase = useUpdateStore((s) => s.state?.phase);
  const mode = useUpdateStore((s) => s.state?.settings.mode);
  const version = useUpdateStore((s) => s.state?.availableVersion);
  const previous = useRef<string | undefined>(undefined);

  useEffect(() => init(), [init]);

  useEffect(() => {
    const before = previous.current;
    previous.current = phase;
    if (!phase || before === undefined || before === phase) return;
    const open = (): void => useUpdateStore.getState().setDialogOpen(true);
    if (phase === "downloaded") {
      toast.success(`CONFLUX ${version ?? ""} is ready`, {
        id: "conflux-update",
        description: "Restart to finish updating.",
        duration: Infinity,
        action: { label: "Restart now", onClick: open },
      });
    } else if (phase === "available" && mode !== "automatic") {
      toast.info(`CONFLUX ${version ?? ""} is available`, {
        id: "conflux-update",
        action: { label: "View", onClick: open },
      });
    }
  }, [phase, mode, version]);
}
