import React, { useState } from "react";
import {
  X,
  ListTree,
  FileCode2,
  Terminal,
  TriangleAlert,
  Info,
  ChevronRight,
  Play,
  Flag,
} from "lucide-react";
import type { AgentToolCall } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { AgentMark } from "../components/ui/avatar";
import { EmptyState } from "../components/ui/empty-state";
import { Skeleton, SkeletonLines } from "../components/ui/skeleton";
import { StatusIcon, toVisualStatus, type AgentVisualStatus } from "../components/ui/status-indicator";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { useAgentStore } from "./agentStore";
import { agentRoleLabel, agentStatusLabel } from "./agentStatusDisplay";

/** Tool-call statuses carry their own vocabulary; map them onto the shared status language. */
const TOOL_STATUS_VISUAL: Record<AgentToolCall["status"], AgentVisualStatus> = {
  pending: "waiting",
  approved: "waiting",
  rejected: "stopped",
  running: "working",
  completed: "completed",
  failed: "failed",
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDuration(startMs: number, endMs: number | null | undefined): string | null {
  if (endMs === null || endMs === undefined) return null;
  const ms = Math.max(0, endMs - startMs);
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function pretty(value: unknown, max = 800): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Full run detail view (TASK-AGENT-025, docs/agent-system.md #245 "Agent Detail View",
 * docs/ui-ux.md §115-§118). Works for both the active run and any past run selected
 * from run history: identity, run status, model, task, files, and a chronological
 * activity log with one row per tool call.
 *
 * Known simplification: `plan`, `intent`, `scope`, and `cost` from the doc's field list
 * aren't tracked anywhere in this codebase yet (no plan/intent system, no token/cost
 * metering) — shown as explicit "not tracked yet" notes rather than fabricated.
 */
export const AgentRunDetailModal: React.FC = () => {
  const { runDetail, runDetailLoading, runDetailError, closeRunDetail } = useAgentStore();

  const filesTouched = runDetail
    ? Array.from(
        new Set(
          runDetail.toolCalls
            .filter((tc) => tc.toolName === "read_file" || tc.toolName === "write_file")
            .map((tc) => (tc.arguments as { relativePath?: string }).relativePath)
            .filter((p): p is string => typeof p === "string" && p.length > 0),
        ),
      )
    : [];

  const runVisual = runDetail ? toVisualStatus(runDetail.run.status) : null;
  const runDuration = runDetail ? formatDuration(runDetail.run.startedAt, runDetail.run.endedAt) : null;
  const runFailed = runDetail?.run.status === "failed";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeRunDetail();
      }}
    >
      <DialogContent
        id="agent-run-detail-modal"
        size="lg"
        hideClose
        aria-label="Agent run detail"
        aria-describedby="agent-run-detail-desc"
      >
        <DialogHeader className="flex-row items-start gap-3 pr-4">
          {runDetail?.agent ? (
            <AgentMark name={runDetail.agent.name} role={runDetail.agent.role} size="md" className="mt-0.5" />
          ) : (
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-fg-muted">
              <Terminal className="size-4" aria-hidden="true" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle>Agent run</DialogTitle>
              {runDetail && runVisual ? (
                <StatusIcon
                  status={runVisual}
                  size="xs"
                  showLabel
                  label={agentStatusLabel(runDetail.run.status)}
                  labelClassName="font-normal text-fg-muted"
                  data-testid="agent-run-detail-status"
                />
              ) : null}
            </div>
            <DialogDescription id="agent-run-detail-desc" className="truncate">
              {runDetail
                ? runDetail.agent
                  ? `${runDetail.agent.name} · ${agentRoleLabel(runDetail.agent.role)}`
                  : "Agent no longer available."
                : runDetailLoading
                  ? "Loading run detail..."
                  : "Everything recorded for this agent run."}
            </DialogDescription>
          </div>
          <Button
            id="agent-run-detail-close"
            variant="ghost"
            size="icon-sm"
            aria-label="Close run detail"
            className="shrink-0"
            onClick={closeRunDetail}
          >
            <X />
          </Button>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {runDetailLoading ? (
            <div className="flex flex-col gap-4" role="status" aria-label="Loading run detail">
              <div className="grid grid-cols-[6rem_1fr] gap-x-6 gap-y-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <React.Fragment key={i}>
                    <Skeleton className="h-3 w-16" />
                    <Skeleton className="h-3 w-1/2" />
                  </React.Fragment>
                ))}
              </div>
              <SkeletonLines lines={3} />
              <SkeletonLines lines={4} />
            </div>
          ) : null}

          {runDetailError ? (
            <EmptyState
              tone="danger"
              icon={<TriangleAlert />}
              title="Run detail unavailable"
              description={runDetailError}
              action={
                <Button variant="secondary" size="sm" onClick={closeRunDetail}>
                  Close
                </Button>
              }
            />
          ) : null}

          {runDetail ? (
            <>
              {/* Summary strip */}
              {/* Summary: a plain property list, like VS Code's hovers and About details. */}
              <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-[13px]">
                <dt className="text-fg-muted">Status</dt>
                <dd className="min-w-0">
                  <StatusIcon
                    status={runVisual ?? "idle"}
                    size="xs"
                    showLabel
                    label={agentStatusLabel(runDetail.run.status)}
                    labelClassName="text-[13px] font-normal text-fg"
                  />
                </dd>
                <dt className="text-fg-muted">Model</dt>
                <dd className="flex min-w-0 items-center text-fg" title={`${runDetail.run.modelProvider}/${runDetail.run.modelName}`}>
                  <span className="truncate">
                    {runDetail.run.modelProvider}/{runDetail.run.modelName}
                  </span>
                </dd>
                <dt className="text-fg-muted">Started</dt>
                <dd className="flex min-w-0 items-center text-fg">
                  <span className="truncate tabular-nums">{new Date(runDetail.run.startedAt).toLocaleString()}</span>
                </dd>
                <dt className="text-fg-muted">{runDetail.run.endedAt ? "Ended" : "Duration"}</dt>
                <dd className="min-w-0 text-fg">
                  {runDetail.run.endedAt ? (
                    <span className="tabular-nums">
                      {new Date(runDetail.run.endedAt).toLocaleString()}
                      {runDuration ? <span className="text-fg-muted"> · {runDuration}</span> : null}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-fg">
                      <StatusIcon status="working" size="xs" /> In progress
                    </span>
                  )}
                </dd>
              </dl>

              {runDetail.run.failureMessage ? (
                <p role="alert" className="flex items-start gap-2 rounded-md border border-danger/40 bg-danger-bg px-2.5 py-2 text-xs text-danger">
                  <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {runDetail.run.failureCode ? <code className="mr-1 font-mono">{runDetail.run.failureCode}</code> : null}
                    {runDetail.run.failureMessage}
                  </span>
                </p>
              ) : null}

              {/* Task */}
              <section aria-labelledby="run-detail-task-heading" className="flex flex-col gap-1.5">
                <h3 id="run-detail-task-heading" className="text-heading">
                  Task
                </h3>
                {runDetail.task ? (
                  <div>
                    <div className="flex items-center gap-2">
                      <ListTree className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                      <span className="min-w-0 truncate text-[13px] text-fg">{runDetail.task.title}</span>
                      <span className="ml-auto shrink-0 text-xs text-fg-muted">{agentStatusLabel(runDetail.task.status)}</span>
                    </div>
                    {runDetail.task.description ? (
                      <p className="mt-0.5 whitespace-pre-wrap pl-5.5 text-xs text-fg-muted">{runDetail.task.description}</p>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-sm italic text-fg-subtle">Task no longer available.</p>
                )}
              </section>

              {/* Identity */}
              <section aria-labelledby="run-detail-identity-heading" className="flex flex-col gap-1.5">
                <h3 id="run-detail-identity-heading" className="text-heading">
                  Identity
                </h3>
                {runDetail.agent ? (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-sm bg-surface-sunken px-2.5 py-1.5 font-mono text-xs text-fg-subtle">
                    <dt>agent</dt>
                    <dd className="text-fg-muted">
                      {runDetail.agent.name} ({runDetail.agent.role})
                    </dd>
                    <dt>agent_id</dt>
                    <dd className="truncate text-fg-muted">{runDetail.agent.agentId}</dd>
                    <dt>run_id</dt>
                    <dd className="truncate text-fg-muted">{runDetail.run.runId}</dd>
                  </dl>
                ) : (
                  <p className="text-sm italic text-fg-subtle">Agent no longer available.</p>
                )}
              </section>

              {/* Files touched */}
              <section aria-labelledby="run-detail-files-heading" className="flex flex-col gap-1.5">
                <h3 id="run-detail-files-heading" className="text-heading">
                  Files <span className="font-normal tabular-nums text-fg-subtle">{filesTouched.length}</span>
                </h3>
                {filesTouched.length > 0 ? (
                  <ul className="flex flex-col">
                    {filesTouched.map((path) => (
                      <li key={path} className="flex h-[22px] items-center gap-2 rounded-sm px-1 text-[13px] text-fg hover:bg-surface-hover">
                        <FileCode2 className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                        <span className="truncate" title={path}>
                          {path}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm italic text-fg-subtle">No files touched.</p>
                )}
              </section>

              {/* Activity log: run start → tool calls → run end */}
              <section aria-labelledby="run-detail-activity-heading" className="flex flex-col gap-1.5">
                <h3 id="run-detail-activity-heading" className="text-heading">
                  Activity log{" "}
                  <span className="font-normal tabular-nums text-fg-subtle">
                    {runDetail.toolCalls.length} tool {runDetail.toolCalls.length === 1 ? "call" : "calls"}
                  </span>
                </h3>
                <ol className="flex flex-col" aria-label="Run activity log">
                  <li className="flex min-h-[22px] items-center gap-2 rounded-sm px-1 text-[13px] hover:bg-surface-hover">
                    <Play className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                    <span className="text-fg">Run started</span>
                    <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-subtle">{formatTime(runDetail.run.startedAt)}</span>
                  </li>

                  {runDetail.toolCalls.length > 0 ? (
                    runDetail.toolCalls.map((tc) => <ToolCallRow key={tc.toolCallId} toolCall={tc} />)
                  ) : (
                    <li className="px-3 py-1 text-sm italic text-fg-subtle">No tool calls recorded.</li>
                  )}

                  {runDetail.run.endedAt !== null ? (
                    <li className="flex min-h-[22px] items-center gap-2 rounded-sm px-1 text-[13px] hover:bg-surface-hover">
                      <Flag className={cn("size-3.5 shrink-0", runFailed ? "text-danger" : "text-success")} aria-hidden="true" />
                      <span className="text-fg">Run {agentStatusLabel(runDetail.run.status).toLowerCase()}</span>
                      <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-subtle">
                        {formatTime(runDetail.run.endedAt)}
                        {runDuration ? ` · ${runDuration}` : ""}
                      </span>
                    </li>
                  ) : (
                    <li className="flex min-h-[22px] items-center gap-2 px-1 text-[13px] text-fg-muted">
                      <StatusIcon status="working" size="xs" /> Run in progress
                    </li>
                  )}
                </ol>
              </section>

              <p className="flex items-start gap-1.5 text-xs text-fg-subtle">
                <Info className="mt-px size-3 shrink-0" aria-hidden="true" />
                <span>
                  Plan, intent, and cost are not yet tracked by CONFLUX (no intent system or usage metering implemented) — this
                  view shows everything currently recorded for the run.
                </span>
              </p>
            </>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={closeRunDetail}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/**
 * One tool activity row: status glyph, tool name, status, timing, error, and an
 * on-demand Arguments/Result inspector. Details are only mounted once expanded so the
 * collapsed row is the single place the tool name and its arguments appear.
 */
function ToolCallRow({ toolCall: tc }: { toolCall: AgentToolCall }): JSX.Element {
  const [open, setOpen] = useState(false);
  const visual = TOOL_STATUS_VISUAL[tc.status] ?? toVisualStatus(tc.status);
  const duration = formatDuration(tc.startedAt, tc.completedAt);
  const hasArguments = Object.keys(tc.arguments ?? {}).length > 0;
  const hasDetails = hasArguments || tc.result !== undefined;

  return (
    <li className="rounded-sm px-1 py-0.5 transition-ui hover:bg-surface-hover" data-status={tc.status}>
      <div className="flex min-h-[18px] items-center gap-2">
        <StatusIcon status={visual} size="xs" label={agentStatusLabel(tc.status)} />
        <code className="truncate font-mono text-[12px] text-fg">{tc.toolName}</code>
        <span className="text-xs text-fg-muted">{agentStatusLabel(tc.status)}</span>
        <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-subtle">
          {formatTime(tc.startedAt)}
          {duration ? ` · ${duration}` : ""}
        </span>
      </div>
      {tc.error ? <p className="ml-5 mt-0.5 text-xs text-danger">{tc.error}</p> : null}
      {hasDetails ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="mt-0.5 ml-5 inline-flex items-center gap-1 rounded-sm text-xs text-fg-muted outline-none transition-ui hover:text-fg focus-visible:shadow-[var(--focus-ring)]"
        >
          <ChevronRight className={cn("size-3 transition-transform duration-[var(--duration-micro)]", open && "rotate-90")} aria-hidden="true" />
          {open ? "Hide" : "Show"} details
        </button>
      ) : null}
      {open ? (
        <div className="ml-5 mt-1 flex flex-col gap-1 animate-fade-in">
          {hasArguments ? (
            <pre className="max-h-40 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg-muted">
              <span className="block pb-1 font-sans text-fg-subtle">Arguments</span>
              {pretty(tc.arguments)}
            </pre>
          ) : null}
          {tc.result !== undefined ? (
            <pre className="max-h-40 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-success">
              <span className="block pb-1 font-sans text-fg-subtle">Result</span>
              {pretty(tc.result)}
            </pre>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
